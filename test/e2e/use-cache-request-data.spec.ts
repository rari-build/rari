import { expect, test } from '@playwright/test'

function testId(html: string, id: string): string | undefined {
  return new RegExp(`data-testid="${id}">([^<]*)<`).exec(html)?.[1]
}

test.describe('Request data inside cached functions', () => {
  test('a private cache never serves one visitor the data of another', async ({ request }) => {
    async function visit(visitor: string) {
      const response = await request.get('/use-cache-private', {
        headers: { 'cookie': 'session=same', 'x-visitor': visitor },
      })
      const html = await response.text()
      return { visitor, first: testId(html, 'first'), second: testId(html, 'second') }
    }

    const visitors = Array.from({ length: 24 }, (_, i) => `visitor-${Date.now()}-${i}`)
    const seen = [await visit('early'), await visit('late')]
    seen.push(...(await Promise.all(visitors.map(visit))))

    for (const { visitor, first } of seen) expect(first).toContain(`same/${visitor}/`)
    for (const { first, second } of seen) expect(second).toBe(first)
  })

  test('a shared cache refuses to read cookies', async ({ request }) => {
    for (const session of ['alice', 'bob']) {
      const response = await request.get('/use-cache-request-data', {
        headers: { cookie: `session=${session}` },
      })
      const message = testId(await response.text(), 'session')
      expect(message).toMatch(/cookies\(\) can.*t be used inside/)
    }
  })

  test('values from cookies are cached for each session and never mixed up', async ({
    request,
  }) => {
    async function visit(session: string) {
      const response = await request.get('/use-cache-session', {
        headers: { cookie: `session=${session}` },
      })
      return { session, html: await response.text() }
    }

    const sessions = Array.from({ length: 12 }, (_, i) => `session-${Date.now()}-${i}`)
    const first = [await visit('early'), await visit('late')]
    first.push(...(await Promise.all(sessions.map(visit))))
    const again = await Promise.all(first.map(async ({ session }) => visit(session)))

    for (const { session, html } of [...first, ...again]) {
      expect(testId(html, 'store')).toBe(session)
      expect(testId(html, 'component')).toBe(session)
      expect(testId(html, 'remembered')).toMatch(/cookies\(\) can.*t be used inside/)
      expect(testId(html, 'value')).toContain(`${session}/`)
    }
    for (const [i, { html }] of again.entries())
      expect(testId(html, 'value')).toBe(testId(first[i].html, 'value'))
  })
})
