import { defineConfig, devices } from 'playwright/test'

// The smoke spec runs against an already-running app, never a booted one: the
// audit scripts own Vite/Chromium lifecycle and this config stays read-only.
// Point E2E_BASE_URL at a deployed URL when you want to smoke that instead.
const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3000'

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: true,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
