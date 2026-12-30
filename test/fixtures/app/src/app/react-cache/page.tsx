import type { Metadata } from 'rari'
import { headers } from 'rari/headers'
import React, { cache } from 'react'
import { renderTrace } from '../../lib/render-trace'

// oxlint-disable-next-line typescript/require-await async mirrors a real data loader
const load = cache(async (key: string) => ({ key, load: crypto.randomUUID() }))

const loadWithDefaultImport = React.cache(load)

async function pause(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 5)
  })
}

async function Child() {
  await pause()
  return <p data-testid="child">{(await load('a')).load}</p>
}

export default async function ReactCachePage() {
  const visitor = (await headers()).get('x-visitor') ?? 'none'
  renderTrace().add(visitor)
  const before = await load('a')
  await pause()
  const after = await load('a')
  const other = await load('b')
  const viaDefault = await loadWithDefaultImport('a')

  return (
    <div>
      <h1>React.cache Test</h1>
      <p data-testid="before">{before.load}</p>
      <p data-testid="after">{after.load}</p>
      <p data-testid="other">{other.load}</p>
      <p data-testid="default-import">{viaDefault.load}</p>
      <p data-testid="trace">{[...renderTrace()].sort().join(',')}</p>
      <Child />
    </div>
  )
}

export async function generateMetadata(): Promise<Metadata> {
  const visitor = (await headers()).get('x-visitor') ?? 'none'
  renderTrace().add(`metadata-${visitor}`)
  return { title: `React.cache for ${visitor}` }
}
