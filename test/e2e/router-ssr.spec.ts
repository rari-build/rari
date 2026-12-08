import { expect, test } from '@playwright/test'
import { waitForRariRuntime } from './shared/helpers'

test.describe('rari/router during SSR', () => {
  test('SSR HTML renders the request pathname', async ({ request }) => {
    const response = await request.get('/router-ssr')
    expect(response.status()).toBe(200)
    const html = (await response.text()).replaceAll(/<!-- -->/g, '')
    expect(html).toContain('Pathname: /router-ssr (query: none)')
  })

  test('hydrated page picks up search params', async ({ page }) => {
    const errors: string[] = []
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text())
    })
    await page.goto('/router-ssr?q=hello')
    await waitForRariRuntime(page)
    const label = page.getByTestId('router-pathname')
    await expect(label).toHaveAttribute('data-hydrated', 'true')
    await expect(label).toHaveText('Pathname: /router-ssr (query: hello)')
    expect(errors.filter(text => text.includes('Hydration') || text.includes('hydrat'))).toEqual([])
  })
})
