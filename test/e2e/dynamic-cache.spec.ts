import { expect, test } from '@playwright/test'

test.describe('Pages that read request data', () => {
  test('are rendered for every request and never served from the cache', async ({ request }) => {
    for (let i = 0; i < 24; i++) {
      const value = `visitor-${i}`
      const response = await request.get('/dynamic-echo', { headers: { 'x-echo': value } })

      expect(response.status()).toBe(200)
      expect(response.headers()['x-cache']).not.toBe('HIT')
      expect(await response.text()).toContain(`data-testid="echo">${value}<`)
    }
  })

  test('requests sharing a worker each see their own request', async ({ request }) => {
    const values = Array.from({ length: 48 }, (_, i) => `concurrent-${Date.now()}-${i}`)
    const responses = await Promise.all(
      values.map(async value => {
        const [echo] = await Promise.all([
          request.get('/concurrent-echo', { headers: { 'x-echo': value } }),
          request.get('/about'),
        ])
        return {
          value,
          status: echo.status(),
          cache: echo.headers()['x-cache'],
          body: await echo.text(),
        }
      }),
    )

    for (const { value, status, cache, body } of responses) {
      expect(status).toBe(200)
      expect(cache).not.toBe('HIT')
      expect(body).toContain(`data-testid="echo">${value}<`)
    }
  })

  test('static pages are still cached', async ({ request }) => {
    await request.get('/about')
    const response = await request.get('/about')

    expect(response.headers()['x-cache']).toBe('HIT')
  })
})
