import type { MockBackend } from './deno-mock'
import { $$cache__, setUseCacheBuildId } from '@rari/use-cache/runtime/cache-wrapper'
import { REDB_CACHE_OPS } from '@rari/use-cache/runtime/storage/redb'
import { REDIS_CACHE_OPS } from '@rari/use-cache/runtime/storage/redis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { isThenable } from '../../helpers/is-thenable'
import { patchDenoBackend, patchDenoOps, restoreDeno } from './deno-mock'

function installOpsMock(backend: MockBackend, remoteHandler: 'redis' | 'redb' | 'test' = 'redis') {
  patchDenoBackend(REDIS_CACHE_OPS, backend, { remoteHandler })
}

const CACHE_LIMIT = 1000
const FILL_COUNT = CACHE_LIMIT + 1

async function callCache<Args extends unknown[]>(
  kind: string,
  id: string,
  argCount: number,
  fn: (...args: Args) => unknown,
  args: Args,
): Promise<unknown> {
  try {
    return $$cache__(kind, id, argCount, fn, args)
  } catch (e) {
    if (isThenable(e)) return e
    throw e
  }
}

function makeInMemoryBackend(): MockBackend {
  const store = new Map<string, string>()
  return {
    read: key => store.get(key) ?? null,
    write: (key, value) => {
      store.set(key, value)
    },
  }
}

describe('$$cache__', () => {
  beforeEach(() => {
    setUseCacheBuildId('test-build-id')
  })

  afterEach(() => {
    restoreDeno()
    setUseCacheBuildId('development')
  })

  it('caches identical calls', async () => {
    let callCount = 0
    const fn = (a: number, b: number) => {
      callCount++
      return a + b
    }
    const id = 'identical-calls'

    await callCache('default', id, 2, fn, [1, 2])
    await callCache('default', id, 2, fn, [1, 2])
    expect(callCount).toBe(1)
  })

  it('uses different cache keys for different args', async () => {
    let callCount = 0
    const fn = (a: number, b: number) => {
      callCount++
      return a + b
    }
    const id = 'diff-args'

    await callCache('default', id, 2, fn, [1, 2])
    await callCache('default', id, 2, fn, [3, 4])
    expect(callCount).toBe(2)
  })

  it('uses different cache keys for different kinds', async () => {
    let callCount = 0
    const fn = (a: number) => {
      callCount++
      return a
    }
    const id = 'diff-kinds'

    await callCache('default', id, 1, fn, [1])
    await callCache('other', id, 1, fn, [1])
    expect(callCount).toBe(2)
  })

  it('uses different cache keys for different build ids', async () => {
    let callCount = 0
    const fn = (a: number) => {
      callCount++
      return a
    }
    const id = 'diff-build-id'

    setUseCacheBuildId('build-a')
    await callCache('default', id, 1, fn, [1])
    setUseCacheBuildId('build-b')
    await callCache('default', id, 1, fn, [1])
    expect(callCount).toBe(2)
  })

  it('uses different cache keys when plain object key insertion order differs', async () => {
    let callCount = 0
    const fn = (..._args: readonly unknown[]) => {
      callCount++
      return 'ok'
    }
    const id = 'object-key-order'

    await callCache('default', id, 1, fn, [{ a: 1, b: 2 }])
    await callCache('default', id, 1, fn, [{ b: 2, a: 1 }])
    expect(callCount).toBe(2)
  })

  it('supports rich and circular cache key args', async () => {
    let callCount = 0
    const fn = (..._args: readonly unknown[]) => {
      callCount++
      return 'ok'
    }
    const id = 'rich-cache-key'
    const circular: { self?: unknown } = {}
    circular.self = circular

    const args = [
      1n,
      new Date('2024-01-01T00:00:00.000Z'),
      new Map([['a', new Set([1, 2])]]),
      /abc/gi,
      circular,
      Symbol.for('cache-key'),
    ] as const

    await callCache('default', id, 1, fn, [...args])
    await callCache('default', id, 1, fn, [...args])
    expect(callCount).toBe(1)
  })

  it('returns cached value for identical calls', async () => {
    const fn = (a: number) => a * 2
    const id = 'return-value'

    const r1 = await callCache('default', id, 1, fn, [5])
    const r2 = await callCache('default', id, 1, fn, [5])
    expect(r1).toBe(10)
    expect(r2).toBe(10)
  })

  it('evicts least recently used resolved entries after exceeding the LRU max size', async () => {
    let callCount = 0
    const fn = (a: number) => {
      callCount++
      return a * 2
    }
    const id = 'evicts-resolved-entry'

    for (let i = 0; i < FILL_COUNT; i++) {
      await callCache('default', id, 1, fn, [i])
    }

    await callCache('default', id, 1, fn, [0])
    expect(callCount).toBe(FILL_COUNT + 1)
  })

  it('falls back to memory storage when Deno.core.ops is missing for kind=remote', async () => {
    restoreDeno()

    let calls = 0
    const fn = (a: number) => {
      calls++
      return a + 1
    }

    const result = await callCache('remote', 'remote-fallback-no-ops', 1, fn, [5])
    expect(result).toBe(6)
    expect(calls).toBe(1)

    const second = await callCache('remote', 'remote-fallback-no-ops', 1, fn, [5])
    expect(second).toBe(6)
    expect(calls).toBe(1)
  })

  it('falls back to memory storage when remote ops exist but handler is not configured', async () => {
    const remoteCalls: string[] = []
    patchDenoOps(
      Object.fromEntries(
        [...Object.values(REDB_CACHE_OPS), ...Object.values(REDIS_CACHE_OPS)].map(name => [
          name,
          () => {
            remoteCalls.push(name)
          },
        ]),
      ),
    )

    let calls = 0
    const fn = (a: number) => {
      calls++
      return a + 1
    }

    await callCache('remote', 'remote-fallback-unconfigured', 1, fn, [5])
    await callCache('remote', 'remote-fallback-unconfigured', 1, fn, [5])
    expect(calls).toBe(1)
    expect(remoteCalls).toEqual([])
  })

  it('includes bound closure values in cache keys', async () => {
    const prefix = 'v1'
    let calls = 0
    const fn = (_bound: readonly unknown[], id: string) => {
      calls++
      return `${prefix}:${id}`
    }
    const bound = ['bound-closure-args', prefix]

    await callCache('default', 'bound-closure-args', 1, fn, [bound, 'a'])
    await callCache('default', 'bound-closure-args', 1, fn, [['bound-closure-args', 'v2'], 'a'])
    expect(calls).toBe(2)
  })

  it('reuses cache entries when bound closure values are unchanged', async () => {
    const prefix = 'stable'
    let calls = 0
    const fn = (_bound: readonly unknown[], id: string) => {
      calls++
      return `${prefix}:${id}`
    }
    const bound = ['stable-bound-closure', prefix, () => prefix]

    await callCache('default', 'stable-bound-closure', 1, fn, [bound, 'a'])
    await callCache('default', 'stable-bound-closure', 1, fn, [bound, 'a'])
    expect(calls).toBe(1)
  })

  it('reads from mock backend on cache hit', async () => {
    const backend = makeInMemoryBackend()
    installOpsMock(backend)

    let calls = 0
    const fn = (a: number) => {
      calls++
      return a * 10
    }

    const r1 = await callCache('remote', 'hit-test', 1, fn, [3])
    expect(r1).toBe(30)
    expect(calls).toBe(1)

    const r2 = await callCache('remote', 'hit-test', 1, fn, [3])
    expect(r2).toBe(30)
    expect(calls).toBe(1)
  })

  it('keeps caching after the request reads request data', async () => {
    let calls = 0
    const fn = (session: unknown) => `${String(session)}:${++calls}`

    const { runWithUseCacheDynamicContext, resetUseCacheDynamicContextForTests } =
      await import('@rari/use-cache/runtime/cache-dynamic-context')

    await runWithUseCacheDynamicContext(async () => {
      for (const kind of ['default', 'remote']) {
        calls = 0
        expect(await callCache(kind, 'after-dynamic', 1, fn, ['alice'])).toBe('alice:1')
        expect(await callCache(kind, 'after-dynamic', 1, fn, ['bob'])).toBe('bob:2')
        expect(await callCache(kind, 'after-dynamic', 1, fn, ['alice'])).toBe('alice:1')
      }
    })
    resetUseCacheDynamicContextForTests()
  })

  it('caches a component by its props when React passes an extra argument', async () => {
    const component = (props: Readonly<{ name: string }>, _ref?: unknown) => props.name

    for (const name of ['a', 'b'])
      expect(await callCache('default', 'props', 1, component, [{ name }, undefined])).toBe(name)
  })

  it('tells calls apart by every argument they pass', async () => {
    const first = (...args: readonly unknown[]) => JSON.stringify(args[0])

    for (const args of [
      ['a', 'z'],
      ['b', 'z'],
      [['a', 1], 'z'],
      [['b', 1], 'z'],
    ])
      expect(await callCache('default', 'every-argument', 1, first, args)).toBe(
        JSON.stringify(args[0]),
      )
  })

  it('tells simultaneous calls with different promises apart', async () => {
    const fn = (value: unknown) => value
    const both = ['a', 'b'].map(async value =>
      callCache('default', 'promises', 1, fn, [Promise.resolve(value)]),
    )
    expect(await Promise.all(both)).toEqual(['a', 'b'])
  })

  const unrepresentable: ReadonlyArray<readonly [string, (session: string) => unknown]> = [
    ['a function', session => () => session],
    ['an object with methods', session => ({ get: () => session })],
    [
      'a promise for an object with methods',
      async session => Promise.resolve({ get: () => session }),
    ],
    ['a nested function', session => [{ deep: new Map([['get', () => session]]) }]],
    [
      'a class instance',
      session =>
        new (class Session {
          readonly name = session
        })(),
    ],
  ]

  for (const [name, wrap] of unrepresentable) {
    it(`never caches a call that receives ${name}`, async () => {
      let calls = 0
      const fn = (_value: unknown) => ++calls
      for (const kind of ['default', 'remote', 'private']) {
        calls = 0
        const id = `unrepresentable-${name}`
        const run = async (session: string) => callCache(kind, id, 1, fn, [wrap(session)])
        expect(await Promise.all([run('alice'), run('bob')])).toEqual([1, 2])
        expect(await run('alice')).toBe(3)
      }
    })
  }

  it('tells regular expressions and registered symbols apart', async () => {
    let calls = 0
    const fn = (_value: unknown) => ++calls
    for (const [pattern, expected] of [
      [/a/g, 1],
      [/b/g, 2],
      [/a/i, 3],
      [/a/g, 1],
      [Symbol.for('a'), 4],
      [Symbol.for('b'), 5],
      [Symbol.for('a'), 4],
    ] as const)
      expect(await callCache('default', 'patterns', 1, fn, [pattern])).toBe(expected)
  })

  it('caches text that looks like a placeholder', async () => {
    let calls = 0
    const fn = (_text: string) => ++calls
    await callCache('default', 'placeholder-text', 1, fn, ['$T'])
    expect(await callCache('default', 'placeholder-text', 1, fn, ['$T'])).toBe(1)
    expect(await callCache('default', 'placeholder-text', 1, fn, ['"$T"'])).toBe(2)
    expect(await callCache('default', 'placeholder-text', 1, fn, ['"$T"'])).toBe(2)
  })

  describe('captured local values', () => {
    class Client {}

    async function callNested(id: string, values: Readonly<Record<string, unknown>>) {
      const fn = vi.fn((_bound: readonly string[]) => 'result')
      const call = async () => {
        try {
          return $$cache__('default', id, 0, fn, [[id]], { name: 'load', values })
        } catch (error) {
          if (isThenable(error)) return error
          throw error
        }
      }
      await call()
      await call()
      return fn
    }

    it('are part of the key', async () => {
      expect(await callNested('local-key', { user: 'ada' })).toHaveBeenCalledTimes(1)
      expect(await callNested('local-key', { user: 'ada' })).not.toHaveBeenCalled()
      expect(await callNested('local-key', { user: 'bob' })).toHaveBeenCalledTimes(1)
    })

    it('warn once, by name, when they stop a function from being cached', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fn = await callNested('local-warning', { user: 'ada', client: new Client() })
      await new Promise(resolve => {
        setTimeout(resolve, 20)
      })
      const messages = warn.mock.calls.map(([message]) => String(message))
      warn.mockRestore()

      expect(fn).toHaveBeenCalledTimes(2)
      expect(messages).toHaveLength(1)
      expect(messages[0]).toContain('`load`')
      expect(messages[0]).toContain('`client`')
      expect(messages[0]).not.toContain('`user`')
    })
  })

  describe('uncacheable arguments', () => {
    class Client {}

    async function warningsFor(id: string, args: readonly unknown[]) {
      async function loadUser(..._args: readonly unknown[]) {
        return Promise.resolve('result')
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await callCache('default', id, args.length, loadUser, [...args])
      await callCache('default', id, args.length, loadUser, [...args])
      await new Promise(resolve => {
        setTimeout(resolve, 20)
      })
      const messages = warn.mock.calls.map(([message]) => String(message))
      warn.mockRestore()
      return messages
    }

    it('warn once and name the argument', async () => {
      const messages = await warningsFor('argument-warning', ['ada', new Client()])

      expect(messages).toHaveLength(1)
      expect(messages[0]).toContain('`loadUser`')
      expect(messages[0]).toContain('uses argument 2,')
    })

    it('name the prop that holds JSX', async () => {
      const children = { $$typeof: Symbol.for('react.transitional.element'), type: 'p', props: {} }
      const messages = await warningsFor('children-warning', [{ title: 'Hi', children }, undefined])

      expect(messages).toHaveLength(1)
      expect(messages[0]).toContain('uses `children` in argument 1,')
      expect(messages[0]).not.toContain('`title`')
    })

    it('stay quiet for values that can be cached', async () => {
      expect(await warningsFor('quiet', [{ id: 1, tags: ['a'] }, undefined])).toEqual([])
    })
  })
})
