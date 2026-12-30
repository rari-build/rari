import type { Metadata } from 'rari'
import { headers } from 'rari/headers'
import { renderTrace } from '../../lib/render-trace'

export async function generateMetadata(): Promise<Metadata> {
  const visitor = (await headers()).get('x-visitor') ?? 'none'
  renderTrace().add(`metadata-${visitor}`)
  return { title: `Streaming for ${visitor}` }
}

export default async function ReactCacheStreamingPage() {
  await new Promise(resolve => {
    setTimeout(resolve, 100)
  })
  return <p data-testid="trace">{[...renderTrace()].sort().join(',')}</p>
}
