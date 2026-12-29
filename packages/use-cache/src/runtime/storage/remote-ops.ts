import type { CacheReadForWrite, CacheStorage, CacheStorageEntry, CacheWriteOptions } from './types'
import { registerUseCacheEntryTags } from '@/runtime/invalidation/cache-tag-registry'
import { getDenoCoreOp } from '@/runtime/shared/deno-ops'
import { getRariGlobal } from '@/runtime/shared/rari-global'
import { toEntry } from './types'

export interface RemoteCacheOps {
  readonly read: string
  readonly write: string
  readonly delete: string
  readonly version: string
  readonly revalidateTag: string
}

interface RemoteRead {
  readonly version: string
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

    const { version, hit } = result
    return { entry: hit ? this.parse(key, hit) : null, writeToken: version, version }
  }

  private parse(key: string, hit: NonNullable<RemoteRead['hit']>): CacheStorageEntry | null {
    try {
      return toEntry(JSON.parse(hit.value) as unknown, hit.tags)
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
    try {
      await getDenoCoreOp(this.ops.write)?.(key, serialized, options.ttlMs, tags, computedSince)
      registerUseCacheEntryTags(key, tags)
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

export type RemoteCacheHandler = 'redis' | 'redb' | 'test'

export function getConfiguredRemoteHandler(): RemoteCacheHandler | undefined {
  const fn = getDenoCoreOp('op_use_cache_remote_handler')
  if (typeof fn !== 'function') return undefined
  const handler = fn()
  if (handler === 'redis' || handler === 'redb' || handler === 'test') return handler

  return undefined
}

export function getPrivateCachePartitionKey(): string {
  const privateKey = getRariGlobal().useCachePrivateKey
  if (privateKey != null && privateKey !== '') return privateKey

  const cookiesOp = getDenoCoreOp('op_get_cookies')
  if (typeof cookiesOp === 'function') {
    const requestId = getRariGlobal().currentRequestId?.() ?? ''
    const raw = cookiesOp(requestId)
    if (typeof raw === 'string' && raw.length > 0) return raw
  }

  return 'anonymous'
}
