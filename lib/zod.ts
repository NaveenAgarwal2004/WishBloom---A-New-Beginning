import { config } from 'zod/v4/core'
import { z } from 'zod'

// Disable Zod 4's JIT schema compilation probe (`new Function`) before any
// schema is initialized so strict production CSP (without `'unsafe-eval'`)
// never triggers `securitypolicyviolation` events.
config({ jitless: true })

export * from 'zod'
export { z }
export type * from 'zod'
