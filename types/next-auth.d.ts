import { DefaultSession } from "next-auth"

declare module "next-auth" {
  interface Session {
    user: {
      id?: string
      role?: string
      provider?: 'google' | 'credentials'
    } & DefaultSession["user"]
    sessionTag?: string
    authError?: 'revoked' | 'ambiguous' | 'unavailable'
  }

  interface User {
    id?: string
    role?: string
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id?: string
    role?: string
    provider?: 'google' | 'credentials'
    sid?: string
    sessionIssuedAt?: number
    sessionExpiresAt?: number
    __sessionError?: 'revoked' | 'ambiguous' | 'unavailable'
  }
}
