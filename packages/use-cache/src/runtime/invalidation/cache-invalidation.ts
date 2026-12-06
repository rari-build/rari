import { getAllUseCacheStorages } from '@/runtime/storage/registry'
import { createRegistryBackedDelete, invalidateUseCacheTag } from './cache-tag-registry'

export async function invalidateUseCacheByTag(tag: string): Promise<number> {
  const deleteKey = createRegistryBackedDelete(getAllUseCacheStorages())
  return invalidateUseCacheTag(tag, deleteKey)
}
