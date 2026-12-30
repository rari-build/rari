import {
  $$cache__,
  cacheLife,
  cacheTag,
  resetUseCacheBuildIdForTests,
  revalidateTag,
  setUseCacheBuildId,
} from '@rari/use-cache/runtime/cache-wrapper'
import { CUSTOM_CACHE_OPS, hasCustomOps } from '@rari/use-cache/runtime/storage/custom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { isThenable } from '../../helpers/is-thenable'
import { patchDenoOps, restoreDeno } from './deno-mock'

async function call(id: string, fn: () => unknown): Promise<unknown> {
  try {
    return $$cache__('remote', id, 0, fn, [])
  } catch (error) {
    if (isThenable(error)) return error
    throw error
  }
}

async function tick(): Promise<void> {
  return new Promise(resolve => {
    setImmediate(resolve)
  })
}

function createStore() {
  const entries = new Map<string, { value: string; tags: readonly string[] }>()
  const revalidated: string[] = []
  const computedSince: number[] = []
  let version = 0
  let heldRead: Promise<void> | undefined

  return {
    entries,
    revalidated,
    computedSince,
    /** Holds up the next read until the returned function is called. */
    holdNextRead: () => {
      let release = () => {}
      heldRead = new Promise(resolve => {
        release = resolve
      })
      return () => {
        release()
      }
    },
    ops: {
      op_use_cache_remote_handler: () => 'custom',
      [CUSTOM_CACHE_OPS.read]: async (key: string) => {
        const held = heldRead
        heldRead = undefined
        await held
        const since = String(Date.now())
        return { version: String(version), since, hit: entries.get(key) ?? null }
      },
      [CUSTOM_CACHE_OPS.write]: (
        key: string,
        value: string,
        _ttlMs: number,
        tags: readonly string[],
        since: string,
      ) => {
        computedSince.push(Number(since))
        entries.set(key, { value, tags })
      },
      [CUSTOM_CACHE_OPS.delete]: (key: string) => {
        entries.delete(key)
      },
      [CUSTOM_CACHE_OPS.version]: () => String(version),
      [CUSTOM_CACHE_OPS.revalidateTag]: (tag: string) => {
        version += 1
        revalidated.push(tag)
        for (const [key, { tags }] of entries) if (tags.includes(tag)) entries.delete(key)
      },
    },
  }
}

describe("'use cache: remote' with a custom handler", () => {
  let store: ReturnType<typeof createStore>

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    setUseCacheBuildId('custom-storage')
    store = createStore()
    patchDenoOps(store.ops)
  })

  afterEach(() => {
    restoreDeno()
    vi.useRealTimers()
    resetUseCacheBuildIdForTests()
  })

  it('needs every op', () => {
    expect(hasCustomOps()).toBe(true)
    restoreDeno()
    expect(hasCustomOps()).toBe(false)
    patchDenoOps(store.ops)
  })

  it('keeps results in the handler until their tag is revalidated', async () => {
    let calls = 0
    const load = () => {
      cacheTag('posts')
      return ++calls
    }
    expect([await call('tagged', load), await call('tagged', load)]).toEqual([1, 1])
    expect([...store.entries.values()].map(({ tags }) => tags)).toEqual([['posts']])

    await revalidateTag('posts')
    expect(store.revalidated).toEqual(['posts'])
    expect(await call('tagged', load)).toBe(2)
  })

  it('tells the handler when computing the value started', async () => {
    const startedAt = Date.now()
    await call('since', () => {
      vi.setSystemTime(startedAt + 5000)
      return 1
    })
    expect(store.computedSince).toEqual([startedAt])
  })

  it('never gives a cached function an old value that a page is reading', async () => {
    let calls = 0
    const inner = () => {
      cacheLife({ revalidate: 60, expire: 3600 })
      return ++calls
    }
    await call('inner', inner)
    vi.setSystemTime(Date.now() + 61_000)

    const release = store.holdNextRead()
    const page = call('inner', inner)
    await tick()
    const outer = call('outer', async () => call('inner', inner))
    for (let i = 0; i < 5; i++) await tick()
    release()

    expect(await page).toBe(1)
    expect(await outer).toBe(2)
  })
})
