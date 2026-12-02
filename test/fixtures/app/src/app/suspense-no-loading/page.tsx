import { Suspense } from 'react'

const SLOW_MS = 1500

export default function SuspenseWithoutLoadingPage() {
  return (
    <div>
      <h1 data-testid="no-loading-title">Suspense without loading.tsx</h1>
      <Suspense fallback={<div data-testid="no-loading-fallback">Loading slow part...</div>}>
        <SlowPart />
      </Suspense>
    </div>
  )
}

async function SlowPart() {
  await new Promise<void>(resolve => {
    setTimeout(resolve, SLOW_MS)
  })
  return <div data-testid="no-loading-slow">Slow part loaded</div>
}
