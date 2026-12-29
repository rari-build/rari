import type { CacheStorage } from './types'
import { hasRemoteOps, RemoteOpsCacheStorage } from './remote-ops'

export const REDIS_CACHE_OPS = {
  read: 'op_cache_remote_read',
  write: 'op_cache_remote_write',
  delete: 'op_cache_remote_delete',
  version: 'op_cache_remote_version',
  revalidateTag: 'op_cache_remote_revalidate_tag',
} as const

export function createRedisCacheStorage(): CacheStorage {
  return new RemoteOpsCacheStorage(REDIS_CACHE_OPS)
}

export function hasRedisOps(): boolean {
  return hasRemoteOps(REDIS_CACHE_OPS)
}
