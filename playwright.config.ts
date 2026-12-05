import { defineConfig, devices } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

function assertIsolatedTestEnvironment(): void {
  if (process.env.ALLOW_NON_ISOLATED_E2E === 'true') {
    return
  }

  const suspiciousRemotePattern = /(mongodb\+srv:\/\/|\.mongodb\.net|wishblooms\.in)/i

  for (const key of ['MONGODB_URI', 'NEXTAUTH_URL', 'NEXT_PUBLIC_BASE_URL'] as const) {
    const val = process.env[key]
    if (val && suspiciousRemotePattern.test(val)) {
      throw new Error(
        `Playwright blocked: ${key} appears to target a remote/production environment. Configure an isolated local or CI database/URL before running E2E or accessibility tests.`
      )
    }
  }

  if (!process.env.CI && !process.env.MONGODB_URI) {
    for (const envFile of ['.env.local', '.env']) {
      const fullPath = path.join(process.cwd(), envFile)
      if (!fs.existsSync(fullPath)) continue
      const content = fs.readFileSync(fullPath, 'utf8')
      if (suspiciousRemotePattern.test(content)) {
        throw new Error(
          `Playwright blocked: ${envFile} targets a remote MongoDB Atlas or production host and no isolated MONGODB_URI override is active.`
        )
      }
    }
  }
}

assertIsolatedTestEnvironment()

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: './tests',

  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 1,
  workers: process.env.CI ? 1 : 2,

  reporter: process.env.CI
    ? [['html'], ['list'], ['github']]
    : [['html'], ['list']],

  use: {
    baseURL: process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 15000,
    navigationTimeout: 45000,
  },

  timeout: 60000,

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },

    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },

    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },

    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 5'] },
    },
    {
      name: 'Mobile Safari',
      use: { ...devices['iPhone 12'] },
    },
  ],

  webServer: {
    command: 'npm run dev',
    url: process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000',
    reuseExistingServer: !process.env.CI,
    timeout: 120 * 1000,
  },
})
