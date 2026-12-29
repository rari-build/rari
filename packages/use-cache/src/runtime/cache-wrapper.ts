import type { TestStorageBackend } from './storage/test'
import type { CacheStorage } from './storage/types'
import { createHash } from 'node:crypto'
import { cacheLife, cacheTag, revalidatePath, revalidateTag, updateTag } from './api/cache-api'
import { connection } from './api/connection'
import {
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
import { getStorage } from './storage/registry'
import { setTestStorageBackend } from './storage/test'

registerUseCacheRuntimeGlobals()

export { getUseCacheBuildId, resetUseCacheBuildIdForTests, setUseCacheBuildId }
export { cacheLife, cacheTag, revalidatePath, revalidateTag, updateTag }
export { markUseCacheDynamicContext, resetUseCacheDynamicContextForTests }
export type { CacheLifeProfile, CacheLifeProfileName } from './context/cache-life'
export { setTestStorageBackend }
export type { TestStorageBackend }
export { connection }

type CacheableFunction<Args extends unknown[]> = (...args: Args) => unknown

interface LocalValues {
  readonly name: string
  readonly values: Readonly<Record<string, unknown>>
}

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

function splitCapturedValues(
  id: string,
  args: readonly unknown[],
): { captured: readonly unknown[]; passed: readonly unknown[] } {
  const [bound, ...passed] = args
  if (Array.isArray(bound) && bound[0] === id) return { captured: bound, passed }
  return { captured: [id], passed: args }
}

const warnedFunctions = new Set<string>()

async function warnAboutUncacheableLocals(
  id: string,
  { name, values }: LocalValues,
): Promise<void> {
  if (warnedFunctions.has(id)) return

  const checked = await Promise.all(
    Object.entries(values).map(async ([variable, value]) => {
      const { complete } = await encodeCacheKeyParts([value])
      return complete ? [] : [`\`${variable}\``]
    }),
  )
  const variables = checked.flat()
  if (variables.length === 0 || warnedFunctions.has(id)) return

  warnedFunctions.add(id)
  console.warn(
    `[rari] \`${name}\` has 'use cache' but isn't being cached, because it uses ${variables.join(', ')} from the function around it and that can't be part of a cache key. Use plain values, or create it inside \`${name}\` or at the top of the file.`,
  )
}

async function cacheKey(
  buildId: string,
  kind: string,
  id: string,
  args: readonly unknown[],
  locals: LocalValues | undefined,
): Promise<string | undefined> {
  const { captured, passed } = splitCapturedValues(id, args)
  const [scope, input] = await Promise.all([
    encodeCacheKeyParts([buildId, kind, captured]),
    encodeCacheKeyParts(locals ? [locals.values, ...passed] : passed),
  ])
  if (!input.complete) {
    if (locals) await warnAboutUncacheableLocals(id, locals)
    return undefined
  }

  return createHash('sha256')
    .update(JSON.stringify([scope.text, input.text]), 'utf8')
    .digest('hex')
}

async function startedAtVersion(call: PendingCall, storage: CacheStorage): Promise<boolean> {
  const [current, started] = await Promise.all([storage.version(), call.version])
  return current !== undefined && current === started
}

async function compute<Args extends unknown[]>(
  kind: string,
  fn: CacheableFunction<Args>,
  args: Args,
): Promise<CachedResult> {
  return runWithCacheContext(kind, async () => {
    const value = await fn(...args)
    return { value, tags: getCacheContext().tags }
  })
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
  _argCount: number,
  fn: CacheableFunction<Args>,
  args: Args,
  locals?: LocalValues,
): unknown {
  const buildId = getUseCacheBuildId()
  const caller = currentCacheContext()
  if (kind === 'private') markUseCacheDynamicContext()

  const promise = cacheKey(buildId, kind, id, args, locals).then(async key => {
    const { value, tags } =
      key === undefined
        ? await compute(kind, fn, args)
        : await joinOrStart(kind, getStorage(kind), key, fn, args)
    passTagsToCaller(caller, tags)
    return value
  })

  // oxlint-disable-next-line typescript/only-throw-error intentional Promise throw for use-cache suspend
  throw promise
}
