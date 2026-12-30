import type { CacheStorage } from '@/runtime/storage/types'
import { getSharedUseCacheOp, hasSharedUseCacheOps } from '@/runtime/shared/deno-ops'

const tagToKeys = new Map<string, Set<string>>()
const keyToTags = new Map<string, Set<string>>()

const MAX_REVALIDATED_TAGS = 50_000
const tagRevalidatedAt = new Map<string, number>()
let revalidations = 0
let forgottenTagsRevalidatedAt = 0

function recordTagRevalidation(tag: string): void {
  if (tagRevalidatedAt.size >= MAX_REVALIDATED_TAGS) {
    tagRevalidatedAt.clear()
    forgottenTagsRevalidatedAt = revalidations
  }
  revalidations += 1
  tagRevalidatedAt.set(tag, revalidations)
}

function addKeyTags(key: string, tags: readonly string[]): void {
  if (tags.length === 0) return

  const normalized = [...new Set(tags)]
  keyToTags.set(key, new Set(normalized))

  for (const tag of normalized) {
    let keys = tagToKeys.get(tag)
    if (!keys) {
      keys = new Set()
      tagToKeys.set(tag, keys)
    }
    keys.add(key)
  }
}

function removeKeyTags(key: string): void {
  const tags = keyToTags.get(key)
  if (!tags) return

  for (const tag of tags) {
    const keys = tagToKeys.get(tag)
    keys?.delete(key)
    if (keys?.size === 0) tagToKeys.delete(tag)
  }

  keyToTags.delete(key)
}

function forgetSharedKey(key: string): void {
  getSharedUseCacheOp('delete')?.(key)
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

export function countTagRevalidations(): number {
  if (!hasSharedUseCacheOps()) return revalidations
  return Number(getSharedUseCacheOp('revalidations')?.())
}

export function areTagsUnchangedSince(tags: readonly string[], since: number): boolean {
  if (tags.length === 0) return true
  if (hasSharedUseCacheOps()) return getSharedUseCacheOp('tagsUnchanged')?.(tags, since) === true
  return tags.every(tag => (tagRevalidatedAt.get(tag) ?? forgottenTagsRevalidatedAt) <= since)
}

export function registerUseCacheEntryTags(
  key: string,
  tags: readonly string[],
  startedAt = Date.now(),
): void {
  if (hasSharedUseCacheOps()) {
    getSharedUseCacheOp('registerTags')?.(key, [...new Set(tags)], startedAt)
    return
  }
  removeKeyTags(key)
  addKeyTags(key, tags)
}

export async function invalidateUseCacheTag(
  tag: string,
  deleteKey: (key: string) => Promise<void>,
): Promise<number> {
  if (hasSharedUseCacheOps()) {
    getSharedUseCacheOp('revalidateTag')?.(tag)
    let invalidated = 0
    for (const key of stringArray(getSharedUseCacheOp('tagKeys')?.(tag))) {
      try {
        await deleteKey(key)
        forgetSharedKey(key)
        invalidated += 1
      } catch (error) {
        console.error(`[rari] failed to invalidate use cache key "${key}" for tag "${tag}":`, error)
      }
    }
    return invalidated
  }

  recordTagRevalidation(tag)
  const keys = tagToKeys.get(tag)
  if (!keys || keys.size === 0) return 0

  const snapshot = [...keys]
  let invalidated = 0
  for (const key of snapshot) {
    try {
      await deleteKey(key)
      removeKeyTags(key)
      invalidated += 1
    } catch (error) {
      console.error(`[rari] failed to invalidate use cache key "${key}" for tag "${tag}":`, error)
    }
  }

  if ((tagToKeys.get(tag)?.size ?? 0) === 0) tagToKeys.delete(tag)

  return invalidated
}

export async function invalidateUseCacheKey(
  key: string,
  deleteKey: (key: string) => Promise<void>,
): Promise<void> {
  await deleteKey(key)
  if (hasSharedUseCacheOps()) forgetSharedKey(key)
  else removeKeyTags(key)
}

export function getActiveUseCacheTags(): string[] {
  if (hasSharedUseCacheOps()) return stringArray(getSharedUseCacheOp('activeTags')?.())
  return [...tagToKeys.keys()]
}

export function resetUseCacheTagRegistryForTests(): void {
  tagToKeys.clear()
  keyToTags.clear()
}

export function getUseCacheTagRegistryStorage(): {
  tagToKeys: Map<string, Set<string>>
  keyToTags: Map<string, Set<string>>
} {
  return { tagToKeys, keyToTags }
}

export type UseCacheDeleteKey = (key: string) => Promise<void>

export function createRegistryBackedDelete(storages: readonly CacheStorage[]): UseCacheDeleteKey {
  return async (key: string) => {
    await Promise.all(
      storages.map(async storage => {
        if ('delete' in storage && typeof storage.delete === 'function') await storage.delete(key)
      }),
    )
  }
}
