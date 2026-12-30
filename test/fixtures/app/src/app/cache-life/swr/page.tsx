import { cacheLife } from '@rari/use-cache/runtime/cache-wrapper'
import { headers } from 'rari/headers'

async function load(id: string) {
  'use cache'
  cacheLife({ revalidate: 1, expire: 3600 })
  await new Promise(resolve => {
    setTimeout(resolve, 300)
  })
  return `${id}/${crypto.randomUUID()}`
}

export default async function BackgroundRefreshPage() {
  const id = (await headers()).get('x-test-id') ?? 'none'
  return <p data-testid="value">{await load(id)}</p>
}
