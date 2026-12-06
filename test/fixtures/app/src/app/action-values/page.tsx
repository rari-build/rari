import type { Metadata } from 'rari'
import ActionValuesClient from './action-values-client'

export default function ActionValuesPage() {
  // oxlint-disable-next-line eslint-react/purity
  const renderId = crypto.randomUUID()

  return (
    <main>
      <h1>Action values</h1>
      <p data-testid="render-id">{renderId}</p>
      <ActionValuesClient />
    </main>
  )
}

export const metadata: Metadata = {
  title: 'Action values',
}
