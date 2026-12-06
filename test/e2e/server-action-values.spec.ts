import { expect, test } from '@playwright/test'

test.describe('Server action values', () => {
  test('arguments arrive as React decoded them', async ({ page }) => {
    await page.goto('/action-values')
    await page.click('[data-testid="send-args"]')
    await expect(page.locator('[data-testid="args-result"]')).toHaveText(
      'Map(1) Set(1) Infinity -0 object(constructor,prototype) string(20000) Date(2026-01-02T00:00:00.000Z)',
      { timeout: 15_000 },
    )
  })

  test('results reach the client unchanged', async ({ page }) => {
    await page.goto('/action-values')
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
      await page.goto('/action-values')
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
    await page.goto('/action-values')
    const renderId = await page.locator('[data-testid="render-id"]').textContent()

    const response = page.waitForResponse(r => r.request().method() === 'POST')
    await page.click('[data-testid="do-nothing"]')
    const headers = (await response).headers()
    expect(headers['x-action-revalidated']).toBeUndefined()

    await page.waitForTimeout(500)
    await expect(page.locator('[data-testid="render-id"]')).toHaveText(renderId ?? '')
  })

  for (const kind of ['path', 'tag']) {
    test(`revalidate${kind === 'path' ? 'Path' : 'Tag'} in an action clears another page's cached response`, async ({
      page,
    }) => {
      const targetRenderId = async () => {
        await page.goto('/action-values/target')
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

      await page.goto('/action-values')
      const response = page.waitForResponse(r => r.request().method() === 'POST')
      await page.click(`[data-testid="revalidate-target-${kind}"]`)
      expect((await response).headers()['x-action-revalidated']).toBe('1')

      expect(await targetRenderId()).not.toBe(cached)
    })
  }
})
