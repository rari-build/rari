import { markUseCacheDynamicContext } from '@/runtime/cache-dynamic-context'
import { markReadsRequestData } from '@/runtime/context/cache-context'

export async function connection(): Promise<void> {
  markUseCacheDynamicContext()
  markReadsRequestData()
  return Promise.resolve()
}
