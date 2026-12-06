import type { Metadata } from 'rari'
import { cacheTag } from '@rari/use-cache/runtime/cache-wrapper'

// oxlint-disable-next-line typescript/require-await async is required for the 'use cache' transform
async function getTargetValue() {
  'use cache'
  cacheTag('action-values-target')
  return `${Date.now()}-${Math.random()}`
}

export default async function ActionValuesTargetPage() {
  const value = await getTargetValue()
  // oxlint-disable-next-line eslint-react/purity -- a new id per render shows whether the page was served from cache
  const renderId = crypto.randomUUID()

  return (
    <main>
      <h1>Action values target</h1>
      <p data-testid="target-render-id">{renderId}</p>
      <p data-testid="target-cached-value">{value}</p>
    </main>
  )
}

export const metadata: Metadata = {
  title: 'Action values target',
}
