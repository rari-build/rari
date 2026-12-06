import { expect, test } from '@playwright/test'
import { submitAndWaitForAction } from './shared/server-action-helpers'

test.describe('use cache tag revalidation', () => {
  test('revalidateTag invalidates cached entries across requests', async ({ page }) => {
    await page.goto('/use-cache-revalidate')
    const first = await page.locator('[data-testid="cached-value"]').textContent()
    expect(first).toBeTruthy()

    await page.reload()
    await expect(page.locator('[data-testid="cached-value"]')).toHaveText(first!)

    await submitAndWaitForAction(page, '[data-testid="revalidate-tag"]')

    await page.reload()
    const afterRevalidate = await page.locator('[data-testid="cached-value"]').textContent()
    expect(afterRevalidate).toBeTruthy()
    expect(afterRevalidate).not.toBe(first)
  })

  test('revalidateTag in an action refreshes the page without a reload', async ({ page }) => {
    await page.goto('/use-cache-revalidate')
    const first = await page.locator('[data-testid="cached-value"]').textContent()
    expect(first).toBeTruthy()

    await submitAndWaitForAction(page, '[data-testid="revalidate-tag"]')

    await expect(page.locator('[data-testid="cached-value"]')).not.toHaveText(first ?? '', {
      timeout: 15_000,
    })
  })
})
