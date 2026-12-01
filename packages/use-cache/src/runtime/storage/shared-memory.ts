import type { CacheReadForWrite, CacheStorage, CacheStorageEntry, CacheWriteOptions } from './types'
import { registerUseCacheEntryTags } from '@/runtime/invalidation/cache-tag-registry'
import { getSharedUseCacheOp } from '@/runtime/shared/deno-ops'
import { LruCache } from './lru'

interface LocalEntry {
  readonly value: unknown
  readonly generation: string
}

const MAX_DEPTH = 64

function isStampedValue(value: unknown): value is { generation: string; value: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'generation' in value &&
    typeof value.generation === 'string' &&
    'value' in value
  )
}

function parseJson(json: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(json) as unknown }
  } catch {
    return { ok: false }
  }
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value)
  return (
    (proto === Object.prototype || proto === null) &&
    Object.getOwnPropertySymbols(value).length === 0
  )
}

export function isPlainData(value: unknown, ancestors = new Set<object>(), depth = 0): boolean {
  if (value === null) return true
  if (typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || depth > MAX_DEPTH || ancestors.has(value)) return false

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i)) return false
      return (
        Object.keys(value).length === value.length &&
        Object.getOwnPropertySymbols(value).length === 0 &&
        value.every(item => isPlainData(item, ancestors, depth + 1))
      )
    }
    return (
      isPlainObject(value) &&
      Object.values(value).every(item => isPlainData(item, ancestors, depth + 1))
    )
  } finally {
    ancestors.delete(value)
  }
}

export class SharedMemoryCacheStorage implements CacheStorage {
  private readonly local: LruCache<string, LocalEntry>

  constructor(
    private readonly valuePrefix = '',
    maxEntries = 1000,
  ) {
    this.local = new LruCache<string, LocalEntry>(maxEntries)
  }

  private generation(key: string): string {
    const generation = getSharedUseCacheOp('generation')?.(key)
    return typeof generation === 'string' ? generation : ''
  }

  async read(key: string): Promise<CacheStorageEntry | null> {
    return (await this.readForWrite(key)).entry
  }

  async readForWrite(key: string): Promise<CacheReadForWrite> {
    const generation = this.generation(key)
    const json = getSharedUseCacheOp('get')?.(this.valuePrefix + key)
    if (typeof json === 'string') {
      const parsed = parseJson(json)
      if (parsed.ok && isStampedValue(parsed.value) && parsed.value.generation === generation)
        return Promise.resolve({ entry: { value: parsed.value.value }, writeToken: generation })
      getSharedUseCacheOp('set')?.(this.valuePrefix + key, '', 0)
    }

    const entry = this.local.get(key)
    if (entry?.generation === generation)
      return Promise.resolve({ entry: { value: entry.value }, writeToken: generation })
    if (entry) this.local.delete(key)

    return Promise.resolve({ entry: null, writeToken: generation })
  }

  async write(key: string, value: unknown, options: CacheWriteOptions): Promise<void> {
    const generation = this.generation(key)
    if (options.writeToken !== undefined && options.writeToken !== generation)
      return Promise.resolve()

    const json = isPlainData(value) ? JSON.stringify(value) : undefined
    if (json === undefined) {
      getSharedUseCacheOp('set')?.(this.valuePrefix + key, '', 0)
      this.local.set(key, { value, generation }, options.ttlMs)
    } else {
      this.local.delete(key)
      const stamped = `{"generation":${JSON.stringify(generation)},"value":${json}}`
      getSharedUseCacheOp('set')?.(this.valuePrefix + key, stamped, options.ttlMs)
    }
    registerUseCacheEntryTags(key, options.tags ?? [])

    return Promise.resolve()
  }

  async delete(key: string): Promise<void> {
    getSharedUseCacheOp('delete')?.(this.valuePrefix + key)
    if (this.valuePrefix !== '') getSharedUseCacheOp('delete')?.(key)
    this.local.delete(key)

    return Promise.resolve()
  }
}
