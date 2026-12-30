import {
  getActiveUseCacheTags,
  invalidateUseCacheTag,
} from '@rari/use-cache/runtime/invalidation/cache-tag-registry'
import {
  isPlainData,
  SharedMemoryCacheStorage,
} from '@rari/use-cache/runtime/storage/shared-memory'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  callCached,
  createDatabase,
  createSharedOps,
  loadIsolate,
  settleTimers,
} from './use-cache-harness'

function installSharedOps(): void {
  Reflect.set(globalThis, 'Deno', { core: { ops: createSharedOps() } })
}

describe('entries stored by another isolate', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'Deno')
  })

  it('are dropped when they are not readable', async () => {
    const ops = createSharedOps()
    Reflect.set(globalThis, 'Deno', { core: { ops } })
    ops.op_use_cache_shared_set('key', '{"value":1}', 1000)

    expect(await new SharedMemoryCacheStorage().read('key')).toBeNull()
    expect(ops.op_use_cache_shared_get('key')).toBeNull()
  })

  it('are watched from the moment their value started being computed', async () => {
    const register = vi.fn()
    const ops = { ...createSharedOps(), op_use_cache_tags_register: register }
    Reflect.set(globalThis, 'Deno', { core: { ops } })
    await new SharedMemoryCacheStorage().write('key', 1, {
      ttlMs: 1000,
      tags: ['posts'],
      startedAt: 1234,
    })
    expect(register).toHaveBeenCalledWith('key', ['posts'], 1234)
  })
})

describe('isPlainData', () => {
  it('accepts values that survive a JSON round trip', () => {
    for (const value of [null, 'a', 0, -1.5, true, [], {}, [1, 'a', { b: [null] }]])
      expect(isPlainData(value)).toBe(true)
    expect(isPlainData(Object.create(null))).toBe(true)
  })

  it('rejects values JSON would change or drop', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const sparse: unknown[] = []
    sparse[2] = 3
    const holeWithExtraKey: unknown[] = [1]
    holeWithExtraKey[2] = 3
    Reflect.set(holeWithExtraKey, 'extra', 1)
    const symbolKeyed: unknown[] = [1]
    Reflect.set(symbolKeyed, Symbol('s'), 1)
    for (const value of [
      undefined,
      Number.NaN,
      Infinity,
      1n,
      () => {},
      new Date(),
      new Map(),
      { a: undefined },
      { [Symbol('s')]: 1 },
      sparse,
      holeWithExtraKey,
      symbolKeyed,
      cyclic,
      { $$typeof: Symbol.for('react.transitional.element'), type: 'div' },
    ])
      expect(isPlainData(value)).toBe(false)
  })

  it('accepts the same object appearing twice without a cycle', () => {
    const shared = { a: 1 }
    expect(isPlainData({ x: shared, y: shared })).toBe(true)
  })
})

describe('shared use cache storage', () => {
  beforeEach(installSharedOps)
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'Deno')
  })

  it('serves plain data written by one worker to another', async () => {
    const workerA = new SharedMemoryCacheStorage()
    const workerB = new SharedMemoryCacheStorage()

    await workerA.write('k', { rows: [1, 2] }, { ttlMs: 60_000 })

    expect(await workerB.read('k')).toEqual({ value: { rows: [1, 2] } })
  })

  it('keeps other values in the worker that wrote them', async () => {
    const workerA = new SharedMemoryCacheStorage()
    const workerB = new SharedMemoryCacheStorage()
    const date = new Date(0)

    await workerA.write('k', date, { ttlMs: 60_000 })

    expect((await workerA.read('k'))?.value).toBe(date)
    expect(await workerB.read('k')).toBeNull()
  })

  it('drops a local value once any worker invalidates its key', async () => {
    const workerA = new SharedMemoryCacheStorage()
    const workerB = new SharedMemoryCacheStorage()

    await workerA.write('k', new Date(0), { ttlMs: 60_000, tags: ['posts'] })
    await invalidateUseCacheTag('posts', async key => workerB.delete(key))

    expect(await workerA.read('k')).toBeNull()
  })

  it('invalidates a tag across workers and forgets it', async () => {
    const workerA = new SharedMemoryCacheStorage()
    const workerB = new SharedMemoryCacheStorage()

    await workerA.write('a', 'one', { ttlMs: 60_000, tags: ['posts'] })
    await workerB.write('b', 'two', { ttlMs: 60_000, tags: ['posts', 'home'] })
    expect(getActiveUseCacheTags().sort()).toEqual(['home', 'posts'])

    const invalidated = await invalidateUseCacheTag('posts', async key => workerB.delete(key))

    expect(invalidated).toBe(2)
    expect(await workerA.read('a')).toBeNull()
    expect(await workerA.read('b')).toBeNull()
    expect(getActiveUseCacheTags()).toEqual([])
  })

  it('serves the latest write when a key moves between shared and local', async () => {
    const worker = new SharedMemoryCacheStorage()
    const date = new Date(0)

    await worker.write('k', 'plain', { ttlMs: 60_000 })
    await worker.write('k', date, { ttlMs: 60_000 })
    expect((await worker.read('k'))?.value).toBe(date)

    await worker.write('k', 'plain again', { ttlMs: 60_000 })
    expect(await worker.read('k')).toEqual({ value: 'plain again' })
  })

  it('does not serve a value computed before an invalidation that ran meanwhile', async () => {
    const workerA = new SharedMemoryCacheStorage()
    const workerB = new SharedMemoryCacheStorage()

    for (const value of ['computed before', new Date(0)]) {
      const { entry, writeToken } = await workerA.readForWrite('k')
      expect(entry).toBeNull()
      await workerB.delete('k')
      await workerA.write('k', value, { ttlMs: 60_000, writeToken })

      expect(await workerA.read('k')).toBeNull()
      expect(await workerB.read('k')).toBeNull()
    }
  })

  it('caches again after reading a value made stale by another worker', async () => {
    const workerA = new SharedMemoryCacheStorage()
    const workerB = new SharedMemoryCacheStorage()

    const { writeToken } = await workerA.readForWrite('k')
    await workerB.delete('k')
    await workerA.write('k', 'computed before the invalidation', { ttlMs: 60_000, writeToken })

    expect(await workerA.read('k')).toBeNull()
    await workerA.write('k', 'second', { ttlMs: 60_000 })
    expect(await workerA.read('k')).toEqual({ value: 'second' })
    expect(await workerB.read('k')).toEqual({ value: 'second' })
  })

  it('gives each concurrent computation for a key its own write token', async () => {
    const worker = new SharedMemoryCacheStorage()

    const before = await worker.readForWrite('k')
    await worker.delete('k')
    const after = await worker.readForWrite('k')

    await worker.write('k', 'computed after', { ttlMs: 60_000, writeToken: after.writeToken })
    await worker.write('k', 'computed before', { ttlMs: 60_000, writeToken: before.writeToken })

    expect(await worker.read('k')).toEqual({ value: 'computed after' })
  })
})

describe('revalidating a tag while a cached function runs', () => {
  beforeEach(installSharedOps)
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'Deno')
    vi.resetModules()
  })

  const cases = [
    { name: 'shared plain data', before: 'old', after: 'new' },
    { name: 'worker-local values', before: new Date(1), after: new Date(2) },
  ]

  for (const { name, before, after } of cases) {
    it(`does not keep a first fill that read before the revalidation (${name})`, async () => {
      const isolateA = await loadIsolate()
      const isolateB = await loadIsolate()
      const database = createDatabase(before)

      const fill = database.pausedCachedRead(isolateA, 'posts')
      const filling = callCached(isolateA, 'first-fill', fill.fn)
      await fill.hasRead

      database.update(after)
      await isolateB.revalidateTag('posts')

      fill.finish()
      await filling

      for (const isolate of [isolateA, isolateB])
        expect(
          await callCached(isolate, 'first-fill', database.cachedRead(isolate, 'posts')),
        ).toEqual(after)
    })

    it(`does not keep a refill that read before a second revalidation (${name})`, async () => {
      const isolateA = await loadIsolate()
      const isolateB = await loadIsolate()
      const database = createDatabase('original')

      await callCached(isolateA, 'refill', database.cachedRead(isolateA, 'posts'))
      database.update(before)
      await isolateB.revalidateTag('posts')

      const refill = database.pausedCachedRead(isolateA, 'posts')
      const refilling = callCached(isolateA, 'refill', refill.fn)
      await refill.hasRead

      database.update(after)
      await isolateB.revalidateTag('posts')

      refill.finish()
      await refilling

      for (const isolate of [isolateA, isolateB])
        expect(await callCached(isolate, 'refill', database.cachedRead(isolate, 'posts'))).toEqual(
          after,
        )
    })
  }

  it('does not join an in-flight fill that read before the revalidation', async () => {
    const isolateA = await loadIsolate()
    const isolateB = await loadIsolate()
    const database = createDatabase('old')

    const fill = database.pausedCachedRead(isolateA, 'posts')
    const filling = callCached(isolateA, 'joined', fill.fn)
    await fill.hasRead

    database.update('new')
    await isolateB.revalidateTag('posts')

    const later = callCached(isolateA, 'joined', database.cachedRead(isolateA, 'posts'))
    await settleTimers()
    fill.finish()
    await filling

    expect(await later).toBe('new')
  })

  it('keeps a fill when only an unrelated tag was revalidated', async () => {
    const isolateA = await loadIsolate()
    const isolateB = await loadIsolate()
    const database = createDatabase('old')

    const fill = database.pausedCachedRead(isolateA, 'posts')
    const filling = callCached(isolateA, 'unrelated', fill.fn)
    await fill.hasRead
    database.update('new')
    await isolateB.revalidateTag('users')
    fill.finish()
    await filling

    expect(await callCached(isolateB, 'unrelated', database.cachedRead(isolateB, 'posts'))).toBe(
      'old',
    )
  })
})
