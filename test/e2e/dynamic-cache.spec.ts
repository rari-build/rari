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

  test('static pages are still cached', async ({ request }) => {
    await request.get('/about')
    const response = await request.get('/about')

    expect(response.headers()['x-cache']).toBe('HIT')
  })
})
