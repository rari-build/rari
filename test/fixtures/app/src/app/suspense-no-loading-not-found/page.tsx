import { notFound } from 'rari'
import { Suspense } from 'react'

export default function SuspendedNotFoundPage() {
  return (
    <div>
      <h1 data-testid="suspended-not-found-title">Suspended notFound</h1>
      <Suspense fallback={<div data-testid="suspended-not-found-fallback">Loading...</div>}>
        <MissingPart />
      </Suspense>
    </div>
  )
}

async function MissingPart(): Promise<never> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 300)
  })
  notFound()
}
