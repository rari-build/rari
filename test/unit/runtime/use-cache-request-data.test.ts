import { AsyncLocalStorage } from 'node:async_hooks'
import { cookies, headers } from '@rari/headers'
import {
  $$cache__,
  cacheTag,
  connection,
  revalidateTag,
  setUseCacheBuildId,
} from '@rari/use-cache/runtime/cache-wrapper'
import { getRariGlobal } from '@rari/use-cache/runtime/shared/rari-global'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'
import { isThenable } from '../../helpers/is-thenable'

const DYNAMIC_DEPTH = 'useCacheDynamicDepth'

interface Visitor {
  readonly name: string
  dynamicDepth: number
}

const visitors = new AsyncLocalStorage<Visitor>()

const requestGlobals: PropertyDescriptorMap = {
  requestStorage: { configurable: true, value: visitors },
  cookies: {
    configurable: true,
    value: () => ({ get: () => ({ name: 'session', value: visitors.getStore()?.name }) }),
  },
  headers: {
    configurable: true,
    value: () => new Headers({ authorization: visitors.getStore()?.name ?? '' }),
  },
  [DYNAMIC_DEPTH]: {
    configurable: true,
    get: () => visitors.getStore()?.dynamicDepth ?? 0,
    set: (depth: number) => {
      const visitor = visitors.getStore()
      if (visitor) visitor.dynamicDepth = depth
    },
  },
}

async function call(kind: string, id: string, fn: () => unknown): Promise<unknown> {
  try {
    return $$cache__(kind, id, 0, fn, [])
  } catch (error) {
    if (isThenable(error)) return error
    throw error
  }
}

async function asVisitor<T>(name: string, run: () => Promise<T>): Promise<T> {
  return visitors.run({ name, dynamicDepth: 0 }, run)
}

const readCookie = async () => (await cookies()).get('session')?.value
const readHeader = async () => (await headers()).get('authorization')

describe('request data inside cached functions', () => {
  let original: PropertyDescriptorMap

  beforeEach(() => {
    setUseCacheBuildId('request-data')
    const rari = getRariGlobal()
    original = Object.getOwnPropertyDescriptors(rari)
    Object.defineProperties(rari, requestGlobals)
  })

  afterEach(() => {
    const rari = getRariGlobal()
    for (const key of Object.keys(requestGlobals)) Reflect.deleteProperty(rari, key)
    Object.defineProperties(rari, original)
    setUseCacheBuildId('development')
  })

  for (const kind of ['default', 'remote', 'custom']) {
    for (const [api, read] of [
      ['cookies', readCookie],
      ['headers', readHeader],
    ] as const) {
      it(`rejects ${api}() in a ${kind} cache`, async () => {
        const id = `${kind}-${api}`
        for (const name of ['alice', 'bob']) {
          const result = asVisitor(name, async () => call(kind, id, read))
          await expect(result).rejects.toThrow(`${api}() can't be used inside`)
        }
      })
    }
  }

  it('rejects request data in a private cache that a shared one calls', async () => {
    const outer = async () => call('private', 'nested-inner', readCookie)
    const result = asVisitor('alice', async () => call('default', 'nested-outer', outer))
    await expect(result).rejects.toThrow("'use cache: private' can't be used inside 'use cache'")
  })

  for (const [api, read] of [
    ['cookies', readCookie],
    ['headers', readHeader],
  ] as const) {
    it(`gives each visitor their own private ${api}()`, async () => {
      const id = `private-${api}`
      const one = async (name: string) => asVisitor(name, async () => call('private', id, read))

      expect([await one('alice'), await one('bob')]).toEqual(['alice', 'bob'])
      expect(await Promise.all([one('carol'), one('dave')])).toEqual(['carol', 'dave'])
    })
  }

  it('reuses a private result within a request but not across requests', async () => {
    let calls = 0
    const count = () => ++calls
    const twice = async () => {
      const together = await Promise.all([
        call('private', 'reuse', count),
        call('private', 'reuse', count),
      ])
      return [...together, await call('private', 'reuse', count)]
    }

    expect(await asVisitor('alice', twice)).toEqual([1, 1, 1])
    expect(await asVisitor('alice', twice)).toEqual([2, 2, 2])
  })

  it('reuses a private result between the metadata and the page of one request', async () => {
    let calls = 0
    const count = () => ++calls
    const rendering = new Map()
    Object.defineProperty(getRariGlobal(), 'renderCache', {
      configurable: true,
      value: () => rendering,
    })
    const read = async () => asVisitor('alice', async () => call('private', 'two-scripts', count))

    expect([await read(), await read()]).toEqual([1, 1])
    Reflect.deleteProperty(getRariGlobal(), 'renderCache')
  })

  it('computes a private result again after its tag is revalidated', async () => {
    let calls = 0
    const count = () => {
      cacheTag('private-posts')
      return ++calls
    }

    await asVisitor('alice', async () => {
      expect(await call('private', 'revalidated', count)).toBe(1)
      await revalidateTag('private-posts')
      expect(await call('private', 'revalidated', count)).toBe(2)
    })
  })

  it('does not keep private results when there is no request', async () => {
    let calls = 0
    const count = () => ++calls

    expect([
      await call('private', 'no-request', count),
      await call('private', 'no-request', count),
    ]).toEqual([1, 2])
  })

  it('marks the page as dynamic whenever a private cache is used', async () => {
    await asVisitor('alice', async () => {
      await call('private', 'dynamic', () => 'value')
      expect(visitors.getStore()?.dynamicDepth).toBeGreaterThan(0)
    })
  })

  it('marks the page as different for every request after connection()', async () => {
    await asVisitor('alice', async () => {
      await connection()
      expect(visitors.getStore()?.dynamicDepth).toBeGreaterThan(0)
      expect(getRariGlobal().readsRequestData).toBe(true)
    })
    getRariGlobal().readsRequestData = undefined
  })

  it('gives each run of a shared cached function its own React.cache', async () => {
    const seen: unknown[] = []
    const remember = () => {
      seen.push(getRariGlobal().sharedReactCache?.())
    }
    await asVisitor('alice', async () => {
      await call('default', 'react-cache-a', remember)
      await call('default', 'react-cache-b', remember)
      await call('private', 'react-cache-private', remember)
      remember()
    })
    expect(seen).toEqual([expect.any(Map), expect.any(Map), undefined, undefined])
    expect(seen[0]).not.toBe(seen[1])
  })

  it('allows request data in components that a cached function returns', async () => {
    const render = await asVisitor('alice', async () => call('default', 'child', () => readCookie))
    expect(render).toBe(readCookie)
    expect(await asVisitor('bob', readCookie)).toBe('bob')
  })
})
