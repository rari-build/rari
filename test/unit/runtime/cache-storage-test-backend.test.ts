import { REDB_CACHE_OPS } from '@rari/use-cache/runtime/storage/redb'
import { REDIS_CACHE_OPS } from '@rari/use-cache/runtime/storage/redis'
import { getStorage } from '@rari/use-cache/runtime/storage/registry'
import {
  resetTestStorageBackend,
  setTestStorageBackend,
} from '@rari/use-cache/runtime/storage/test'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'
import { patchDenoOps, restoreDeno } from './deno-mock'

function storeOps(names: typeof REDB_CACHE_OPS | typeof REDIS_CACHE_OPS) {
  const values = new Map<string, string>()
  return {
    [names.read]: (key: string) => {
      const value = values.get(key)
      return { version: '0', hit: value === undefined ? null : { value, tags: [] } }
    },
    [names.write]: (key: string, value: string) => {
      values.set(key, value)
    },
    [names.delete]: (key: string) => {
      values.delete(key)
    },
    [names.version]: () => '0',
    [names.revalidateTag]: () => {},
  }
}

describe("the 'test' remote handler", () => {
  beforeEach(() => {
    patchDenoOps({
      op_use_cache_remote_handler: () => 'test',
      ...storeOps(REDB_CACHE_OPS),
      ...storeOps(REDIS_CACHE_OPS),
    })
  })

  afterEach(() => {
    resetTestStorageBackend()
    restoreDeno()
  })

  it('keeps the values of each backend apart', async () => {
    setTestStorageBackend('redb')
    const redb = getStorage('remote')
    await redb.write('key', 'from redb', { ttlMs: 1000 })

    setTestStorageBackend('redis')
    const redis = getStorage('remote')
    expect(await redis.read('key')).toBeNull()

    setTestStorageBackend('redb')
    expect(getStorage('remote')).toBe(redb)
    expect((await redb.read('key'))?.value).toBe('from redb')
  })
})
