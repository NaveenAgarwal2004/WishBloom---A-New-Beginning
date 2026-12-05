import { NextAuthOptions } from 'next-auth'
import { getServerSession } from 'next-auth/next'
import CredentialsProvider from 'next-auth/providers/credentials'
import GoogleProvider from 'next-auth/providers/google'
import { MongoDBAdapter } from '@auth/mongodb-adapter'
import clientPromise from './mongodb-client'
import { env } from './env'
import bcrypt from 'bcryptjs'
import dbConnect from './mongodb'
import User from '@/models/User'
import { isTrustedAdminSession } from './admin-identity'

// Proper type definitions instead of `any`
export interface ExtendedUser {
  id: string
  email: string
  name: string
  role?: string
  provider?: 'google' | 'credentials'
}

export const authOptions: NextAuthOptions = {
  adapter: MongoDBAdapter(clientPromise),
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
    maxAge: 7 * 24 * 60 * 60, // ✅ Part 8: 7 days (more secure than 30)
    updateAge: 24 * 60 * 60, // ✅ Refresh every 24 hours
  },
  pages: {
    signIn: '/auth/signin',
    error: '/auth/error',
  },
  callbacks: {
    async jwt({ token, user, account, trigger, session }) {
      if (user) {
        const extendedUser = user as ExtendedUser
        const resolvedId = extendedUser.id || token.sub
        if (resolvedId) {
          token.id = resolvedId
        }
        token.role = extendedUser.role || 'user'
      }

      if (account?.provider === 'google' || account?.provider === 'credentials') {
        token.provider = account.provider
      } else if (user && token.provider !== 'google' && token.provider !== 'credentials') {
        delete token.provider
      }

      if (trigger === 'update' && session?.name && typeof session.name === 'string') {
        const nextName = session.name.trim().slice(0, 100)
        if (nextName) {
          token.name = nextName
        }
      }

      return token
    },
    async session({ session, token }) {
      if (session.user) {
        const extendedSession = session as typeof session & {
          user: ExtendedUser
        }
        extendedSession.user.id = (token.id || token.sub || '') as string
        extendedSession.user.role = (token.role as string) || 'user'
        if (token.provider === 'google' || token.provider === 'credentials') {
          extendedSession.user.provider = token.provider
        } else {
          delete extendedSession.user.provider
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