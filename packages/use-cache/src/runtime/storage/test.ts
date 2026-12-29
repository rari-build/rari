import type { CacheStorage, CacheWriteOptions } from './types'
import { createRedbCacheStorage, REDB_CACHE_OPS } from './redb'
import { createRedisCacheStorage, REDIS_CACHE_OPS } from './redis'
import { hasRemoteOps } from './remote-ops'

export type TestStorageBackend = 'redb' | 'redis'

let backend: TestStorageBackend | undefined

export function setTestStorageBackend(next: TestStorageBackend) {
  backend = next
}

export function resetTestStorageBackend() {
  backend = undefined
}

export function getTestStorageBackend(): TestStorageBackend | undefined {
  return backend
}

function backendOps(next: TestStorageBackend) {
  return next === 'redis' ? REDIS_CACHE_OPS : REDB_CACHE_OPS
}

export class TestCacheStorage implements CacheStorage {
  private readonly storage: CacheStorage
  constructor() {
    if (!backend) throw new Error('TestCacheStorage: setTestStorageBackend() must be called first')
    if (!hasRemoteOps(backendOps(backend)))
      throw new Error(`TestCacheStorage: requested backend '${backend}' ops are not available`)
    this.storage = backend === 'redis' ? createRedisCacheStorage() : createRedbCacheStorage()
  }

  async read(key: string) {
    return this.storage.read(key)
  }

  async readForWrite(key: string) {
    return this.storage.readForWrite(key)
  }

  async version() {
    return this.storage.version()
  }

  async revalidateTag(tag: string): Promise<void> {
    await this.storage.revalidateTag?.(tag)
  }

  async write(key: string, value: unknown, options: CacheWriteOptions) {
    return this.storage.write(key, value, options)
  }

  async delete(key: string): Promise<void> {
    await this.storage.delete?.(key)
  }
}
