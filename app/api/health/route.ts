import { NextResponse } from 'next/server'
import mongoose from 'mongoose'
import dbConnect from '@/lib/mongodb'
import { logger } from '@/lib/logger'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const HEALTH_CHECK_TIMEOUT_MS = 5000

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
}

async function pingDatabase(): Promise<{ latencyMs: number }> {
  const start = Date.now()
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  try {
    await Promise.race([
      (async () => {
        await dbConnect()
        if (!mongoose.connection.db) {
          throw new Error('Database handle unavailable')
        }
        await mongoose.connection.db.admin().ping()
      })(),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`Database health check timed out after ${HEALTH_CHECK_TIMEOUT_MS}ms`))
        }, HEALTH_CHECK_TIMEOUT_MS)
      }),
    ])

    return { latencyMs: Date.now() - start }
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId)
    }
  }
}

/**
 * GET /api/health
 * Lightweight liveness & readiness endpoint for uptime monitors.
 * Verifies live MongoDB connectivity without exposing sensitive details.
 */
export async function GET() {
  const timestamp = new Date().toISOString()

  try {
    const { latencyMs } = await pingDatabase()

    return NextResponse.json(
      {
        status: 'ok',
        timestamp,
        uptimeSeconds: Math.floor(process.uptime()),
        checks: {
          database: {
            status: 'connected',
            latencyMs,
          },
        },
      },
      {
        status: 200,
        headers: NO_CACHE_HEADERS,
      }
    )
  } catch (error) {
    logger.error('Health check failed', error)

    return NextResponse.json(
      {
        status: 'error',
        timestamp,
        checks: {
          database: {
            status: 'disconnected',
          },
        },
      },
      {
        status: 503,
        headers: NO_CACHE_HEADERS,
      }
    )
  }
}
