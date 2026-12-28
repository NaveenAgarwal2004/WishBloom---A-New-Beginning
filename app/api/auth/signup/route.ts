import bcrypt from 'bcryptjs'
import dbConnect from '@/lib/mongodb'
import User from '@/models/User'
import { z } from '@/lib/zod'
import { AUTH_CONSTANTS } from '@/config/constants'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import { rateLimiters, withRateLimit } from '@/lib/rate-limit'

/**
 * POST /api/auth/signup
 * Create a new credentials user account with email and password.
 * Note: Self-registered emails are not externally verified (`emailVerified` remains unset)
 * and credentials accounts are never granted privileged administrative access.
 */

const signupSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  email: z.string().trim().email('Invalid email address'),
  password: z
    .string()
    .min(
      AUTH_CONSTANTS.PASSWORD_MIN_LENGTH,
      `Password must be at least ${AUTH_CONSTANTS.PASSWORD_MIN_LENGTH} characters`
    ),
})

export async function POST(request: Request) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ success: false, error: 'Forbidden' }, { status: 403 })
  }

  return withRateLimit(
    request,
    async () => {
      try {
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return jsonNoStore(
            { success: false, error: 'Invalid JSON request body' },
            { status: 400, varyAuth: true }
          )
        }

        const validationResult = signupSchema.safeParse(body)

        if (!validationResult.success) {
          return jsonNoStore(
            {
              success: false,
              error: validationResult.error.issues[0].message,
            },
            { status: 400, varyAuth: true }
          )
        }

        const { name, email, password } = validationResult.data
        const normalizedEmail = email.toLowerCase()

        await dbConnect()

        const existingUser = await User.findOne({ email: normalizedEmail })

        if (existingUser) {
          return jsonNoStore(
            {
              success: false,
              error: 'An account with this email already exists',
            },
            { status: 409, varyAuth: true }
          )
        }

        const hashedPassword = await bcrypt.hash(password, AUTH_CONSTANTS.PASSWORD_HASH_ROUNDS)

        const user = await User.create({
          name,
          email: normalizedEmail,
          hashedPassword,
          role: 'user',
        })

        return jsonNoStore(
          {
            success: true,
            message: 'Account created successfully',
            user: {
              id: user._id.toString(),
              name: user.name,
              email: user.email,
            },
          },
          { status: 201, varyAuth: true }
        )
      } catch (error) {
        console.error('Signup error:', error)

        return jsonNoStore(
          {
            success: false,
            error: 'Failed to create account. Please try again.',
          },
          { status: 500, varyAuth: true }
        )
      }
    },
    rateLimiters.public
  )
}
