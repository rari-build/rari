import type {
  CacheEntryLife,
  CacheReadForWrite,
  CacheStorage,
  CacheStorageEntry,
  CacheWriteOptions,
} from './types'
import { registerUseCacheEntryTags } from '@/runtime/invalidation/cache-tag-registry'
import { getDenoCoreOp } from '@/runtime/shared/deno-ops'
import { toEntry } from './types'

export interface RemoteCacheOps {
  readonly read: string
  readonly write: string
  readonly delete: string
  readonly version: string
  readonly revalidateTag: string
}

interface RemoteRead {
  /** Changes when something is revalidated. */
  readonly version: string
  /** What writes need to know about when computing started, if that isn't the version. */
  readonly since?: string | null
  readonly hit?: { readonly value: string; readonly tags: readonly string[] } | null
}

const UNREADABLE: CacheReadForWrite = { entry: null, writeToken: '', version: undefined }

function isRemoteRead(result: unknown): result is RemoteRead {
  return (
    typeof result === 'object' &&
    result !== null &&
    'version' in result &&
    typeof result.version === 'string'
  )
}

interface StoredValue {
  readonly value: unknown
  readonly life?: CacheEntryLife
}

function isStoredValue(stored: unknown): stored is StoredValue {
  return typeof stored === 'object' && stored !== null && 'value' in stored
}

export class RemoteOpsCacheStorage implements CacheStorage {
  constructor(private readonly ops: RemoteCacheOps) {}

  async version(): Promise<string | undefined> {
    try {
      const version = await getDenoCoreOp(this.ops.version)?.()
      return typeof version === 'string' ? version : undefined
    } catch (err) {
      console.error(`[rari] ${this.ops.version} failed:`, err)
      return undefined
    }
  }

  async read(key: string): Promise<CacheStorageEntry | null> {
    return (await this.readForWrite(key)).entry
  }

  async readForWrite(key: string): Promise<CacheReadForWrite> {
    let result: unknown
    try {
      result = await getDenoCoreOp(this.ops.read)?.(key)
    } catch (err) {
      console.error(`[rari] ${this.ops.read} read failed for key="${key}":`, err)
      return UNREADABLE
    }
    if (!isRemoteRead(result)) return UNREADABLE

    const { version, since, hit } = result
    return { entry: hit ? this.parse(key, hit) : null, writeToken: since ?? version, version }
  }

  private parse(key: string, hit: NonNullable<RemoteRead['hit']>): CacheStorageEntry | null {
    try {
      const stored: unknown = JSON.parse(hit.value)
      return isStoredValue(stored) ? toEntry(stored.value, hit.tags, stored.life) : null
    } catch (err) {
      console.error(`[rari] ${this.ops.read} value parse failed for key="${key}":`, err)
      return null
    }
  }

  async write(key: string, value: unknown, options: CacheWriteOptions): Promise<void> {
    let serialized: unknown
    try {
      serialized = JSON.stringify(value)
    } catch (err) {
      console.error(`[rari] ${this.ops.write} value not serializable for key="${key}":`, err)
      return
    }
    if (typeof serialized !== 'string') {
      console.error(
        `[rari] ${this.ops.write} value not serializable for key="${key}" (got undefined from JSON.stringify)`,
      )
      return
    }

    const computedSince = options.writeToken ?? (await this.version())
    if (computedSince === undefined || computedSince === '') return

    const tags = options.tags ?? []
    const life = options.life ? `"life":${JSON.stringify(options.life)},` : ''
    const stored = `{${life}"value":${serialized}}`
    try {
      await getDenoCoreOp(this.ops.write)?.(key, stored, options.ttlMs, tags, computedSince)
      registerUseCacheEntryTags(key, tags, options.startedAt)
    } catch (err) {
      console.error(`[rari] ${this.ops.write} write failed for key="${key}":`, err)
    }
  }

  async revalidateTag(tag: string): Promise<void> {
    await getDenoCoreOp(this.ops.revalidateTag)?.(tag)
  }

  async delete(key: string): Promise<void> {
    try {
      await getDenoCoreOp(this.ops.delete)?.(key)
    } catch (err) {
      console.error(`[rari] ${this.ops.delete} delete failed for key="${key}":`, err)
    }
  }
}

export function hasRemoteOps(ops: RemoteCacheOps) {
  return Object.values(ops).every(name => typeof getDenoCoreOp(String(name)) === 'function')
}

const REMOTE_CACHE_HANDLERS = ['redis', 'redb', 'custom', 'test'] as const

export type RemoteCacheHandler = (typeof REMOTE_CACHE_HANDLERS)[number]

export function getConfiguredRemoteHandler(): RemoteCacheHandler | undefined {
  const fn = getDenoCoreOp('op_use_cache_remote_handler')
  if (typeof fn !== 'function') return undefined
  const handler = fn()
  return REMOTE_CACHE_HANDLERS.find(known => known === handler)
}
