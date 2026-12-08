import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'
import { waitForRariRuntime } from './shared/helpers'

async function recoverableErrorCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const count: unknown = Reflect.get(globalThis, '__rari_recoverable_errors')
    return typeof count === 'number' ? count : 0
  })
}

test.describe('rari/router during SSR', () => {
  test('SSR HTML renders the request pathname', async ({ request }) => {
    const response = await request.get('/router-ssr')
    expect(response.status()).toBe(200)
    const html = (await response.text()).replaceAll(/<!-- -->/g, '')
    expect(html).toContain('Pathname: /router-ssr (query: none)')
  })

  for (const { url, query } of [
    { url: '/router-ssr', query: 'none' },
    { url: '/router-ssr?q=hello', query: 'hello' },
  ]) {
    test(`hydrates ${url} without recovering from a mismatch`, async ({ page }) => {
      await page.goto(url)
      await waitForRariRuntime(page)
      const label = page.getByTestId('router-pathname')
      await expect(label).toHaveAttribute('data-hydrated', 'true')
      await expect(label).toHaveText(`Pathname: /router-ssr (query: ${query})`)
      expect(await recoverableErrorCount(page)).toBe(0)
    })
  }
})
