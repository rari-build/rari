import { ReusableResponses } from '@rari/router/navigation/reusable-responses'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

function page(body: string, staleSeconds?: number, status = 200): Response {
  const headers = new Headers()
  if (staleSeconds !== undefined) headers.set('x-rari-stale-time', String(staleSeconds))
  return new Response(body, { headers, status })
}

describe('reusable navigation responses', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function textOf(responses: ReusableResponses, key: string, mark = 0) {
    return (await responses.find(key, mark))?.response.text()
  }

  it('are reused until the stale time passes', async () => {
    const responses = new ReusableResponses()
    responses.remember('/a', page('a', 60), 0)

    expect(await textOf(responses, '/a')).toBe('a')
    expect(await textOf(responses, '/a')).toBe('a')
    expect(await textOf(responses, '/b')).toBeUndefined()
    vi.advanceTimersByTime(60_000)
    expect(await textOf(responses, '/a')).toBeUndefined()
  })

  it('leave the original response readable', async () => {
    const original = page('a', 60)
    new ReusableResponses().remember('/a', original, 0)
    expect(await original.text()).toBe('a')
  })

  it('are only kept when the server allows it', async () => {
    const responses = new ReusableResponses()
    responses.remember('/none', page('a'), 0)
    responses.remember('/zero', page('a', 0), 0)
    responses.remember('/missing', page('a', 60, 404), 0)
    for (const key of ['/none', '/zero', '/missing'])
      expect(await textOf(responses, key)).toBeUndefined()
  })

  it('are dropped after anything is revalidated', async () => {
    const responses = new ReusableResponses()
    responses.remember('/a', page('a', 60), 0)
    expect(await textOf(responses, '/a', 1)).toBeUndefined()
    expect(await textOf(responses, '/a', 0)).toBeUndefined()
  })

  it('drop the oldest first when there are too many', async () => {
    const responses = new ReusableResponses()
    for (let i = 0; i <= 50; i++) responses.remember(`/${i}`, page(`${i}`, 60), 0)
    expect(await textOf(responses, '/0')).toBeUndefined()
    expect(await textOf(responses, '/50')).toBe('50')
  })
})
