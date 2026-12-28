import { z } from 'zod'

// Disable Zod 4's JIT schema compilation probe (`new Function`) before any
// schema is initialized so strict production CSP (without `'unsafe-eval'`)
// never triggers `securitypolicyviolation` events.
z.config({ jitless: true })

export { z }
export type * from 'zod'
