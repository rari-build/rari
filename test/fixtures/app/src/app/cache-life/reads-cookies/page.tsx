import { cacheLife } from 'rari/cache'
import { cookies } from 'rari/headers'

async function load() {
  'use cache'
  cacheLife({ stale: 60 })
  return Promise.resolve('shared')
}

export default async function ReadsCookiesPage() {
  const session = (await cookies()).get('session')?.value ?? 'guest'
  return (
    <p data-testid="value">
      {await load()}/{session}/{crypto.randomUUID()}
    </p>
  )
}
