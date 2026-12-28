import { config } from 'zod/v4/core'

// Configure Zod 4 jitless mode before any client schema is initialized so
// strict production CSP (without `'unsafe-eval'`) never triggers eval probes,
// without pulling the full Zod namespace and all locales into every route.
config({ jitless: true })
