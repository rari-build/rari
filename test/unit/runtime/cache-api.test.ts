import {
  cacheLife,
  cacheTag,
  resetUseCacheBuildIdForTests,
  revalidatePath,
  revalidateTag,
  setUseCacheBuildId,
  updateTag,
} from '@rari/use-cache/runtime/cache-wrapper'
import { resetUseCacheTagRegistryForTests } from '@rari/use-cache/runtime/invalidation/cache-tag-registry'
import { resetTestStorageBackend } from '@rari/use-cache/runtime/storage/test'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'
import { isThenable } from '../../helpers/is-thenable'

async function callCache<Args extends unknown[]>(
  kind: string,
  id: string,
  argCount: number,
  fn: (...args: Args) => unknown,
  args: Args,
): Promise<unknown> {
  const { $$cache__ } = await import('@rari/use-cache/runtime/cache-wrapper')
  try {
    return $$cache__(kind, id, argCount, fn, args)
  } catch (e) {
    if (isThenable(e)) return e
    throw e
  }
}

describe('cache API', () => {
  beforeEach(() => {
    setUseCacheBuildId('cache-api-test')
    resetUseCacheTagRegistryForTests()
  })

  afterEach(() => {
    resetTestStorageBackend()
    resetUseCacheBuildIdForTests()
    setUseCacheBuildId('development')
    resetUseCacheTagRegistryForTests()
    Reflect.deleteProperty(globalThis, 'Deno')
  })

  it('cacheLife controls ttl via expire', async () => {
    let calls = 0
    const fn = () => {
      cacheLife({ expire: 3600 })
      calls++
      return 'ok'
    }

    await callCache('default', 'cache-life-expire', 0, fn, [])
    await callCache('default', 'cache-life-expire', 0, fn, [])
    expect(calls).toBe(1)
  })

  it('cacheTag + revalidateTag invalidates cached entries', async () => {
    let calls = 0
    const fn = () => {
      cacheTag('products')
      calls++
      return calls
    }

    await callCache('default', 'cache-tag-products', 0, fn, [])
    await callCache('default', 'cache-tag-products', 0, fn, [])
    expect(calls).toBe(1)

    await revalidateTag('products')
    await callCache('default', 'cache-tag-products', 0, fn, [])
    expect(calls).toBe(2)
  })

  it('supports preset cacheLife profile names', async () => {
    let calls = 0
    const fn = () => {
      cacheLife('hours')
      calls++
      return 'ok'
    }

    await callCache('default', 'cache-life-hours', 0, fn, [])
    await callCache('default', 'cache-life-hours', 0, fn, [])
    expect(calls).toBe(1)
  })

  it('records each revalidation on the current request', async () => {
    const marked: unknown[] = []
    const rari: unknown = Reflect.get(globalThis, '~rari')
    const previousRequestId: unknown =
      typeof rari === 'object' && rari !== null ? Reflect.get(rari, 'currentRequestId') : undefined
    Reflect.set(globalThis, 'Deno', {
      core: {
        ops: {
          op_rari_record_revalidation: (...args: readonly unknown[]) => marked.push(args),
        },
      },
    })
    if (typeof rari === 'object' && rari !== null)
      Reflect.set(rari, 'currentRequestId', () => 'request-1')
    else Reflect.set(globalThis, '~rari', { currentRequestId: () => 'request-1' })

    try {
      await revalidateTag('posts')
      await revalidatePath('/posts')
      await updateTag('posts')
    } finally {
      if (typeof rari === 'object' && rari !== null)
        Reflect.set(rari, 'currentRequestId', previousRequestId)
      else Reflect.deleteProperty(globalThis, '~rari')
    }

    expect(marked).toEqual([
      ['request-1', 'tag', 'posts'],
      ['request-1', 'path', '/posts'],
      ['request-1', 'tag', 'posts'],
    ])
  })
})
