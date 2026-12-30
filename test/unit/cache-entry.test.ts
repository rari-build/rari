import * as cache from '@rari/cache'
import * as cacheWrapper from '@rari/use-cache/runtime/cache-wrapper'
import { describe, expect, it } from 'vite-plus/test'

describe('rari/cache', () => {
  it('exposes only the functions apps use, shared with the compiled cache runtime', () => {
    const { cacheLife, cacheTag, connection, revalidatePath, revalidateTag, updateTag } =
      cacheWrapper
    expect({ ...cache }).toEqual({
      cacheLife,
      cacheTag,
      connection,
      revalidatePath,
      revalidateTag,
      updateTag,
    })
  })
})
