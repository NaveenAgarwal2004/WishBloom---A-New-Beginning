import { NextAuthOptions } from 'next-auth'
import { getServerSession } from 'next-auth/next'
import CredentialsProvider from 'next-auth/providers/credentials'
import GoogleProvider from 'next-auth/providers/google'
import {
  WISHBLOOM_AUTH_COLLECTIONS,
  WishBloomMongoDBAdapter,
} from './auth-mongodb-adapter'
import clientPromise, { resolvedMongoDbName } from './mongodb-client'
import { env } from './env'
import bcrypt from 'bcryptjs'
import dbConnect from './mongodb'
import User from '@/models/User'
import { isTrustedAdminSession } from './admin-identity'
import { getAuthRouteTrace } from './auth-route-context'
import {
  SESSION_MAX_AGE_SECONDS,
  createServerSession,
  deriveSessionUiTag,
  isValidServerSessionId,
  revokeServerSession,
  verifyServerSession,
} from './session-registry'

// Proper type definitions instead of `any`
export interface ExtendedUser {
  id: string
  email: string
  name: string
  role?: string
  provider?: 'google' | 'credentials'
}

export const authOptions: NextAuthOptions = {
  adapter: WishBloomMongoDBAdapter(clientPromise, {
    databaseName: resolvedMongoDbName,
    collections: WISHBLOOM_AUTH_COLLECTIONS,
  }),
  providers: [
    GoogleProvider({
      clientId: env.GOOGLE_CLIENT_ID || '',
      clientSecret: env.GOOGLE_CLIENT_SECRET || '',
    }),
    CredentialsProvider({
      name: 'credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          throw new Error('Invalid credentials')
        }

        await dbConnect()
        // ✅ FIX: Explicitly select hashedPassword field (it has select: false in schema)
        const normalizedEmail = credentials.email.trim().toLowerCase()
        const user = await User.findOne({ email: normalizedEmail }).select('+hashedPassword')

        if (!user || !user.hashedPassword) {
          throw new Error('Invalid credentials')
        }

        const isCorrectPassword = await bcrypt.compare(
          credentials.password,
          user.hashedPassword
        )

        if (!isCorrectPassword) {
          throw new Error('Invalid credentials')
        }

        return {
          id: user._id.toString(),
          email: user.email,
          name: user.name,
          role: user.role || 'user',
        }
      },
    }),
  ],
  session: {
    strategy: 'jwt',
    maxAge: SESSION_MAX_AGE_SECONDS, // 7-day server-enforced session policy
    updateAge: 24 * 60 * 60, // Refresh JWT every 24 hours without extending DB expiry
  },
  pages: {
    signIn: '/auth/signin',
    error: '/auth/error',
  },
  events: {
    async signOut({ token }) {
      const trace = getAuthRouteTrace()
      const sid = token && typeof token.sid === 'string' ? token.sid : undefined
      if (!sid) {
        if (trace) {
          trace.signout = { status: 'noop' }
        }
        return
      }

      const result = await revokeServerSession({ sid })
      if (trace) {
        trace.signout = result.ok
          ? { status: 'revoked', sid }
          : { status: 'failed', sid }
      }
      if (!result.ok) {
        throw new Error(result.error || 'Failed to revoke session')
      }
    },
  },
  callbacks: {
    async jwt({ token, user, account, trigger, session }) {
      const trace = getAuthRouteTrace()

      // Fresh authentication: mint a cryptographically random, durable server session ID (sid)
      if (user) {
        const extendedUser = user as ExtendedUser
        const resolvedId = (extendedUser.id || token.sub || '').trim()
        const provider =
          account?.provider === 'google' || account?.provider === 'credentials'
            ? account.provider
            : undefined

        if (!resolvedId || !provider) {
          throw new Error('Verified authentication provider identity is required')
        }

        const created = await createServerSession({
          provider,
          accountId: resolvedId,
        })

        token.id = resolvedId
        token.provider = provider
        token.role = extendedUser.role || 'user'
        token.sid = created.sid
        token.sessionIssuedAt = created.issuedAt.getTime()
        token.sessionExpiresAt = created.expiresAt.getTime()
        delete token.__sessionError

        return token
      }

      // Existing token verification / refresh: NEVER create or reactivate a session here.
      const resolvedId = (
        (typeof token.id === 'string' ? token.id : '') ||
        (typeof token.sub === 'string' ? token.sub : '')
      ).trim()
      const provider =
        token.provider === 'google' || token.provider === 'credentials'
          ? token.provider
          : undefined
      const sid = token.sid

      if (!resolvedId || !provider || !isValidServerSessionId(sid)) {
        token.__sessionError = 'ambiguous'
        delete token.sid
        delete token.provider
        if (trace) {
          trace.sessionCheck = { status: 'ambiguous' }
        }
        return token
      }

      const verification = await verifyServerSession({
        sid,
        provider,
        accountId: resolvedId,
      })

      if (verification.status === 'active') {
        delete token.__sessionError
        if (trace) {
          trace.sessionCheck = {
            status: 'active',
            sid,
            provider,
            accountId: resolvedId,
          }
        }

        if (trigger === 'update' && session?.name && typeof session.name === 'string') {
          const nextName = session.name.trim().slice(0, 100)
          if (nextName) {
            token.name = nextName
          }
        }

        return token
      }

      if (verification.status === 'unavailable') {
        token.__sessionError = 'unavailable'
        if (trace) {
          trace.sessionCheck = {
            status: 'unavailable',
            sid,
            provider,
            accountId: resolvedId,
          }
        }
        return token
      }

      // Revoked, expired, unknown, or mismatched session fails closed permanently
      token.__sessionError = 'revoked'
      if (trace) {
        trace.sessionCheck = {
          status: 'revoked',
          sid,
          provider,
          accountId: resolvedId,
        }
      }
      return token
    },
    async session({ session, token }) {
      if (token.__sessionError) {
        return {
          expires: session.expires,
          authError: token.__sessionError,
        } as unknown as typeof session
      }

      const provider =
        token.provider === 'google' || token.provider === 'credentials'
          ? token.provider
          : undefined
      const id = (
        (typeof token.id === 'string' ? token.id : '') ||
        (typeof token.sub === 'string' ? token.sub : '')
      ).trim()

      if (!provider || !id || !isValidServerSessionId(token.sid)) {
        return {
          expires: session.expires,
          authError: 'ambiguous',
        } as unknown as typeof session
      }

      if (session.user) {
        const extendedSession = session as typeof session & {
          user: ExtendedUser
          sessionTag?: string
        }
        extendedSession.user.id = id
        extendedSession.user.role = (token.role as string) || 'user'
        extendedSession.user.provider = provider
        const sessionTag = deriveSessionUiTag(token.sid)
        if (sessionTag) {
          extendedSession.sessionTag = sessionTag
        }
      }
      return session
    },
  },
  secret: env.NEXTAUTH_SECRET,
  debug: env.NODE_ENV === 'development',
}

/**
 * Resolve the verified currently authenticated user from server-side NextAuth session.
 * Never trusts client-supplied headers or request body identifiers, and fails closed
 * when the verified authentication provider namespace is missing.
 */
export async function getCurrentUser(): Promise<ExtendedUser | null> {
  const session = await getServerSession(authOptions)
  if (!session?.user) {
    return null
  }

  const sessionUser = session.user as Partial<ExtendedUser>
  const id = typeof sessionUser.id === 'string' ? sessionUser.id.trim() : ''
  const email = typeof sessionUser.email === 'string' ? sessionUser.email.trim().toLowerCase() : ''
  const provider =
    sessionUser.provider === 'google' || sessionUser.provider === 'credentials'
      ? sessionUser.provider
      : undefined

  if (!id || !email || !provider) {
    return null
  }

  return {
    id,
    email,
    name: typeof sessionUser.name === 'string' ? sessionUser.name : '',
    role: typeof sessionUser.role === 'string' ? sessionUser.role : 'user',
    provider,
  }
}

export async function requireAuth(): Promise<ExtendedUser> {
  const user = await getCurrentUser()
  if (!user) {
    throw new Error('Unauthorized')
  }
  return user
}

export async function requireAdmin(): Promise<ExtendedUser> {
  const session = await getServerSession(authOptions)
  const user = await getCurrentUser()
  if (!user || !isTrustedAdminSession(session)) {
    throw new Error('Forbidden - Admin access required')
  }
  return user
}