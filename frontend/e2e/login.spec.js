import { expect, test } from 'playwright/test'

// Same default as playwright.config.js; the spec also skips cleanly when the
// target is not listening, so `npx playwright test` is safe on a clean machine.
const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3000'

async function serverIsUp(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) })
    return response.status < 500
  } catch {
    return false
  }
}

test.beforeEach(async () => {
  test.skip(
    !(await serverIsUp(baseURL)),
    `No dev server at ${baseURL} — start one with \`npm run dev\``,
  )
})

test.describe('login page smoke', () => {
  test('renders the sign-in form against the configured base URL', async ({
    page,
  }) => {
    await page.goto('/login')

    await expect(page.getByRole('heading', { name: 'Sign In' })).toBeVisible()
    await expect(page.getByLabel('Email Address')).toBeVisible()
    await expect(page.getByLabel('Password')).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Sign In', exact: true }),
    ).toBeVisible()
  })
})
