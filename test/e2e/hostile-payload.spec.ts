import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'
import { HOSTILE_STRINGS } from '../fixtures/app/src/app/hostile-payload/payload'
import { waitForRariRuntime } from './shared/helpers'

async function expectStringsIntact(page: Page) {
  const list = page.getByTestId('strings')
  await expect(list).toHaveAttribute('data-hydrated', 'true')
  await expect(list.locator('li')).toHaveText([...HOSTILE_STRINGS])
  // oxlint-disable-next-line typescript/no-unsafe-return
  expect(await page.evaluate(() => Reflect.get(window, '__rariPwned'))).toBeUndefined()
}

test.describe('RSC payload with script-breaking strings', () => {
  test('embeds them safely and hydrates on a full page load', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))

    await page.goto('/hostile-payload')
    await expectStringsIntact(page)
    expect(errors).toEqual([])
  })

  test('escapes < in the embedded payload', async ({ request }) => {
    const html = await (await request.get('/hostile-payload')).text()
    const flightScripts = [
      ...html.matchAll(/<script\b[^>]*>(\(self\.__rari_f[\s\S]*?)<\/script[^>]*>/gi),
    ]
    expect(flightScripts.length).toBeGreaterThan(0)
    for (const [, body] of flightScripts) {
      expect(body).not.toContain('<')
      expect(body).not.toMatch(/[\u2028\u2029]/)
    }
  })

  test('keeps them intact through client-side navigation', async ({ page }) => {
    await page.goto('/hostile-payload/start')
    await page.waitForLoadState('networkidle')
    await waitForRariRuntime(page)

    const rsc = page.waitForResponse(
      res =>
        new URL(res.url()).pathname === '/hostile-payload' &&
        (res.headers()['content-type'] ?? '').includes('text/x-component'),
    )
    await page.locator('a[href="/hostile-payload"]').click()

    expect((await rsc).status()).toBe(200)
    await expectStringsIntact(page)
  })
})
