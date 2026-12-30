import { expect, test } from '@playwright/test'

function testId(html: string, id: string): string | undefined {
  return new RegExp(`data-testid="${id}">([^<]*)<`).exec(html)?.[1]
}

test.describe('Nested use cache functions', () => {
  test('are cached and keep the values they capture apart', async ({ request }) => {
    async function visit(session: string) {
      const response = await request.get('/use-cache-nested', {
        headers: { cookie: `session=${session}` },
      })
      return { session, html: await response.text() }
    }

    const sessions = Array.from({ length: 12 }, (_, i) => `nested-${Date.now()}-${i}`)
    await visit('warm-up')
    const visits = await Promise.all(sessions.map(visit))

    for (const { session, html } of visits) {
      expect(testId(html, 'declared')).toContain(`${session}/${session}/`)
      expect(testId(html, 'declared-again')).toBe(testId(html, 'declared'))
      expect(testId(html, 'arrow')).toContain(`${session}:x/`)
      expect(testId(html, 'arrow-again')).toBe(testId(html, 'arrow'))
      expect(testId(html, 'arrow-other')).toContain(`${session}:y/`)
      expect(testId(html, 'top-level-arrow')).toContain('shared/')
      expect(testId(html, 'top-level-arrow-again')).toBe(testId(html, 'top-level-arrow'))
      expect(testId(html, 'cookies')).toMatch(/cookies\(\) can.*t be used inside/)
    }
  })

  test('are reused by later visits', async ({ request }) => {
    const session = `returning-${Date.now()}`
    const seen = new Set<string | undefined>()
    const visits = 40
    for (let i = 0; i < visits; i += 1) {
      const response = await request.get('/use-cache-nested', {
        headers: { cookie: `session=${session}` },
      })
      expect(response.ok()).toBe(true)
      const value = testId(await response.text(), 'arrow')
      expect(value).toContain(`${session}:x/`)
      seen.add(value)
    }
    expect(seen.size).toBeLessThan(visits / 2)
  })
})
