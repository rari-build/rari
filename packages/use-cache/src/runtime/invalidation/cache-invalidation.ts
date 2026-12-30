import { getDenoCoreOp } from '@/runtime/shared/deno-ops'
import { getAllUseCacheStorages, getConfiguredRemoteStorage } from '@/runtime/storage/registry'
import { createRegistryBackedDelete, invalidateUseCacheTag } from './cache-tag-registry'

export async function invalidateUseCacheByTag(tag: string): Promise<number> {
  const deleteKey = createRegistryBackedDelete(getAllUseCacheStorages())
  const [invalidated] = await Promise.all([
    invalidateUseCacheTag(tag, deleteKey),
    getConfiguredRemoteStorage()?.revalidateTag?.(tag),
    getDenoCoreOp('op_use_cache_deliver_revalidations')?.(),
  ])
  return invalidated
}
