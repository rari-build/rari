import { expect, test } from '@playwright/test'
import { gotoInteractive } from './shared/helpers'

test.describe('Server action values', () => {
  test('arguments arrive as React decoded them', async ({ page }) => {
    await gotoInteractive(page, '/action-values')
    await page.click('[data-testid="send-args"]')
    await expect(page.locator('[data-testid="args-result"]')).toHaveText(
      'Map(1) Set(1) Infinity -0 object(constructor,prototype) string(20000) Date(2026-01-02T00:00:00.000Z)',
      { timeout: 15_000 },
    )
  })

  test('results reach the client unchanged', async ({ page }) => {
    await gotoInteractive(page, '/action-values')
    await page.click('[data-testid="return-date"]')
    await expect(page.locator('[data-testid="date-result"]')).toHaveText(
      'Date(2026-01-02T00:00:00.000Z)',
      { timeout: 15_000 },
    )
  })

  for (const action of ['revalidate', 'set-cookie']) {
    test(`an action that changes data (${action}) refreshes the page and keeps client state`, async ({
      page,
    }) => {
      await gotoInteractive(page, '/action-values')
      const renderId = await page.locator('[data-testid="render-id"]').textContent()

      await page.click('[data-testid="local-click"]')
      await page.click('[data-testid="local-click"]')
      await expect(page.locator('[data-testid="local-clicks"]')).toHaveText('2')

      const response = page.waitForResponse(r => r.request().method() === 'POST')
      await page.click(`[data-testid="${action}"]`)
      expect((await response).headers()['x-action-revalidated']).toBe(
        action === 'revalidate' ? '1' : '2',
      )
      await expect(page.locator('[data-testid="render-id"]')).not.toHaveText(renderId ?? '', {
        timeout: 15_000,
      })
      await expect(page.locator('[data-testid="local-clicks"]')).toHaveText('2')
    })
  }

  test('an action that changes nothing does not refresh the page', async ({ page }) => {
    await gotoInteractive(page, '/action-values')
    const renderId = await page.locator('[data-testid="render-id"]').textContent()

    const response = page.waitForResponse(r => r.request().method() === 'POST')
    await page.click('[data-testid="do-nothing"]')
    const headers = (await response).headers()
    expect(headers['x-action-revalidated']).toBeUndefined()

    await page.waitForTimeout(500)
    await expect(page.locator('[data-testid="render-id"]')).toHaveText(renderId ?? '')
  })

  test('an action that throws rejects on the client', async ({ page }) => {
    await gotoInteractive(page, '/action-values')
    await page.click('[data-testid="throw-error"]')
    await expect(page.locator('[data-testid="thrown-result"]')).toHaveText('rejected', {
      timeout: 15_000,
    })
  })

  test('an action slower than the render timeout resolves without blocking others', async ({
    page,
  }) => {
    test.setTimeout(30_000)
    await gotoInteractive(page, '/action-values')
    await page.click('[data-testid="slow-action"]')
    await page.click('[data-testid="send-args"]')
    await expect(page.locator('[data-testid="args-result"]')).not.toHaveText('', {
      timeout: 5_000,
    })
    await expect(page.locator('[data-testid="slow-result"]')).toHaveText('')
    await expect(page.locator('[data-testid="slow-result"]')).toHaveText('slept 6000', {
      timeout: 20_000,
    })
  })

  test('aliased and re-exported actions resolve', async ({ page }) => {
    await gotoInteractive(page, '/action-values')
    await page.click('[data-testid="aliased-exports"]')
    await expect(page.locator('[data-testid="exports-result"]')).toHaveText('aliased reexported', {
      timeout: 15_000,
    })
  })

  test('an unknown action id fails instead of resolving to undefined', async ({ page }) => {
    await gotoInteractive(page, '/action-values')
    const origin = new URL(page.url()).origin
    for (const actionId of ['missing/module#action', 'app/action-values/page#default']) {
      const response = await page.request.post('/action-values', {
        headers: {
          'Origin': origin,
          'Content-Type': 'text/plain;charset=UTF-8',
          'rsc-action-id': actionId,
        },
        data: '[]',
      })
      const body = await response.text()
      expect(body).not.toContain('"$undefined"')
      expect(body).toMatch(/^1:E/m)
    }
  })

  for (const kind of ['path', 'tag']) {
    test(`revalidate${kind === 'path' ? 'Path' : 'Tag'} in an action clears another page's cached response`, async ({
      page,
    }) => {
      const targetRenderId = async () => {
        await page.goto('/action-values/other')
        return page.locator('[data-testid="target-render-id"]').textContent()
      }

      let cached = await targetRenderId()
      await expect
        .poll(async () => {
          const next = await targetRenderId()
          const repeated = next === cached
          cached = next
          return repeated
        })
        .toBe(true)

      await gotoInteractive(page, '/action-values')
      const response = page.waitForResponse(r => r.request().method() === 'POST')
      await page.click(`[data-testid="revalidate-target-${kind}"]`)
      expect((await response).headers()['x-action-revalidated']).toBe('1')

      expect(await targetRenderId()).not.toBe(cached)
    })
  }
})
