import { expect, test } from '@playwright/test'
import { waitForRariRuntime } from './shared/helpers'

declare global {
  interface Window {
    serverNodes?: Element[]
  }
}

const PAGES = [
  { name: 'without Suspense', path: '/about' },
  { name: 'with client components', path: '/context-from-rsc' },
  { name: 'with a client-only boundary', path: '/client-only' },
  { name: 'with a loading state inside a template', path: '/suspense-streaming' },
]

test.describe('Hydration', () => {
  for (const { name, path } of PAGES) {
    test(`keeps the server-rendered DOM of a page ${name}`, async ({ page }) => {
      await page.addInitScript(() => {
        document.addEventListener('readystatechange', () => {
          if (document.readyState === 'interactive')
            // React marks unfinished boundaries with <template>, and swaps their fallbacks.
            window.serverNodes = [
              ...document.body.querySelectorAll('nav, main, main *:not(template, template + *)'),
            ]
        })
      })

      await page.goto(path)
      await waitForRariRuntime(page)

      const result = await page.evaluate(() => ({
        found: window.serverNodes?.length ?? 0,
        replaced: window.serverNodes?.filter(node => !node.isConnected).length,
        recoverableErrors: Number(Reflect.get(globalThis, '__rari_recoverable_errors') ?? 0),
      }))
      expect(result.found).toBeGreaterThan(0)
      expect(result).toMatchObject({ replaced: 0, recoverableErrors: 0 })
    })
  }

  test('gives useId the same value on the server and in the browser', async ({ page }) => {
    await page.goto('/use-id')
    const fields = page.getByTestId('id-field')
    await expect(fields).toHaveCount(2)
    await expect(fields.first()).toHaveAttribute('data-found', 'true')
    await expect(fields.last()).toHaveAttribute('data-found', 'true')
  })
})
