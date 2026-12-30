import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

function valueIn(html: string): string | undefined {
  return /data-testid="value"[^>]*>([^<]+)</.exec(html)?.[1]
}

async function wait(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

async function readHtml(request: APIRequestContext, path: string, headers = {}): Promise<string> {
  const response = await request.get(path, { headers })
  expect(response.status(), path).toBe(200)
  const html = await response.text()
  expect(valueIn(html), `the value in ${path}`).toBeDefined()
  return html
}

async function read(request: APIRequestContext, path: string, headers = {}) {
  return valueIn(await readHtml(request, path, headers))
}

test.describe('cacheLife', () => {
  test('a cached page never outlives the data in it', async ({ request }) => {
    for (let i = 0; i < 4; i++) {
      const loadedAt = Number(await read(request, '/cache-life/short'))
      expect(Date.now() - loadedAt).toBeLessThan(4000)
      await wait(2500)
    }
  })

  test('a slow page is kept no longer than its data', async ({ request }) => {
    const first = await read(request, '/cache-life/slow-page')
    await wait(1700)
    expect(await read(request, '/cache-life/slow-page')).not.toBe(first)
  })

  test('metadata and the page share a private result', async ({ request }) => {
    const html = await readHtml(request, '/cache-life/private')
    expect(/<title[^>]*>([^<]+)</.exec(html)?.[1]).toBe(valueIn(html))
  })

  test('an old value is served at once and refreshed in the background', async ({ request }) => {
    const headers = { 'x-test-id': crypto.randomUUID() }
    const first = await read(request, '/cache-life/swr', headers)
    await wait(1200)

    expect(await read(request, '/cache-life/swr', headers)).toBe(first)
    await expect
      .poll(async () => read(request, '/cache-life/swr', headers), { timeout: 5000 })
      .not.toBe(first)
  })
})

test.describe('cacheLife stale time in the browser', () => {
  async function open(page: Page, name: string): Promise<string> {
    await page.getByRole('link', { name, exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/cache-life/${name}$`))
    return (await page.getByTestId('value').textContent()) ?? ''
  }

  async function home(page: Page) {
    await page.getByRole('link', { name: 'home', exact: true }).last().click()
    await expect(page.getByRole('heading', { name: 'Cache lifetimes' })).toBeVisible()
  }

  test.beforeEach(async ({ page }) => {
    await page.goto('/cache-life')
    await page.waitForLoadState('networkidle')
  })

  test('reuses a private result until the page is reloaded', async ({ page }) => {
    const first = await open(page, 'private')
    await home(page)
    expect(await open(page, 'private')).toBe(first)

    await page.reload()
    await expect(page.getByTestId('value')).not.toHaveText(first)
  })

  test('fetches again after a refresh', async ({ page }) => {
    const first = await open(page, 'private')
    await page.getByRole('button', { name: 'refresh', exact: true }).click()
    await expect(page.getByTestId('value')).not.toHaveText(first)
    await home(page)
    expect(await open(page, 'private')).not.toBe(first)
  })

  test('fetches again when only the metadata reads cookies', async ({ page }) => {
    const first = await open(page, 'visitor-metadata')
    await home(page)
    expect(await open(page, 'visitor-metadata')).not.toBe(first)
  })

  test('fetches again when the page itself reads cookies', async ({ page }) => {
    const first = await open(page, 'reads-cookies')
    await home(page)
    expect(await open(page, 'reads-cookies')).not.toBe(first)
  })
})
