import type { Metadata } from 'rari'
import { readInMemory, readRemote } from './record'

export default async function UseCacheInstancesPage() {
  const [remote, inMemory] = await Promise.all([readRemote(), readInMemory()])
  return <p>{`remote=${remote} in-memory=${inMemory}`}</p>
}

export const metadata: Metadata = {
  title: 'use cache instances Test',
}
