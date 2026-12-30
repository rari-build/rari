import { cacheLife } from 'rari/cache'

async function load() {
  'use cache'
  cacheLife({ revalidate: 3, expire: 3600 })
  return Promise.resolve('loaded')
}

export default async function SlowPage() {
  const value = await load()
  await new Promise(resolve => {
    setTimeout(resolve, 2000)
  })
  return <p data-testid="value">{`${value}/${crypto.randomUUID()}`}</p>
}
