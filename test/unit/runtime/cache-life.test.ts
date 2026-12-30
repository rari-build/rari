import { AsyncLocalStorage } from 'node:async_hooks'
import {
  $$cache__,
  cacheLife,
  resetUseCacheBuildIdForTests,
  setUseCacheBuildId,
} from '@rari/use-cache/runtime/cache-wrapper'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { isThenable } from '../../helpers/is-thenable'
import { castMock } from '../../helpers/mock-cast'

async function call(id: string, fn: () => unknown, kind = 'default'): Promise<unknown> {
  try {
    return $$cache__(kind, id, 0, fn, [])
  } catch (e) {
    if (isThenable(e)) return e
    throw e
  }
}

function counter(setLife: () => void): () => Promise<number> {
  let calls = 0
  return async () => {
    setLife()
    calls++
    return Promise.resolve(calls)
  }
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

const SECOND = 1000
const MINUTE = 60 * SECOND

describe('cacheLife', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setUseCacheBuildId('cache-life-test')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    resetUseCacheBuildIdForTests()
  })

  it('serves the old value once after revalidate passes, then the refreshed one', async () => {
    const load = counter(() => {
      cacheLife({ revalidate: 60, expire: 3600 })
    })

    expect(await call('swr', load)).toBe(1)
    vi.advanceTimersByTime(59 * SECOND)
    expect(await call('swr', load)).toBe(1)
    vi.advanceTimersByTime(2 * SECOND)
    expect(await call('swr', load)).toBe(1)
    await settle()
    expect(await call('swr', load)).toBe(2)
  })

  it('refreshes once when many calls find the old value', async () => {
    const load = counter(() => {
      cacheLife({ revalidate: 60, expire: 3600 })
    })
    await call('swr-once', load)
    vi.advanceTimersByTime(61 * SECOND)

    expect(await Promise.all([1, 2, 3].map(async () => call('swr-once', load)))).toEqual([1, 1, 1])
    await settle()
    expect(await call('swr-once', load)).toBe(2)
  })

  it('keeps the old value when a refresh fails, and tries again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    let calls = 0
    const load = async () => {
      cacheLife({ revalidate: 60, expire: 3600 })
      calls++
      if (calls === 2) throw new Error('database down')
      return Promise.resolve(calls)
    }
    await call('swr-fails', load)
    vi.advanceTimersByTime(61 * SECOND)

    expect(await call('swr-fails', load)).toBe(1)
    await settle()
    expect(error).toHaveBeenCalledOnce()
    expect(await call('swr-fails', load)).toBe(1)
    await settle()
    expect(await call('swr-fails', load)).toBe(3)
  })

  it('waits for a new value after expire passes', async () => {
    const load = counter(() => {
      cacheLife({ revalidate: 60, expire: 3600 })
    })
    await call('expired', load)
    vi.advanceTimersByTime(61 * MINUTE)
    expect(await call('expired', load)).toBe(2)
  })

  it('accepts an expire shorter than the default revalidate', async () => {
    const load = counter(() => {
      cacheLife({ expire: 60 })
    })
    expect(await call('expire-only', load)).toBe(1)
    vi.advanceTimersByTime(59 * SECOND)
    expect(await call('expire-only', load)).toBe(1)
    vi.advanceTimersByTime(2 * SECOND)
    expect(await call('expire-only', load)).toBe(2)
  })

  it('gives a caller only the time a stored value has left', async () => {
    const inner = counter(() => {
      cacheLife({ expire: 60 })
    })
    const outer = async () => call('has-time-left', inner)
    await call('has-time-left', inner)

    vi.advanceTimersByTime(59 * SECOND)
    expect(await call('reads-old-value', outer)).toBe(1)
    vi.advanceTimersByTime(2 * SECOND)
    expect(await call('reads-old-value', outer)).toBe(2)
  })

  it('tells every request that shares an old value not to keep its page', async () => {
    const load = counter(() => {
      cacheLife({ revalidate: 60, expire: 3600 })
    })
    await call('old-for-all', load)
    vi.advanceTimersByTime(61 * SECOND)

    const requests = new AsyncLocalStorage<{ readsRequestData?: boolean }>()
    vi.stubGlobal('~rari', {
      get readsRequestData() {
        return requests.getStore()?.readsRequestData
      },
      set readsRequestData(value) {
        const request = requests.getStore()
        if (request) request.readsRequestData = value
      },
    })
    const visits: { readsRequestData?: boolean }[] = [{}, {}]
    await Promise.all(
      visits.map(async visit => requests.run(visit, async () => call('old-for-all', load))),
    )
    vi.unstubAllGlobals()
    expect(visits).toEqual([{ readsRequestData: true }, { readsRequestData: true }])
  })

  it('gives a page only the time a stored value has left', async () => {
    const load = counter(() => {
      cacheLife({ revalidate: 100, expire: 600 })
    })
    await call('page-time-left', load)
    vi.advanceTimersByTime(40 * SECOND)

    const rari: { pageCacheLife?: unknown } = {}
    vi.stubGlobal('~rari', rari)
    await call('page-time-left', load)
    vi.unstubAllGlobals()
    expect(rari.pageCacheLife).toEqual({ stale: 300, revalidate: 60, expire: 560 })
  })

  describe('when computing takes a while', () => {
    function slow(seconds: number, setLife: () => void): () => Promise<number> {
      const load = counter(setLife)
      return async () => {
        const value = await load()
        vi.setSystemTime(Date.now() + seconds * SECOND)
        return value
      }
    }

    it('counts that time as part of the lifetime', async () => {
      const load = slow(5, () => {
        cacheLife({ revalidate: 6, expire: 8 })
      })
      expect(await call('slow', load)).toBe(1)
      vi.advanceTimersByTime(2 * SECOND)
      expect(await call('slow', load)).toBe(1)
      await settle()
      vi.advanceTimersByTime(60 * SECOND)
      const before = await call('slow', load)
      vi.advanceTimersByTime(4 * SECOND)
      expect(await call('slow', load)).not.toBe(before)
    })

    it('does not keep a value that expired before it was ready', async () => {
      const load = slow(5, () => {
        cacheLife({ revalidate: 1, expire: 3 })
      })
      expect(await call('expired-early', load)).toBe(1)
      expect(await call('expired-early', load)).toBe(2)
    })

    it('gives a page only the time that is left', async () => {
      const rari: { pageExpiresAt?: number } = {}
      vi.stubGlobal('~rari', rari)
      const startedAt = Date.now()
      await call(
        'slow-page',
        slow(5, () => {
          cacheLife({ revalidate: 60, expire: 600 })
        }),
      )
      vi.unstubAllGlobals()
      expect(rari.pageExpiresAt).toBe(startedAt + 60 * SECOND)
    })

    it('still keeps a function that calls a slow one', async () => {
      const inner = slow(5, () => {
        cacheLife({ revalidate: 1, expire: 600 })
      })
      const outer = async () => call('slow-inner', inner)
      expect(await call('around-slow', outer)).toBe(1)
      expect(await call('around-slow', outer)).toBe(1)
    })
  })

  it('rejects a profile name that does not exist', async () => {
    const load = counter(() => {
      cacheLife(castMock<'hours'>('hourly'))
    })
    await expect(call('unknown-profile', load)).rejects.toThrow('no profile named "hourly"')
  })

  it('rejects an expire that is not longer than the given revalidate', async () => {
    const load = counter(() => {
      cacheLife({ revalidate: 60, expire: 60 })
    })
    await expect(call('invalid', load)).rejects.toThrow('expire must be longer than revalidate')
  })

  it('never stores a value that is stale or expired at once', async () => {
    for (const life of [{ revalidate: 0 }, { expire: 0 }]) {
      const load = counter(() => {
        cacheLife(life)
      })
      const id = `uncached-${JSON.stringify(life)}`
      expect(await call(id, load)).toBe(1)
      expect(await call(id, load)).toBe(2)
    }
  })

  it('uses the shortest of several cacheLife calls', async () => {
    const load = counter(() => {
      cacheLife('minutes')
      cacheLife('days')
    })
    await call('several', load)
    vi.advanceTimersByTime(61 * MINUTE)
    expect(await call('several', load)).toBe(2)
  })

  describe('of a cached function inside another', () => {
    const short = () => {
      cacheLife({ revalidate: 10, expire: 30 })
    }

    it('shortens the outer one when it sets none', async () => {
      const inner = counter(short)
      const outer = counter(() => {})
      const load = async () => {
        await call('short-inner', inner)
        return outer()
      }
      await call('default-outer', load)
      vi.advanceTimersByTime(31 * SECOND)
      expect(await call('default-outer', load)).toBe(2)
    })

    it('shortens the outer one when the inner value was already cached', async () => {
      const inner = counter(short)
      const outer = counter(() => {})
      const load = async () => {
        await call('cached-inner', inner)
        return outer()
      }
      await call('cached-inner', inner)
      await call('outer-of-cached', load)
      vi.advanceTimersByTime(31 * SECOND)
      expect(await call('outer-of-cached', load)).toBe(2)
    })

    it('leaves an outer one that sets its own alone', async () => {
      const inner = counter(short)
      const outer = counter(() => {
        cacheLife('hours')
      })
      const load = async () => {
        await call('ignored-inner', inner)
        return outer()
      }
      await call('explicit-outer', load)
      vi.advanceTimersByTime(31 * SECOND)
      expect(await call('explicit-outer', load)).toBe(1)
      await settle()
      expect(await call('explicit-outer', load)).toBe(1)
    })

    it('never puts an old inner value into a new outer one', async () => {
      const inner = counter(() => {
        cacheLife({ revalidate: 10, expire: 3600 })
      })
      await call('old-inner', inner)
      vi.advanceTimersByTime(11 * SECOND)
      expect(await call('new-outer', async () => call('old-inner', inner))).toBe(2)
    })
  })

  describe('nesting', () => {
    it('refuses a private cache inside a shared one', async () => {
      for (const outer of ['default', 'remote'])
        await expect(
          call(`outer-${outer}`, async () => call('private-inner', () => 1, 'private'), outer),
        ).rejects.toThrow("'use cache: private' can't be used inside")
    })

    it('refuses a remote cache inside a private one', async () => {
      await expect(
        call('private-outer', async () => call('remote-inner', () => 1, 'remote'), 'private'),
      ).rejects.toThrow("'use cache: remote' can't be used inside")
    })
  })
})
