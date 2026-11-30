import { expect, test } from '@playwright/test'
import { waitForRariRuntime } from './shared/helpers'

const EXPECTED = '255,0,10,127'

test.describe('Binary RSC payload', () => {
  test('renders and hydrates on a full page load', async ({ page }) => {
    await page.goto('/binary-payload')
    const bytes = page.getByTestId('bytes')
    await expect(bytes).toHaveAttribute('data-hydrated', 'true')
    await expect(bytes).toHaveText(EXPECTED)
  })

  test('navigation request returns the raw bytes', async ({ request }) => {
    const response = await request.get('/binary-payload', {
      headers: { Accept: 'text/x-component' },
    })

    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toContain('text/x-component')
    const body = await response.body()
    expect(body.includes(Buffer.from([0xff, 0x00, 0x0a, 0x7f]))).toBe(true)
  })

  test('renders after client-side navigation', async ({ page }) => {
    await page.goto('/binary-payload/start')
    await page.waitForLoadState('networkidle')
    await waitForRariRuntime(page)

    const rsc = page.waitForResponse(
      res =>
        new URL(res.url()).pathname === '/binary-payload' &&
        (res.headers()['content-type'] ?? '').includes('text/x-component'),
    )
    await page.locator('a[href="/binary-payload"]').click()

    expect((await rsc).status()).toBe(200)
    await expect(page).toHaveURL(/\/binary-payload$/)
    const bytes = page.getByTestId('bytes')
    await expect(bytes).toHaveAttribute('data-hydrated', 'true')
    await expect(bytes).toHaveText(EXPECTED)
  })
})
