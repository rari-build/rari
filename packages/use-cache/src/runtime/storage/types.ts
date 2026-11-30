export interface CacheWriteOptions {
  readonly ttlMs: number
  readonly tags?: readonly string[]
  readonly writeToken?: string
}

export interface CacheReadForWrite {
  readonly entry: CacheStorageEntry | null
  readonly writeToken: string
}

export interface CacheStorage {
  readonly read: (key: string) => Promise<CacheStorageEntry | null>
  readonly readForWrite?: (key: string) => Promise<CacheReadForWrite>
  readonly write: (key: string, value: unknown, options: CacheWriteOptions) => Promise<void>
  readonly delete?: (key: string) => Promise<void>
}

export interface CacheStorageEntry {
  readonly value: unknown
}
