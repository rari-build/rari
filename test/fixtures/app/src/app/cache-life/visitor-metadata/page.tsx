import type { Metadata } from 'rari'
import { cacheLife } from 'rari/cache'
import { cookies } from 'rari/headers'

async function load() {
  'use cache'
  cacheLife({ stale: 60 })
  return Promise.resolve('shared')
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: `Session ${(await cookies()).get('session')?.value ?? 'guest'}` }
}

export default async function VisitorMetadataPage() {
  return (
    <p data-testid="value">
      {await load()}/{crypto.randomUUID()}
    </p>
  )
}
