import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4198'

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  forbidOnly: Boolean(process.env.CI),
  use: {
    baseURL,
    browserName: 'chromium',
    channel: process.env.BROWSER_CHANNEL,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run preview -- --port 4198 --strictPort',
    url: baseURL,
  },
})
