import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'
import { gotoInteractive } from './shared/helpers'

const IMAGE_CODE = '/_rari/image?'

async function scriptsLoadedBy(page: Page, url: string): Promise<string[]> {
  const scripts: Array<Promise<string>> = []
  page.on('response', response => {
    if (response.url().includes('/assets/') && response.url().endsWith('.js'))
      scripts.push(response.text())
  })
  await gotoInteractive(page, url)
  await page.waitForLoadState('networkidle')
  return Promise.all(scripts)
}

test.describe('rari/image in the browser', () => {
  test('is not downloaded by a page without images', async ({ page }) => {
    const scripts = await scriptsLoadedBy(page, '/about')

    expect(scripts.length).toBeGreaterThan(0)
    expect(scripts.filter(script => script.includes(IMAGE_CODE))).toHaveLength(0)
  })

  test('is downloaded and hydrates on a page with an image', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text())
    })

    const scripts = await scriptsLoadedBy(page, '/image')

    expect(scripts.filter(script => script.includes(IMAGE_CODE))).toHaveLength(1)
    const image = page.getByAltText('Fixture')
    await expect(image).toBeVisible()
    await expect
      .poll(async () =>
        image.evaluate(element => element instanceof HTMLImageElement && element.naturalWidth),
      )
      .toBeGreaterThan(0)
    expect(errors).toEqual([])
  })
})
