import { expect, test } from '@playwright/test'

function testId(html: string, id: string): string | undefined {
  return new RegExp(`data-testid="${id}">([^<]*)<`).exec(html)?.[1]
}

test.describe('React.cache', () => {
  test('remembers a value for one request, including after an await', async ({ request }) => {
    const pages = await Promise.all(
      Array.from({ length: 6 }, async () => (await request.get('/react-cache')).text()),
    )

    for (const html of pages) {
      const before = testId(html, 'before')
      expect(before).toMatch(/^[\da-f-]{36}$/)
      expect(testId(html, 'after')).toBe(before)
      expect(testId(html, 'child')).toBe(before)
      expect(testId(html, 'default-import')).toBe(before)
      expect(testId(html, 'other')).not.toBe(before)
    }
    expect(new Set(pages.map(html => testId(html, 'before'))).size).toBe(pages.length)
  })

  test('shares values between the root layout and the page of one request only', async ({
    request,
  }) => {
    const visitors = Array.from({ length: 12 }, (_, i) => `visitor-${i}`)
    const traces = await Promise.all(
      visitors.map(async visitor => {
        const response = await request.get('/react-cache', { headers: { 'x-visitor': visitor } })
        return testId(await response.text(), 'trace')
      }),
    )

    expect(traces).toEqual(visitors.map(visitor => `root-layout,${visitor}`))
  })
})
