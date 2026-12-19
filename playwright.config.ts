import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  timeout: 60_000,
  use: { browserName: 'chromium', channel: process.env.ARIA_TEST_BROWSER ?? 'chrome', headless: true },
})
