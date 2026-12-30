type MaybePromise<T> = Promise<T> | T

export interface CacheHandlerEntry {
  /** Opaque bytes. Return them exactly as they were stored. */
  readonly value: Uint8Array
  readonly tags: readonly string[]
  /** When rari started computing the value, in milliseconds since the epoch. */
  readonly storedAt: number
}

export interface NewCacheHandlerEntry extends CacheHandlerEntry {
  /** When the store may drop the entry, in milliseconds since the epoch. */
  readonly expiresAt: number
}

/**
 * A store for `cache.layers` and `experimental.useCacheRemote`, registered under a name in
 * `cache.handlers`. rari decides which entries are still valid, so a handler only stores data.
 * If a method throws, rari continues as if nothing was cached.
 */
export interface CacheHandler {
  readonly get: (key: string) => MaybePromise<CacheHandlerEntry | null | undefined>
  readonly set: (key: string, entry: NewCacheHandlerEntry) => MaybePromise<void>
  readonly delete: (key: string) => MaybePromise<void>
  /** Remember `at` as the time each of these tags was last revalidated. */
  readonly revalidateTags: (tags: readonly string[], at: number) => MaybePromise<void>
  /** The latest time any of these tags was revalidated, or `0`. */
  readonly lastRevalidated: (tags: readonly string[]) => MaybePromise<number>
}
