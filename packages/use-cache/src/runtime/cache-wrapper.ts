import type { TestStorageBackend } from './storage/test'
import type { CacheStorage } from './storage/types'
import { createHash } from 'node:crypto'
import { cacheLife, cacheTag, revalidatePath, revalidateTag, updateTag } from './api/cache-api'
import { connection } from './api/connection'
import {
  isUseCacheDynamicContext,
  markUseCacheDynamicContext,
  resetUseCacheDynamicContextForTests,
} from './cache-dynamic-context'
import {
  currentCacheContext,
  getCacheContext,
  passTagsToCaller,
  runWithCacheContext,
} from './context/cache-context'
import { cacheLifeToTtlMs } from './context/cache-life'
import {
  getUseCacheBuildId,
  resetUseCacheBuildIdForTests,
  setUseCacheBuildId,
} from './encoding/build-id'
import { encodeCacheKeyParts } from './encoding/rsc-encoding'
import { registerUseCacheRuntimeGlobals } from './globals/use-cache-runtime-globals'
import { nullCacheStorage } from './storage/null'
import { getStorage } from './storage/registry'
import { setTestStorageBackend } from './storage/test'
import { buildCacheKeyArgs } from './utils/cache-key-args'
import { deterministicStringify } from './utils/deterministic-stringify'

registerUseCacheRuntimeGlobals()

export { getUseCacheBuildId, resetUseCacheBuildIdForTests, setUseCacheBuildId }
export { cacheLife, cacheTag, revalidatePath, revalidateTag, updateTag }
export { markUseCacheDynamicContext, resetUseCacheDynamicContextForTests }
export type { CacheLifeProfile, CacheLifeProfileName } from './context/cache-life'
export { setTestStorageBackend }
export type { TestStorageBackend }
export { connection }

type CacheableFunction<Args extends unknown[]> = (...args: Args) => unknown

interface CachedResult {
  readonly value: unknown
  readonly tags: readonly string[]
}

interface PendingCall {
  readonly promise: Promise<CachedResult>
  readonly version: Promise<string | undefined>
}

const pendingByStorage = new WeakMap<CacheStorage, Map<string, PendingCall>>()

function pendingCalls(storage: CacheStorage): Map<string, PendingCall> {
  let calls = pendingByStorage.get(storage)
  if (!calls) {
    calls = new Map()
    pendingByStorage.set(storage, calls)
  }
  return calls
}

const keyComputeInflight = new Map<string, Promise<string>>()

async function cacheKey(
  buildId: string,
  kind: string,
  id: string,
  args: readonly unknown[],
): Promise<string> {
  const serialized = await encodeCacheKeyParts([buildId, kind, id, args])
  return createHash('sha256').update(serialized, 'utf8').digest('hex')
}

// oxlint-disable-next-line typescript/promise-function-async must return the same Promise instance stored in keyComputeInflight
function getCacheKeyPromise(
  buildId: string,
  kind: string,
  id: string,
  args: readonly unknown[],
): Promise<string> {
  const coalesceKey = `${buildId}\0${kind}\0${id}\0${deterministicStringify(args)}`
  const existing = keyComputeInflight.get(coalesceKey)
  if (existing) return existing

  const promise = cacheKey(buildId, kind, id, args).finally(() => {
    keyComputeInflight.delete(coalesceKey)
  })
  keyComputeInflight.set(coalesceKey, promise)
  return promise
}

async function startedAtVersion(call: PendingCall, storage: CacheStorage): Promise<boolean> {
  const [current, started] = await Promise.all([storage.version(), call.version])
  return current !== undefined && current === started
}

async function readOrCompute<Args extends unknown[]>(
  kind: string,
  storage: CacheStorage,
  key: string,
  reading: ReturnType<CacheStorage['readForWrite']>,
  fn: CacheableFunction<Args>,
  args: Args,
): Promise<CachedResult> {
  return runWithCacheContext(kind, async () => {
    const { entry, writeToken } = await reading
    if (entry !== null) return { value: entry.value, tags: entry.tags ?? [] }

    const value = await fn(...args)
    const { life, tags } = getCacheContext()
    await storage.write(key, value, { ttlMs: cacheLifeToTtlMs(life), tags, writeToken })
    return { value, tags }
  })
}

async function joinOrStart<Args extends unknown[]>(
  kind: string,
  storage: CacheStorage,
  key: string,
  fn: CacheableFunction<Args>,
  args: Args,
): Promise<CachedResult> {
  const pending = pendingCalls(storage)
  let inflight = pending.get(key)
  while (inflight) {
    if (await startedAtVersion(inflight, storage)) return inflight.promise
    const latest = pending.get(key)
    if (latest === inflight) break
    inflight = latest
  }

  const reading = storage.readForWrite(key)
  const call: PendingCall = {
    promise: readOrCompute(kind, storage, key, reading, fn, args).finally(() => {
      if (pending.get(key) === call) pending.delete(key)
    }),
    version: reading.then(
      ({ version }) => version,
      () => undefined,
    ),
  }
  pending.set(key, call)
  return call.promise
}

export function $$cache__<Args extends unknown[]>(
  kind: string,
  id: string,
  argCount: number,
  fn: CacheableFunction<Args>,
  args: Args,
): unknown {
  const buildId = getUseCacheBuildId()
  const keyArgs = buildCacheKeyArgs(args, argCount)
  const caller = currentCacheContext()
  if (kind === 'private') markUseCacheDynamicContext()

  const promise = getCacheKeyPromise(buildId, kind, id, keyArgs).then(async key => {
    const uncached = kind !== 'private' && isUseCacheDynamicContext()
    const storage = uncached ? nullCacheStorage : getStorage(kind)
    const { value, tags } = uncached
      ? await readOrCompute(kind, storage, key, storage.readForWrite(key), fn, args)
      : await joinOrStart(kind, storage, key, fn, args)
    passTagsToCaller(caller, tags)
    return value
  })

  // oxlint-disable-next-line typescript/only-throw-error intentional Promise throw for use-cache suspend
  throw promise
}
