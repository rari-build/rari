import type { CacheReadForWrite, CacheStorage, CacheStorageEntry, CacheWriteOptions } from './types'
import {
  areTagsUnchangedSince,
  countTagRevalidations,
  registerUseCacheEntryTags,
} from '@/runtime/invalidation/cache-tag-registry'
import { getSharedUseCacheOp } from '@/runtime/shared/deno-ops'
import { LruCache } from './lru'
import { toEntry } from './types'

interface CacheVersion {
  readonly generation: string
  readonly revalidations: number
}

interface StampedValue extends CacheVersion {
  readonly value: unknown
  readonly tags: readonly string[]
}

const MAX_DEPTH = 64

function encodeWriteToken({ revalidations, generation }: CacheVersion): string {
  return `${revalidations}/${generation}`
}

function decodeWriteToken(token: string): CacheVersion {
  const separator = token.indexOf('/')
  return {
    revalidations: Number(token.slice(0, separator)),
    generation: token.slice(separator + 1),
  }
}

function isCurrent(stamp: Omit<StampedValue, 'value'>, generation: string): boolean {
  return stamp.generation === generation && areTagsUnchangedSince(stamp.tags, stamp.revalidations)
}

function isStampedValue(value: unknown): value is StampedValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    'generation' in value &&
    typeof value.generation === 'string' &&
    'revalidations' in value &&
    typeof value.revalidations === 'number' &&
    'tags' in value &&
    Array.isArray(value.tags) &&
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
  private readonly local: LruCache<string, StampedValue>

  constructor(
    private readonly valuePrefix = '',
    maxEntries = 1000,
  ) {
    this.local = new LruCache<string, StampedValue>(maxEntries)
  }

  private generation(key: string): string {
    const generation = getSharedUseCacheOp('generation')?.(key)
    return typeof generation === 'string' ? generation : ''
  }

  private entryVersion(key: string): CacheVersion {
    return { revalidations: countTagRevalidations(), generation: this.generation(key) }
  }

  async version(): Promise<string> {
    return Promise.resolve(String(countTagRevalidations()))
  }

  async read(key: string): Promise<CacheStorageEntry | null> {
    return (await this.readForWrite(key)).entry
  }

  async readForWrite(key: string): Promise<CacheReadForWrite> {
    const current = this.entryVersion(key)
    const { generation } = current
    const writeToken = encodeWriteToken(current)
    const version = String(current.revalidations)
    const json = getSharedUseCacheOp('get')?.(this.valuePrefix + key)
    if (typeof json === 'string') {
      const parsed = parseJson(json)
      if (parsed.ok && isStampedValue(parsed.value) && isCurrent(parsed.value, generation))
        return Promise.resolve({
          entry: toEntry(parsed.value.value, parsed.value.tags),
          writeToken,
          version,
        })
      getSharedUseCacheOp('set')?.(this.valuePrefix + key, '', 0)
    }

    const entry = this.local.get(key)
    if (entry && isCurrent(entry, generation))
      return Promise.resolve({ entry: toEntry(entry.value, entry.tags), writeToken, version })
    if (entry) this.local.delete(key)

    return Promise.resolve({ entry: null, writeToken, version })
  }

  async write(key: string, value: unknown, options: CacheWriteOptions): Promise<void> {
    const current = this.entryVersion(key)
    const started =
      options.writeToken === undefined ? current : decodeWriteToken(options.writeToken)
    const stamp = { ...started, tags: options.tags ?? [] }
    if (!isCurrent(stamp, current.generation)) return Promise.resolve()

    const json = isPlainData(value) ? JSON.stringify(value) : undefined
    if (json === undefined) {
      getSharedUseCacheOp('set')?.(this.valuePrefix + key, '', 0)
      this.local.set(key, { ...stamp, value }, options.ttlMs)
    } else {
      this.local.delete(key)
      const stamped = `${JSON.stringify(stamp).slice(0, -1)},"value":${json}}`
      getSharedUseCacheOp('set')?.(this.valuePrefix + key, stamped, options.ttlMs)
    }
    registerUseCacheEntryTags(key, stamp.tags)

    return Promise.resolve()
  }

  async delete(key: string): Promise<void> {
    getSharedUseCacheOp('delete')?.(this.valuePrefix + key)
    if (this.valuePrefix !== '') getSharedUseCacheOp('delete')?.(key)
    this.local.delete(key)

    return Promise.resolve()
  }
}
