import type { CacheLifeProfile } from './context/cache-life'
import type { TestStorageBackend } from './storage/test'
import type { CacheStorage, CacheStorageEntry } from './storage/types'
import { createHash } from 'node:crypto'
import { cacheLife, cacheTag, revalidatePath, revalidateTag, updateTag } from './api/cache-api'
import { connection } from './api/connection'
import {
  markUseCacheDynamicContext,
  resetUseCacheDynamicContextForTests,
} from './cache-dynamic-context'
import {
  assertNestingAllowed,
  currentCacheContext,
  getCacheContext,
  markReadsRequestData,
  passLifeToCaller,
  passTagsToCaller,
  runWithCacheContext,
} from './context/cache-context'
import {
  cacheLifeToFreshUntil,
  cacheLifeToStartedAt,
  cacheLifeToTtlMs,
  effectiveCacheLife,
  remainingCacheLife,
} from './context/cache-life'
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
  readonly life: CacheLifeProfile
  /** When the lifetime started. */
  readonly startedAt: number
  /** An old value that is being refreshed, so nothing made from it may be kept. */
  readonly isOld?: boolean
}

interface PendingCall {
  readonly promise: Promise<CachedResult>
  readonly version: Promise<string | undefined>
}

const STORED_FORMAT = 2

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

async function uncacheableNames(values: Readonly<Record<string, unknown>>): Promise<string[]> {
  const checked = await Promise.all(
    Object.entries(values).map(async ([name, value]) => {
      const { complete } = await encodeCacheKeyParts([value])
      return complete ? [] : [`\`${name}\``]
    }),
  )
  return checked.flat()
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

async function describeUncacheableArgument(value: unknown, index: number): Promise<string[]> {
  const { complete } = await encodeCacheKeyParts([value])
  if (complete) return []

  const argument = `argument ${index + 1}`
  if (!isPlainObject(value) || '$$typeof' in value) return [argument]

  const properties = await uncacheableNames(value)
  const isPartlyCacheable = properties.length > 0 && properties.length < Object.keys(value).length
  return isPartlyCacheable ? [`${properties.join(', ')} in ${argument}`] : [argument]
}

async function warnNotCached(
  id: string,
  name: string,
  passed: readonly unknown[],
  locals: LocalValues | undefined,
): Promise<void> {
  if (warnedFunctions.has(id)) return
  warnedFunctions.add(id)

  const [captured, received] = await Promise.all([
    uncacheableNames(locals?.values ?? {}),
    Promise.all(passed.map(describeUncacheableArgument)),
  ])
  const reasons = [
    ...(captured.length > 0 ? [`${captured.join(', ')} from the function around it`] : []),
    ...received.flat(),
  ]
  console.warn(
    `[rari] \`${name}\` has 'use cache' but isn't being cached, because it uses ${reasons.join(' and ')}, which can't be part of a cache key. Use plain values, or move 'use cache' to a function that doesn't need it.`,
  )
}

async function cacheKey(
  buildId: string,
  kind: string,
  id: string,
  name: string,
  args: readonly unknown[],
  locals: LocalValues | undefined,
): Promise<string | undefined> {
  const { captured, passed } = splitCapturedValues(id, args)
  const [scope, input] = await Promise.all([
    encodeCacheKeyParts([STORED_FORMAT, buildId, kind, captured]),
    encodeCacheKeyParts(locals ? [locals.values, ...passed] : passed),
  ])
  if (!input.complete) {
    warnNotCached(id, name, passed, locals).catch(() => {})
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

async function run<Args extends unknown[]>(
  fn: CacheableFunction<Args>,
  args: Args,
): Promise<CachedResult> {
  const value = await fn(...args)
  const { life, innerLife, tags, startedAt } = getCacheContext()
  return { value, tags, startedAt, life: effectiveCacheLife(life, innerLife) }
}

async function computeAndStore<Args extends unknown[]>(
  kind: string,
  storage: CacheStorage,
  key: string,
  writeToken: string,
  fn: CacheableFunction<Args>,
  args: Args,
): Promise<CachedResult> {
  const result = await run(fn, args)
  const { value, tags, life, startedAt } = result
  const lastsForRequest = kind === 'private'
  const computingMs = Date.now() - startedAt
  const ttlMs = lastsForRequest ? Infinity : cacheLifeToTtlMs(life) - computingMs
  const freshUntil = lastsForRequest ? Infinity : cacheLifeToFreshUntil(life, startedAt)

  if (ttlMs > 0)
    await storage.write(key, value, {
      ttlMs,
      tags,
      life: { profile: life, freshUntil },
      writeToken,
      startedAt,
    })
  return result
}

const refreshing = new Set<string>()

function refreshInBackground(key: string, refresh: () => Promise<unknown>): void {
  if (refreshing.has(key)) return
  refreshing.add(key)
  refresh()
    .catch((error: unknown) => {
      console.error("[rari] Refreshing a 'use cache' value failed, so the old one is kept:", error)
    })
    .finally(() => {
      refreshing.delete(key)
    })
}

function isDueForRefresh({ life }: CacheStorageEntry): boolean {
  return life !== undefined && Date.now() >= life.freshUntil
}

async function readOrCompute<Args extends unknown[]>(
  kind: string,
  storage: CacheStorage,
  key: string,
  reading: ReturnType<CacheStorage['readForWrite']>,
  isNested: boolean,
  fn: CacheableFunction<Args>,
  args: Args,
): Promise<CachedResult> {
  const { entry, writeToken } = await reading
  const compute = async () =>
    runWithCacheContext(kind, async () => computeAndStore(kind, storage, key, writeToken, fn, args))
  if (entry === null) return compute()

  const isOld = isDueForRefresh(entry)
  if (isOld) {
    if (isNested) return compute()
    refreshInBackground(key, compute)
  }
  const { value, tags = [], life } = entry
  return {
    isOld,
    value,
    tags,
    life: life?.profile ?? effectiveCacheLife(undefined, undefined),
    startedAt: life ? cacheLifeToStartedAt(life.profile, life.freshUntil) : Date.now(),
  }
}

async function joinOrStart<Args extends unknown[]>(
  kind: string,
  storage: CacheStorage,
  key: string,
  isNested: boolean,
  fn: CacheableFunction<Args>,
  args: Args,
): Promise<CachedResult> {
  const pending = pendingCalls(storage)
  let inflight = pending.get(key)
  while (inflight) {
    if (await startedAtVersion(inflight, storage)) {
      const result = await inflight.promise
      if (!isNested || result.isOld !== true) return result
    }
    const latest = pending.get(key)
    if (latest === inflight) break
    inflight = latest
  }

  const reading = storage.readForWrite(key)
  const call: PendingCall = {
    promise: readOrCompute(kind, storage, key, reading, isNested, fn, args).finally(() => {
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

/** Such a function reads the variables around it as they are now, so it can't wait for a key. */
function usesLocalFunction(locals: LocalValues | undefined): boolean {
  return Object.values(locals?.values ?? {}).some(
    value => typeof value === 'function' && !('$$typeof' in value),
  )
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
  const name = locals?.name ?? fn.name
  assertNestingAllowed(caller, kind, name)
  if (kind === 'private') markUseCacheDynamicContext()

  const runUncached = async () => runWithCacheContext(kind, async () => run(fn, args))
  const runCached = async () => {
    const key = await cacheKey(buildId, kind, id, name, args, locals)
    if (key === undefined) return runUncached()
    return joinOrStart(kind, getStorage(kind), key, caller !== undefined, fn, args)
  }
  const isUncacheable = usesLocalFunction(locals)
  if (isUncacheable) {
    const { passed } = splitCapturedValues(id, args)
    warnNotCached(id, name, passed, locals).catch(() => {})
  }

  const promise = (isUncacheable ? runUncached() : runCached()).then(result => {
    const { value, tags, life, startedAt, isOld } = result
    passTagsToCaller(caller, tags)
    passLifeToCaller(caller, life, startedAt)
    if (!caller && cacheLifeToTtlMs(remainingCacheLife(life, startedAt, Date.now())) === 0)
      markUseCacheDynamicContext()
    if (isOld === true) {
      markUseCacheDynamicContext()
      markReadsRequestData()
    }
    return value
  })

  // oxlint-disable-next-line typescript/only-throw-error intentional Promise throw for use-cache suspend
  throw promise
}
