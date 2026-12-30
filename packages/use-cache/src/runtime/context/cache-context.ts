import type { CacheLifeProfile } from './cache-life'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getRariGlobal } from '@/runtime/shared/rari-global'
import { normalizeCacheLife, remainingCacheLife, shortestCacheLife } from './cache-life'

export interface CacheScopeContext {
  readonly kind: string
  readonly startedAt: number
  life?: CacheLifeProfile
  innerLife?: CacheLifeProfile
  tags: string[]
  readonly shared: boolean
  readonly reactCache: Map<unknown, unknown>
}

const storage = new AsyncLocalStorage<CacheScopeContext>()

export async function runWithCacheContext<T>(kind: string, fn: () => T | Promise<T>): Promise<T> {
  const shared = kind !== 'private'
  const startedAt = Date.now()
  return Promise.resolve(
    storage.run({ kind, startedAt, tags: [], shared, reactCache: new Map() }, fn),
  )
}

function directiveText(kind: string): string {
  return kind === 'default' ? "'use cache'" : `'use cache: ${kind}'`
}

export function assertNestingAllowed(
  caller: Readonly<Pick<CacheScopeContext, 'kind' | 'shared'>> | undefined,
  kind: string,
  name: string,
): void {
  if (!caller) return

  const why =
    kind === 'private' && caller.shared
      ? 'every visitor would share its result'
      : kind === 'remote' && !caller.shared
        ? "a visitor's data could end up in a cache that everyone shares"
        : undefined
  if (why === undefined) return

  throw new Error(
    `[rari] ${directiveText(kind)} can't be used inside ${directiveText(caller.kind)}, because ${why}. Call \`${name}\` outside it and pass the result in.`,
  )
}

/** The page depends on this request beyond its cached functions, so a browser can't reuse it. */
export function markReadsRequestData(): void {
  getRariGlobal().readsRequestData = true
}

export function assertRequestDataAllowed(api: string): void {
  const scope = storage.getStore()
  if (scope?.shared !== true) {
    if (!scope) markReadsRequestData()
    return
  }

  throw new Error(
    `[rari] ${api}() can't be used inside 'use cache' or 'use cache: remote', because every visitor shares the result. Call it outside and pass the values you need as arguments, or use 'use cache: private'.`,
  )
}

export function sharedReactCache(): Map<unknown, unknown> | undefined {
  const scope = storage.getStore()
  return scope?.shared === true ? scope.reactCache : undefined
}

export function getCacheContext(): CacheScopeContext {
  const ctx = storage.getStore()
  if (!ctx) throw new Error('[rari] cache context is only available inside a cached function call.')

  return ctx
}

export function currentCacheContext(): CacheScopeContext | undefined {
  return storage.getStore()
}

export function passTagsToCaller(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types the caller's tags are extended in place
  caller: CacheScopeContext | undefined,
  tags: readonly string[],
): void {
  if (caller) caller.tags = [...new Set([...caller.tags, ...tags])]
  registerPageCacheTags(...tags)
}

export function setCacheLife(profile: Parameters<typeof normalizeCacheLife>[0]): void {
  const ctx = storage.getStore()
  if (!ctx) {
    console.warn('[rari] cacheLife() has no effect outside a cached function call.')
    return
  }
  ctx.life = shortestCacheLife(ctx.life, normalizeCacheLife(profile))
}

export function passLifeToCaller(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types the caller's lifetime is shortened in place
  caller: CacheScopeContext | undefined,
  life: CacheLifeProfile,
  startedAt: number,
): void {
  if (caller) {
    const left = remainingCacheLife(life, startedAt, caller.startedAt)
    caller.innerLife = shortestCacheLife(caller.innerLife, left)
    return
  }
  const rari = getRariGlobal()
  const now = Date.now()
  const left = remainingCacheLife(life, startedAt, now)
  rari.pageCacheLife = shortestCacheLife(rari.pageCacheLife, left)
  const { revalidate = 0, expire = revalidate } = left
  const expiresAt = now + Math.min(revalidate, expire) * 1000
  rari.pageExpiresAt = Math.min(rari.pageExpiresAt ?? Infinity, expiresAt)
}

export function registerPageCacheTags(...tags: readonly string[]): void {
  if (tags.length === 0) return

  const pageCacheTags = (getRariGlobal().pageCacheTags ??= new Set())
  for (const tag of tags) pageCacheTags.add(tag)
}

export function addCacheTags(...tags: readonly string[]): void {
  const ctx = storage.getStore()
  if (!ctx) {
    console.warn('[rari] cacheTag() has no effect outside a cached function call.')
    return
  }
  const next = new Set(ctx.tags)

  for (const tag of tags) {
    if (next.size >= 128) {
      console.warn(
        '[rari] cacheTag: maximum of 128 tags per cache scope reached; skipping remaining tags.',
      )
      break
    }
    if (tag.length > 256) {
      console.warn(
        `[rari] cacheTag: tag longer than 256 characters skipped: "${tag.slice(0, 32)}..."`,
      )
      continue
    }
    next.add(tag)
  }

  ctx.tags = [...next]
  registerPageCacheTags(...ctx.tags)
}
