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
      expect(testId(html, 'default-import')).toMatch(/^[\da-f-]{36}$/)
      expect(testId(html, 'default-import-again')).toBe(testId(html, 'default-import'))
      expect(testId(html, 'other')).not.toBe(before)
    }
    for (const id of ['before', 'default-import'])
      expect(new Set(pages.map(html => testId(html, id))).size).toBe(pages.length)
  })

  test('shares values between metadata, the root layout and the page of one request only', async ({
    request,
  }) => {
    const visitors = Array.from({ length: 12 }, (_, i) => `visitor-${i}`)
    const traces = await Promise.all(
      visitors.map(async visitor => {
        const response = await request.get('/react-cache', { headers: { 'x-visitor': visitor } })
        return testId(await response.text(), 'trace')
      }),
    )

    expect(traces).toEqual(visitors.map(visitor => `metadata-${visitor},root-layout,${visitor}`))
  })

  for (const mode of ['document', 'navigation'] as const) {
    test(`shares values while streaming a ${mode}`, async ({ request }) => {
      const visitors = Array.from({ length: 12 }, (_, i) => `visitor-${i}`)
      await Promise.all(
        visitors.map(async visitor => {
          const accept = mode === 'document' ? 'text/html' : 'text/x-component'
          const response = await request.get('/react-cache-streaming', {
            headers: { 'x-visitor': visitor, accept },
          })
          const body = await response.text()
          expect(body).toContain(`metadata-${visitor},root-layout`)
          expect(body).toContain(`Streaming for ${visitor}`)
          for (const other of visitors)
            if (other !== visitor) expect(body).not.toContain(`metadata-${other},`)
        }),
      )
    })
  }

  test('never caches a title that depends on the visitor', async ({ request }) => {
    for (const visitor of ['ada', 'bob', 'ada']) {
      const response = await request.get('/metadata-visitor', { headers: { 'x-visitor': visitor } })
      expect(await response.text()).toMatch(new RegExp(`<title[^>]*>Hello ${visitor}</title>`))
    }
  })
})
