import { defineConfig, devices } from '@playwright/test'
import { validateIsolatedTestEnvironment } from './lib/e2e-isolation'

function assertIsolatedTestEnvironment(): void {
  validateIsolatedTestEnvironment()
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
    // Always spawn a fresh isolated server; never reuse an existing local dev server
    // that could be connected to developer .env.local or production resources.
    reuseExistingServer: false,
    timeout: 120 * 1000,
  },
})
