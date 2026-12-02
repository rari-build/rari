import { expect, test } from '@playwright/test'

const PATH = '/suspense-no-loading'
const SLOW_MS = 1500

async function readTimed(url: URL) {
  const start = Date.now()
  const response = await fetch(url, { headers: { 'accept-encoding': 'identity' } })
  if (!response.body) throw new Error('response has no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let html = ''
  let firstChunk: { at: number; html: string } | undefined
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    html += decoder.decode(value, { stream: true })
    firstChunk ??= { at: Date.now() - start, html }
  }
  return { response, html, firstChunk, total: Date.now() - start }
}

test.describe('Suspense without loading.tsx', () => {
  test('streams the shell before the suspended content resolves', async ({ baseURL }) => {
    const { response, html, firstChunk, total } = await readTimed(new URL(PATH, baseURL))

    expect(response.status).toBe(200)
    expect(response.headers.get('x-render-mode')).toBe('streaming')
    expect(firstChunk).toBeDefined()
    expect(firstChunk?.at).toBeLessThan(SLOW_MS / 2)
    expect(firstChunk?.html).toContain('data-testid="no-loading-fallback"')
    expect(firstChunk?.html).not.toContain('Slow part loaded')
    expect(total).toBeGreaterThanOrEqual(SLOW_MS - 100)
    expect(html).toContain('Slow part loaded')
    expect(html).toContain('</html>')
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
