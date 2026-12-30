import { cacheLife } from '@rari/use-cache/runtime/cache-wrapper'
import { cookies } from 'rari/headers'

async function load() {
  'use cache: private'
  cacheLife({ stale: 60 })
  return `${(await cookies()).get('session')?.value ?? 'guest'}/${crypto.randomUUID()}`
}

export default async function PrivateLifePage() {
  return <p data-testid="value">{await load()}</p>
}
