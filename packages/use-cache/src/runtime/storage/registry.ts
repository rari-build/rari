import type { TestStorageBackend } from './test'
import type { CacheStorage } from './types'
import { hasSharedUseCacheOps } from '@/runtime/shared/deno-ops'
import { getRariGlobal } from '@/runtime/shared/rari-global'
import { createCustomCacheStorage, hasCustomOps } from './custom'
import { MemoryCacheStorage } from './memory'
import { nullCacheStorage } from './null'
import { createRedbCacheStorage, hasRedbOps } from './redb'
import { createRedisCacheStorage, hasRedisOps } from './redis'
import { getConfiguredRemoteHandler } from './remote-ops'
import { SharedMemoryCacheStorage } from './shared-memory'
import { getTestStorageBackend, TestCacheStorage } from './test'

function createMemoryStorage(): CacheStorage {
  return hasSharedUseCacheOps() ? new SharedMemoryCacheStorage() : new MemoryCacheStorage()
}

const privateStorageByRequest = new WeakMap<object, CacheStorage>()

function privateStorageForCurrentRequest(): CacheStorage {
  const rari = getRariGlobal()
  const script = rari.requestStorage?.getStore()
  if (!script) return nullCacheStorage

  /** Metadata and the page are separate scripts, which only share the render cache. */
  const request = rari.renderCache?.() ?? script
  let storage = privateStorageByRequest.get(request)
  if (!storage) {
    storage = new MemoryCacheStorage()
    privateStorageByRequest.set(request, storage)
  }
  return storage
}

let memoryStorage: CacheStorage | undefined
let redbStorage: CacheStorage | undefined
let redisStorage: CacheStorage | undefined
let customStorage: CacheStorage | undefined

const testStorageByBackend = new Map<TestStorageBackend | undefined, CacheStorage>()

function testStorage(): CacheStorage {
  const backend = getTestStorageBackend()
  const storage = testStorageByBackend.get(backend) ?? new TestCacheStorage()
  testStorageByBackend.set(backend, storage)
  return storage
}

const backends = {
  test: testStorage,
  redb: (): CacheStorage => (redbStorage ??= createRedbCacheStorage()),
  redis: (): CacheStorage => (redisStorage ??= createRedisCacheStorage()),
  custom: (): CacheStorage => (customStorage ??= createCustomCacheStorage()),
  memory: (): CacheStorage => (memoryStorage ??= createMemoryStorage()),
}

export function getConfiguredRemoteStorage(): CacheStorage | undefined {
  const handler = getConfiguredRemoteHandler()
  if (handler === 'test') return getTestStorageBackend() !== undefined ? backends.test() : undefined
  if (handler === 'redb' && hasRedbOps()) return backends.redb()
  if (handler === 'redis' && hasRedisOps()) return backends.redis()
  if (handler === 'custom' && hasCustomOps()) return backends.custom()

  return undefined
}

export function getStorage(kind: string): CacheStorage {
  if (kind === 'private') return privateStorageForCurrentRequest()

  if (kind === 'remote') {
    const configured = getConfiguredRemoteStorage()
    if (configured) return configured
  }

  return backends.memory()
}

export function getAllUseCacheStorages(): CacheStorage[] {
  const storages: CacheStorage[] = []
  if (memoryStorage) storages.push(memoryStorage)
  if (redisStorage) storages.push(redisStorage)
  if (redbStorage) storages.push(redbStorage)
  if (customStorage) storages.push(customStorage)

  return storages
}
