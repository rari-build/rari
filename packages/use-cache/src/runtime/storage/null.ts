import type { CacheReadForWrite, CacheStorage, CacheStorageEntry, CacheWriteOptions } from './types'

export class NullCacheStorage implements CacheStorage {
  async read(_key: string): Promise<CacheStorageEntry | null> {
    return Promise.resolve(null)
  }

  async readForWrite(_key: string): Promise<CacheReadForWrite> {
    return Promise.resolve({ entry: null, writeToken: '', version: undefined })
  }

  async version(): Promise<string | undefined> {
    return Promise.resolve(undefined)
  }

  async write(_key: string, _value: unknown, _options: CacheWriteOptions): Promise<void> {
    return Promise.resolve()
  }

  async delete(_key: string): Promise<void> {
    return Promise.resolve()
  }
}

export const nullCacheStorage = new NullCacheStorage()
