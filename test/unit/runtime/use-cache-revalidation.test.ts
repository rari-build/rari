import type { FakeProcess, Isolate } from './use-cache-harness'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  callCached,
  createDatabase,
  createRemoteStore,
  createSharedOps,
  loadIsolate,
  settleTimers,
  startProcess,
} from './use-cache-harness'

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'Deno')
  vi.resetModules()
})

describe('use cache: remote across processes', () => {
  let remote: ReturnType<typeof createRemoteStore>
  let processA: FakeProcess
  let processB: FakeProcess

  beforeEach(async () => {
    remote = createRemoteStore()
    processA = await startProcess(remote.connect())
    processB = await startProcess(remote.connect())
  })

  const read = async (process: FakeProcess, id: string, fn: () => unknown) =>
    process.run(async () => callCached(process.isolate, id, fn, 'remote'))

  it('shares entries between processes', async () => {
    const database = createDatabase('old')
    await read(processA, 'shared', database.cachedRead(processA.isolate, 'posts'))
    database.update('new')
    expect(await read(processB, 'shared', database.cachedRead(processB.isolate, 'posts'))).toBe(
      'old',
    )
  })

  it('revalidates an entry that only another process wrote', async () => {
    const database = createDatabase('old')
    await read(processA, 'elsewhere', database.cachedRead(processA.isolate, 'posts'))

    database.update('new')
    await processB.run(async () => processB.isolate.revalidateTag('posts'))

    for (const process of [processA, processB])
      expect(await read(process, 'elsewhere', database.cachedRead(process.isolate, 'posts'))).toBe(
        'new',
      )
  })

  it('does not keep a fill that read before the revalidation', async () => {
    const database = createDatabase('old')
    const fill = database.pausedCachedRead(processA.isolate, 'posts')
    const filling = read(processA, 'fill', fill.fn)
    await fill.hasRead

    database.update('new')
    await processB.run(async () => processB.isolate.revalidateTag('posts'))
    fill.finish()
    await filling

    for (const process of [processA, processB])
      expect(await read(process, 'fill', database.cachedRead(process.isolate, 'posts'))).toBe('new')
  })

  it('does not join a fill that read before another process revalidated', async () => {
    const database = createDatabase('old')
    const fill = database.pausedCachedRead(processA.isolate, 'posts')
    const filling = read(processA, 'join', fill.fn)
    await fill.hasRead

    database.update('new')
    await processB.run(async () => processB.isolate.revalidateTag('posts'))
    const later = read(processA, 'join', database.cachedRead(processA.isolate, 'posts'))
    await settleTimers()
    fill.finish()
    await filling

    expect(await later).toBe('new')
  })

  it('does not lose a revalidation made while the store is unreachable', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const database = createDatabase('old')
    const readIn = async (process: FakeProcess) =>
      read(process, 'outage', database.cachedRead(process.isolate, 'posts'))
    await readIn(processA)

    remote.setReachable(false)
    database.update('new')
    await processA.run(async () => processA.isolate.revalidateTag('posts'))
    expect(await readIn(processA)).toBe('new')

    remote.setReachable(true)
    expect(await readIn(processA)).toBe('new')
    expect(await readIn(processB)).toBe('new')
    errors.mockRestore()
  })
})

describe('the in-memory fallback without rari ops', () => {
  it('does not keep a fill that read before the revalidation', async () => {
    const isolate = await loadIsolate()
    const database = createDatabase('old')
    const fill = database.pausedCachedRead(isolate, 'posts')
    const filling = callCached(isolate, 'fallback', fill.fn)
    await fill.hasRead

    database.update('new')
    await isolate.revalidateTag('posts')
    const later = callCached(isolate, 'fallback', database.cachedRead(isolate, 'posts'))
    await settleTimers()
    fill.finish()
    await filling

    expect(await later).toBe('new')
    expect(await callCached(isolate, 'fallback', database.cachedRead(isolate, 'posts'))).toBe('new')
  })
})

describe('tags of a cached call', () => {
  let pageCacheTags: Set<string>

  const nested = (isolate: Isolate, inner: () => unknown) => async () =>
    callCached(isolate, 'inner', inner)

  beforeEach(() => {
    pageCacheTags = new Set()
    Reflect.set(globalThis, '~rari', { pageCacheTags })
    Reflect.set(globalThis, 'Deno', { core: { ops: createSharedOps() } })
  })

  afterEach(() => {
    Reflect.deleteProperty(globalThis, '~rari')
  })

  it('reach the page on a cache hit', async () => {
    const isolate = await loadIsolate()
    const cachedRead = createDatabase('old').cachedRead(isolate, 'posts')
    await callCached(isolate, 'hit', cachedRead)
    pageCacheTags.clear()

    await callCached(isolate, 'hit', cachedRead)

    expect([...pageCacheTags]).toEqual(['posts'])
  })

  it('reach the cached function that called it, on a miss and on a hit', async () => {
    const isolate = await loadIsolate()
    const database = createDatabase('old')
    const inner = database.cachedRead(isolate, 'posts')

    for (const id of ['outer-miss', 'outer-hit'])
      expect(await callCached(isolate, id, nested(isolate, inner))).toBe('old')
    database.update('new')
    await isolate.revalidateTag('posts')

    for (const id of ['outer-miss', 'outer-hit'])
      expect(await callCached(isolate, id, nested(isolate, inner))).toBe('new')
  })
})
