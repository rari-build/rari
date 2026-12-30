import type { CacheStorage } from './types'
import { hasRemoteOps, RemoteOpsCacheStorage } from './remote-ops'

export const CUSTOM_CACHE_OPS = {
  read: 'op_custom_cache_read',
  write: 'op_custom_cache_write',
  delete: 'op_custom_cache_delete',
  version: 'op_custom_cache_version',
  revalidateTag: 'op_custom_cache_revalidate_tag',
} as const

export function createCustomCacheStorage(): CacheStorage {
  return new RemoteOpsCacheStorage(CUSTOM_CACHE_OPS)
}

export function hasCustomOps(): boolean {
  return hasRemoteOps(CUSTOM_CACHE_OPS)
}
