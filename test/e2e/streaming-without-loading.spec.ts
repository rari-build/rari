import { expect, test } from '@playwright/test'

const PATH = '/suspense-no-loading'
const SLOW_MS = 1500
const FALLBACK_MARKER = 'data-testid="no-loading-fallback"'
const SLOW_MARKER = 'Slow part loaded'

async function readTimed(url: URL) {
  const start = Date.now()
  const response = await fetch(url, { headers: { 'accept-encoding': 'identity' } })
  if (!response.body) throw new Error('response has no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let html = ''
  let fallbackAt: number | undefined
  let slowAt: number | undefined
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    html += decoder.decode(value, { stream: true })
    if (fallbackAt === undefined && html.includes(FALLBACK_MARKER)) fallbackAt = Date.now() - start
    if (slowAt === undefined && html.includes(SLOW_MARKER)) slowAt = Date.now() - start
  }
  return { response, html, fallbackAt, slowAt, total: Date.now() - start }
}

test.describe('Suspense without loading.tsx', () => {
  test('streams the shell before the suspended content resolves', async ({ baseURL }) => {
    const { response, html, fallbackAt, slowAt, total } = await readTimed(new URL(PATH, baseURL))

    expect(response.status).toBe(200)
    expect(response.headers.get('x-render-mode')).toBe('streaming')
    expect(fallbackAt).toBeDefined()
    expect(slowAt).toBeDefined()
    expect(fallbackAt).toBeLessThan(SLOW_MS / 2)
    expect(fallbackAt).toBeLessThan(slowAt ?? 0)
    expect(total).toBeGreaterThanOrEqual(SLOW_MS - 100)
    expect(html).toContain('</html>')
  })

  test('notFound after streaming starts adds noindex instead of an error', async ({ baseURL }) => {
    const { response, html } = await readTimed(new URL('/suspense-no-loading-not-found', baseURL))

    expect(response.status).toBe(200)
    expect(response.headers.get('x-render-mode')).toBe('streaming')
    expect(html).toContain('data-testid="suspended-not-found-title"')
    expect(html).toContain('<meta name="robots" content="noindex">')
    expect(html).not.toContain('Error loading content')
  })

  test('notFound after streaming starts shows the nearest not-found UI', async ({ page }) => {
    await page.goto('/suspense-no-loading-not-found')
    await expect(page.getByTestId('not-found-page')).toBeVisible()
    await expect(page.getByTestId('site-nav')).toBeVisible()
    await expect(page.getByText('Error loading content')).toHaveCount(0)
  })

  test('shows the fallback, then the content, without errors', async ({ page }) => {
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    page.on('pageerror', error => errors.push(error.message))

    await page.goto(PATH, { waitUntil: 'commit' })
    await expect(page.getByTestId('no-loading-title')).toBeVisible()
    await expect(page.getByTestId('no-loading-slow')).toBeVisible({ timeout: SLOW_MS * 4 })
    await expect(page.getByTestId('no-loading-fallback')).toHaveCount(0)
    expect(errors).toEqual([])
  })
})
