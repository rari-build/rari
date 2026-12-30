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
    return (await responses.find(key, () => mark))?.response.text()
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

  it('are not waited for when they could not be used anyway', async () => {
    const unfinished = () =>
      new Response(new ReadableStream(), { headers: { 'x-rari-stale-time': '60' } })
    const responses = new ReusableResponses()
    responses.remember('/revalidated', unfinished(), 0)
    responses.remember('/expired', unfinished(), 0)
    expect(await responses.find('/revalidated', () => 1)).toBeUndefined()
    vi.advanceTimersByTime(60_000)
    expect(await responses.find('/expired', () => 0)).toBeUndefined()
  }, 1000)

  it('are fetched again when something is revalidated while waiting for them', async () => {
    let finish = () => {}
    const slow = new Response(
      new ReadableStream({
        start: controller => {
          controller.enqueue(new TextEncoder().encode('old'))
          finish = () => {
            controller.close()
          }
        },
      }),
      { headers: { 'x-rari-stale-time': '60' } },
    )
    const responses = new ReusableResponses()
    responses.remember('/a', slow, 0)

    let mark = 0
    const found = responses.findOrFetch(
      () => '/a',
      () => mark,
      async () => Promise.resolve(page('new', 60)),
    )
    mark = 1
    finish()

    const { response, revalidationMark } = await found
    expect(await response.text()).toBe('new')
    expect(revalidationMark).toBe(1)
    expect(await textOf(responses, '/a', 1)).toBe('new')
  })

  it('are fetched again when the page they were for changes while waiting for them', async () => {
    let finish = () => {}
    const slow = new Response(
      new ReadableStream({
        start: controller => {
          finish = () => {
            controller.close()
          }
        },
      }),
      { headers: { 'x-rari-stale-time': '60' } },
    )
    const responses = new ReusableResponses()
    responses.remember('/a from /old', slow, 0)

    let key = '/a from /old'
    const found = responses.findOrFetch(
      () => key,
      () => 0,
      async () => Promise.resolve(page(key, 60)),
    )
    key = '/a from /new'
    finish()

    expect(await (await found).response.text()).toBe('/a from /new')
    expect(await textOf(responses, '/a from /new')).toBe('/a from /new')
  })

  it('are fetched once and then reused', async () => {
    const responses = new ReusableResponses()
    const fetchPage = vi.fn(async () => Promise.resolve(page('a', 60)))
    for (let i = 0; i < 2; i++) {
      const { response } = await responses.findOrFetch(
        () => '/a',
        () => 0,
        fetchPage,
      )
      expect(await response.text()).toBe('a')
    }
    expect(fetchPage).toHaveBeenCalledOnce()
  })

  it('are fetched again when their body could not be read', async () => {
    const broken = new Response(
      new ReadableStream({
        start: controller => {
          controller.error(new Error('connection lost'))
        },
      }),
      { headers: { 'x-rari-stale-time': '60' } },
    )
    const responses = new ReusableResponses()
    responses.remember('/a', broken, 0)
    expect(await textOf(responses, '/a')).toBeUndefined()
  })

  it('drop the oldest first when there are too many', async () => {
    const responses = new ReusableResponses()
    for (let i = 0; i <= 50; i++) responses.remember(`/${i}`, page(`${i}`, 60), 0)
    expect(await textOf(responses, '/0')).toBeUndefined()
    expect(await textOf(responses, '/50')).toBe('50')
  })
})
