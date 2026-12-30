import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  $$cache__ as realCache,
  resetUseCacheBuildIdForTests,
  setUseCacheBuildId,
} from '@rari/use-cache/runtime/cache-wrapper'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

interface TransformAddon {
  transformUseCache: (
    source: string,
    options: Readonly<{ filename: string; hashSalt: string }>,
  ) => { code: string }
}

function addonPath(): string | undefined {
  const extension = { darwin: 'dylib', win32: 'dll' }[process.platform as string] ?? 'so'
  return [
    `packages/use-cache-${process.platform}-${process.arch}/rari_use_cache.node`,
    'target/debug/rari_use_cache.node',
    `target/debug/librari_use_cache.${extension}`,
  ]
    .map(file => path.join(process.cwd(), file))
    .find(file => fs.existsSync(file))
}

const found = addonPath()

interface CacheCall {
  readonly id: string
  readonly module: readonly unknown[]
  readonly local: Readonly<Record<string, unknown>>
  readonly args: readonly unknown[]
}

function isTransformAddon(value: unknown): value is TransformAddon {
  return typeof value === 'object' && value !== null && 'transformUseCache' in value
}

function loadAddon(): TransformAddon {
  const loaded: unknown = createRequire(import.meta.url)(found ?? '')
  if (!isTransformAddon(loaded)) throw new TypeError('use-cache addon is missing its transform')
  return loaded
}

async function run(source: string): Promise<{ value: unknown; calls: CacheCall[] }> {
  const { code } = loadAddon().transformUseCache(source, {
    filename: 'nested.js',
    hashSalt: 'test',
  })
  const calls: CacheCall[] = []

  function $$cache__(
    _kind: string,
    id: string,
    _count: number,
    fn: (...args: readonly unknown[]) => unknown,
    all: readonly [readonly unknown[], ...unknown[]],
    locals: Readonly<{ name: string; values: Readonly<Record<string, unknown>> }>,
  ): never {
    const [[boundId, ...module], ...args] = all
    expect(boundId).toBe(id)
    calls.push({ id, module, local: locals.values, args })
    // oxlint-disable-next-line typescript/only-throw-error the runtime suspends by throwing a promise
    throw Promise.resolve(fn(...all))
  }

  // oxlint-disable-next-line typescript/no-implied-eval, typescript/no-unsafe-call, no-new-func runs the transform's own output
  const main: unknown = new Function('$$cache__', `${code}\nreturn main()`)($$cache__)
  return { value: await main, calls }
}

function runForReal(source: string): unknown {
  const { code } = loadAddon().transformUseCache(source, {
    filename: 'nested.js',
    hashSalt: crypto.randomUUID(),
  })
  // oxlint-disable-next-line typescript/no-implied-eval, typescript/no-unsafe-call, no-new-func runs the transform's own output
  const main: unknown = new Function(
    '$$cache__',
    'registerServerReference',
    `${code}\nreturn main()`,
  )(realCache, () => {})
  return main
}

describe.skipIf(found == null)('values that change around a cached function', () => {
  beforeEach(() => {
    setUseCacheBuildId('changing-values')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    resetUseCacheBuildIdForTests()
  })

  const loadForEach = `
    const pending = []
    for (user of ['alice', 'bob']) pending.push(load())
    const together = await Promise.all(pending)
    user = 'alice'
    return [...together, await load()]
  `

  it.each([
    [
      'a local variable',
      `async function main() {
      let user
      const load = async () => { 'use cache'; return user }
      ${loadForEach}
    }`,
    ],
    [
      'a default parameter',
      `async function main() {
      let user
      const load = async (id = user) => { 'use cache'; return id }
      ${loadForEach}
    }`,
    ],
    [
      'a variable that a helper reads',
      `async function main() {
      let user
      const name = () => user
      const load = async () => { 'use cache'; return name() }
      ${loadForEach}
    }`,
    ],
    [
      'a module variable',
      `
      let user
      const load = async () => { 'use cache'; return user }
      async function main() { ${loadForEach} }
    `,
    ],
    [
      'a module variable in a top-level function',
      `
      let user
      async function load(id = user) { 'use cache'; return id === user ? user : 'mixed' }
      async function main() { ${loadForEach} }
    `,
    ],
  ])('keeps results apart when they use %s', async (_name, source) => {
    expect(await runForReal(source)).toEqual(['alice', 'bob', 'alice'])
  })

  it.each([
    [
      'local',
      `async function main() {
      let db
      const connect = async () => { db ??= 'connected' }
      const load = async () => { 'use cache'; await connect(); return db }
      return load()
    }`,
    ],
    [
      'module',
      `
      let db
      async function connect() { db ??= 'connected' }
      async function load() { 'use cache'; await connect(); return db }
      async function main() { return load() }
    `,
    ],
    [
      'local',
      `async function main() {
      let db
      let connect
      connect = async () => { db ??= 'connected' }
      const load = async () => { 'use cache'; await connect(); return db }
      return load()
    }`,
    ],
    [
      'module',
      `
      let db
      let connect
      connect = async () => { db ??= 'connected' }
      async function load() { 'use cache'; await connect(); return db }
      async function main() { return load() }
    `,
    ],
    [
      'module',
      `
      let db
      let client
      if (!client) client = db ? null : { async connect() { db ??= 'connected' } }
      async function load() { 'use cache'; await client.connect(); return db }
      async function main() { return load() }
    `,
    ],
  ])('sees a %s variable that it sets itself', async (_name, source) => {
    expect(await runForReal(source)).toBe('connected')
  })

  it.each([
    ['set', 'helper.value = user', 'helper.value'],
    ['set through a type cast', '(helper).value = user', "helper['value']"],
    [
      'assigned',
      'Object.assign(helper, { value: user })',
      '(({ value }) => value)({ ...helper }) ?? helper?.value',
    ],
  ])('keeps results apart when a property of a helper is %s', async (_name, write, read) => {
    const visitors = await runForReal(`
      async function render(user) {
        function helper() { return 0 }
        ${write}
        const load = async () => { 'use cache'; return ${read} }
        return load()
      }
      async function main() { return [await render('alice'), await render('bob')] }
    `)
    expect(visitors).toEqual(['alice', 'bob'])
  })

  it('keeps results apart when other code is assigned a function that sets the variable', async () => {
    const source = `
      let user
      let result
      const run = fn => fn()
      async function load() { 'use cache'; return [user, typeof result][0] }
      async function main() {
        const pending = []
        for (const name of ['alice', 'bob']) result = run(() => { user = name; pending.push(load()) })
        return Promise.all(pending)
      }
    `
    expect(await runForReal(source)).toEqual(['alice', 'bob'])
  })

  it.each([
    ['its type', "typeof reset === 'function'"],
    ['the type of its method', "typeof tools.reset === 'function'"],
    ['whether it exists', 'reset ? true : false'],
    ['whether it is missing', '!reset === false'],
    ['whether it is another one', 'reset !== null'],
  ])(
    'keeps results apart when they only check a function that sets the variable: %s',
    async (_name, check) => {
      const source = (declare: string) => `
      let user
      ${declare}
      const tools = { reset: () => { user = null } }
      async function load() { 'use cache'; return [user, ${check}] }
      async function main() {
        const pending = []
        for (user of ['alice', 'bob']) pending.push(load())
        return Promise.all(pending)
      }
    `
      for (const declare of [
        'let reset; reset = () => { user = null }',
        'function reset() { user = null }',
      ])
        expect(await runForReal(source(declare))).toEqual([
          ['alice', true],
          ['bob', true],
        ])
    },
  )

  it('sees a variable that a function it passes on sets', async () => {
    const source = `
      let db
      let connect
      connect = async () => { db ??= 'connected' }
      const retry = async fn => fn()
      async function load() { 'use cache'; if (connect) await retry(connect); return db }
      async function main() { return load() }
    `
    expect(await runForReal(source)).toBe('connected')
  })

  it("accepts 'use strict' in a function that uses a changing variable", async () => {
    const source = `
      let user
      async function load() { 'use cache'; 'use strict'; return user }
      async function main() { user = 'ada'; return load() }
    `
    expect(await runForReal(source)).toBe('ada')
  })

  it('still caches a helper that reads a variable set before', async () => {
    const result = await runForReal(`
      async function main() {
        let locale = 'en'
        if (locale) locale = 'fr'
        const label = () => locale
        const load = async () => { 'use cache'; return [label(), Math.random()] }
        const [first, second] = [await load(), await load()]
        return { label: first[0], isCached: first[1] === second[1] }
      }
    `)
    expect(result).toEqual({ label: 'fr', isCached: true })
  })
})

describe.skipIf(found == null)('nested use cache functions', () => {
  it('keeps hoisting, defaults and captured variables working', async () => {
    const { value, calls } = await run(`
      async function main() {
        const user = 'ada'
        return load()
        async function load(id = user, ...rest) { 'use cache'; return [user, id, rest] }
      }
    `)
    expect(value).toEqual(['ada', 'ada', []])
    expect(calls).toMatchObject([{ module: [], local: { user: 'ada' }, args: [] }])
  })

  it('caches arrows, methods and function expressions', async () => {
    const { value, calls } = await run(`
      async function main() {
        const n = 1
        const one = async x => { 'use cache'; return x + n }
        const two = async function (x) { 'use cache'; return x + n }
        const api = { async three(x) { 'use cache'; return x + n }, four: async (x) => { 'use cache'; return x + n } }
        class Api { static async five(x) { 'use cache'; return x + n } }
        return [await one(1), await two(2), await api.three(3), await api.four(4), await Api.five(5)]
      }
    `)
    expect(value).toEqual([2, 3, 4, 5, 6])
    expect(calls.map(call => call.local)).toEqual([
      { n: 1 },
      { n: 1 },
      { n: 1 },
      { n: 1 },
      { n: 1 },
    ])
    expect(new Set(calls.map(call => call.id)).size).toBe(5)
  })

  it('gives functions with the same name different ids', async () => {
    const { calls } = await run(`
      async function main() {
        const a = async () => { const load = async () => { 'use cache'; return 1 }; return load() }
        const b = async () => { const load = async () => { 'use cache'; return 2 }; return load() }
        return [await a(), await b()]
      }
    `)
    expect(calls[0].id).not.toBe(calls[1].id)
  })

  it('handles a cached function inside another cached function', async () => {
    const { value, calls } = await run(`
      async function main() {
        const outer = async user => {
          'use cache'
          const inner = async id => { 'use cache'; return user + id }
          return inner('!')
        }
        return outer('ada')
      }
    `)
    expect(value).toBe('ada!')
    expect(calls.map(call => [call.local, call.args])).toEqual([
      [{}, ['ada']],
      [{ user: 'ada' }, ['!']],
    ])
  })

  it('reads captured values when called, not when defined', async () => {
    const { calls } = await run(`
      async function main() {
        const load = async () => { 'use cache'; return later }
        const later = 'ready'
        return load()
      }
    `)
    expect(calls[0].local).toEqual({ later: 'ready' })
  })

  it('keys a local helper by the values it reads', async () => {
    const { value, calls } = await run(`
      async function main() {
        const user = 'ada'
        const greet = name => 'hi ' + name
        function label() { return greet(user) }
        const load = async () => { 'use cache'; return label() }
        return load()
      }
    `)
    expect(value).toBe('hi ada')
    expect(calls[0].local).toEqual({ user: 'ada' })
  })

  it('keeps a helper it cannot expand in the key', async () => {
    const { calls } = await run(`
      async function main() {
        let label = () => 'a'
        label = () => 'b'
        const load = async () => { 'use cache'; return label() }
        return load()
      }
    `)
    expect(calls[0].local.label).toBeTypeOf('function')
  })
})
