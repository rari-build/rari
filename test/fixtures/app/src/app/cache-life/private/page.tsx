import { cacheLife } from 'rari/cache'
import { cookies } from 'rari/headers'

async function load() {
  'use cache: private'
  cacheLife({ stale: 60 })
  return `${(await cookies()).get('session')?.value ?? 'guest'}/${crypto.randomUUID()}`
}

export async function generateMetadata() {
  return { title: await load() }
}

export default async function PrivateLifePage() {
  return <p data-testid="value">{await load()}</p>
}
