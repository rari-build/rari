import type { CacheLifeProfile } from './cache-life'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getRariGlobal } from '@/runtime/shared/rari-global'
import { normalizeCacheLife } from './cache-life'

export interface CacheScopeContext {
  life?: CacheLifeProfile
  tags: string[]
  readonly shared: boolean
  readonly reactCache: Map<unknown, unknown>
}

const storage = new AsyncLocalStorage<CacheScopeContext>()

export async function runWithCacheContext<T>(kind: string, fn: () => T | Promise<T>): Promise<T> {
  const shared = kind !== 'private' || storage.getStore()?.shared === true
  return Promise.resolve(storage.run({ tags: [], shared, reactCache: new Map() }, fn))
}

export function assertRequestDataAllowed(api: string): void {
  if (storage.getStore()?.shared !== true) return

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
  ctx.life = normalizeCacheLife(profile)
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
