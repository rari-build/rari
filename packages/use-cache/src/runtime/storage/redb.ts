import type { CacheStorage } from './types'
import { hasRemoteOps, RemoteOpsCacheStorage } from './remote-ops'

export const REDB_CACHE_OPS = {
  read: 'op_redb_cache_read',
  write: 'op_redb_cache_write',
  delete: 'op_redb_cache_delete',
  version: 'op_redb_cache_version',
  revalidateTag: 'op_redb_cache_revalidate_tag',
} as const

export function createRedbCacheStorage(): CacheStorage {
  return new RemoteOpsCacheStorage(REDB_CACHE_OPS)
}

export function hasRedbOps(): boolean {
  return hasRemoteOps(REDB_CACHE_OPS)
}
