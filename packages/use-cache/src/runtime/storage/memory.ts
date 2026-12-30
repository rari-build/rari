import type {
  CacheEntryLife,
  CacheReadForWrite,
  CacheStorage,
  CacheStorageEntry,
  CacheWriteOptions,
} from './types'
import {
  areTagsUnchangedSince,
  countTagRevalidations,
  registerUseCacheEntryTags,
} from '@/runtime/invalidation/cache-tag-registry'
import { LruCache } from './lru'
import { toEntry } from './types'

interface StampedEntry {
  readonly value: unknown
  readonly tags: readonly string[]
  readonly revalidations: number
  readonly life?: CacheEntryLife
}

export class MemoryCacheStorage implements CacheStorage {
  private readonly cache: LruCache<string, StampedEntry>

  constructor(maxEntries: number = 1000) {
    this.cache = new LruCache<string, StampedEntry>(maxEntries)
  }

  async read(key: string): Promise<CacheStorageEntry | null> {
    return (await this.readForWrite(key)).entry
  }

  async readForWrite(key: string): Promise<CacheReadForWrite> {
    const version = String(countTagRevalidations())
    const stored = this.cache.get(key)
    const isCurrent = stored && areTagsUnchangedSince(stored.tags, stored.revalidations)
    const entry = isCurrent ? toEntry(stored.value, stored.tags, stored.life) : null
    return Promise.resolve({ entry, writeToken: version, version })
  }

  async version(): Promise<string> {
    return Promise.resolve(String(countTagRevalidations()))
  }

  async write(key: string, value: unknown, options: CacheWriteOptions): Promise<void> {
    const revalidations = Number(options.writeToken ?? countTagRevalidations())
    const tags = options.tags ?? []
    if (!areTagsUnchangedSince(tags, revalidations)) return Promise.resolve()

    this.cache.set(key, { value, tags, revalidations, life: options.life }, options.ttlMs)
    registerUseCacheEntryTags(key, tags, options.startedAt)

    return Promise.resolve()
  }

  async delete(key: string): Promise<void> {
    this.cache.delete(key)
    return Promise.resolve()
  }
}
