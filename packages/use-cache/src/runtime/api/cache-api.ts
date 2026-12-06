import type { CacheLifeProfile, CacheLifeProfileName } from '@/runtime/context/cache-life'
import { addCacheTags, setCacheLife } from '@/runtime/context/cache-context'
import { invalidateUseCacheByTag } from '@/runtime/invalidation/cache-invalidation'
import { getDenoCoreOp } from '@/runtime/shared/deno-ops'
import { getRariGlobal } from '@/runtime/shared/rari-global'

export type { CacheLifeProfile, CacheLifeProfileName } from '@/runtime/context/cache-life'

export function cacheLife(profile: CacheLifeProfileName | CacheLifeProfile): void {
  setCacheLife(profile)
}

export function cacheTag(...tags: readonly string[]): void {
  addCacheTags(...tags)
}

function recordRevalidation(kind: 'tag' | 'path', value: string): void {
  getDenoCoreOp('op_rari_record_revalidation')?.(
    getRariGlobal().currentRequestId?.() ?? '',
    kind,
    value,
  )
}

export async function revalidateTag(tag: string): Promise<void> {
  recordRevalidation('tag', tag)
  await invalidateUseCacheByTag(tag)
}

export async function revalidatePath(path: string): Promise<void> {
  recordRevalidation('path', path)
  await invalidateUseCacheByTag(path)
}

export async function updateTag(tag: string): Promise<void> {
  await revalidateTag(tag)
}
