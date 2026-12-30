import { cacheLife } from '@rari/use-cache/runtime/cache-wrapper'

async function load() {
  'use cache'
  cacheLife({ revalidate: 1, expire: 2 })
  return Promise.resolve(Date.now())
}

export default async function ShortLifePage() {
  return <p data-testid="value">{await load()}</p>
}
