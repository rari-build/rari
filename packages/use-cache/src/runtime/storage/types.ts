import type { CacheLifeProfile } from '@/runtime/context/cache-life'

export interface CacheEntryLife {
  readonly profile: CacheLifeProfile
  readonly freshUntil: number
}

export interface CacheWriteOptions {
  readonly ttlMs: number
  readonly tags?: readonly string[]
  readonly life?: CacheEntryLife
  readonly writeToken?: string
  /** When computing the value started, in milliseconds since 1970. */
  readonly startedAt?: number
}

export interface CacheReadForWrite {
  readonly entry: CacheStorageEntry | null
  readonly writeToken: string
  readonly version: string | undefined
}

export interface CacheStorage {
  readonly read: (key: string) => Promise<CacheStorageEntry | null>
  readonly readForWrite: (key: string) => Promise<CacheReadForWrite>
  readonly write: (key: string, value: unknown, options: CacheWriteOptions) => Promise<void>
  readonly version: () => Promise<string | undefined>
  readonly revalidateTag?: (tag: string) => Promise<void>
  readonly delete?: (key: string) => Promise<void>
}

export interface CacheStorageEntry {
  readonly value: unknown
  readonly tags?: readonly string[]
  readonly life?: CacheEntryLife
}

export function toEntry(
  value: unknown,
  tags: readonly string[],
  life?: CacheEntryLife,
): CacheStorageEntry {
  return { value, ...(tags.length === 0 ? {} : { tags }), ...(life ? { life } : {}) }
}
