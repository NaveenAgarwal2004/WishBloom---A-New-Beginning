import { AsyncLocalStorage } from 'node:async_hooks'

export interface AuthRouteSessionCheck {
  status: 'active' | 'revoked' | 'ambiguous' | 'unavailable'
  sid?: string
  provider?: 'google' | 'credentials'
  accountId?: string
}

export interface AuthRouteSignoutResult {
  status: 'revoked' | 'noop' | 'failed'
  sid?: string
}

export interface AuthRouteTrace {
  sessionCheck?: AuthRouteSessionCheck
  signout?: AuthRouteSignoutResult
}

const authRouteStorage = new AsyncLocalStorage<AuthRouteTrace>()

export function runWithAuthRouteTrace<T>(
  trace: AuthRouteTrace,
  fn: () => Promise<T>
): Promise<T> {
  return authRouteStorage.run(trace, fn)
}

export function getAuthRouteTrace(): AuthRouteTrace | undefined {
  return authRouteStorage.getStore()
}
