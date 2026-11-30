import {
  getActiveUseCacheTags,
  invalidateUseCacheTag,
} from '@rari/use-cache/runtime/invalidation/cache-tag-registry'
import {
  isPlainData,
  SharedMemoryCacheStorage,
} from '@rari/use-cache/runtime/storage/shared-memory'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

function installSharedOps(): void {
  const values = new Map<string, string>()
  const generations = new Map<string, number>()
  const tagKeys = new Map<string, Set<string>>()
  const keyTags = new Map<string, Set<string>>()

  const forgetTags = (key: string) => {
    for (const tag of keyTags.get(key) ?? []) {
      tagKeys.get(tag)?.delete(key)
      if (tagKeys.get(tag)?.size === 0) tagKeys.delete(tag)
    }
    keyTags.delete(key)
  }

  const ops = {
    op_use_cache_shared_get: (key: string) => values.get(key) ?? null,
    op_use_cache_shared_set: (key: string, json: string, ttlMs: number) => {
      if (Number.isFinite(ttlMs) && ttlMs <= 0) values.delete(key)
      else values.set(key, json)
    },
    op_use_cache_shared_delete: (key: string) => {
      values.delete(key)
      forgetTags(key)
      generations.set(key, (generations.get(key) ?? 0) + 1)
    },
    op_use_cache_generation: (key: string) => `0:${generations.get(key) ?? 0}`,
    op_use_cache_tags_register: (key: string, tags: readonly string[]) => {
      forgetTags(key)
      if (tags.length === 0) return
      keyTags.set(key, new Set(tags))
      for (const tag of tags) {
        const keys = tagKeys.get(tag) ?? new Set<string>()
        keys.add(key)
        tagKeys.set(tag, keys)
      }
    },
    op_use_cache_tag_keys: (tag: string) => [...(tagKeys.get(tag) ?? [])],
    op_use_cache_active_tags: () => [...tagKeys.keys()],
  }

  Reflect.set(globalThis, 'Deno', { core: { ops } })
}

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

  it('invalidates a private partition this worker never opened', async () => {
    const aliceOnWorkerA = new SharedMemoryCacheStorage('private:alice:')
    const memoryOnWorkerB = new SharedMemoryCacheStorage()

    await aliceOnWorkerA.write('k', 'stale', { ttlMs: 60_000, tags: ['posts'] })
    await invalidateUseCacheTag('posts', async key => memoryOnWorkerB.delete(key))

    expect(await aliceOnWorkerA.read('k')).toBeNull()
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
    expect(await worker.read('k')).toBeNull()

    await worker.write('k', 'computed after', { ttlMs: 60_000, writeToken: after.writeToken })
    expect(await worker.read('k')).toEqual({ value: 'computed after' })
  })

  it('keeps private partitions apart', async () => {
    const alice = new SharedMemoryCacheStorage('private:alice:')
    const bob = new SharedMemoryCacheStorage('private:bob:')

    await alice.write('k', 'alice data', { ttlMs: 60_000 })

    expect(await alice.read('k')).toEqual({ value: 'alice data' })
    expect(await bob.read('k')).toBeNull()
  })
})
