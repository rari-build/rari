import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { afterEach, describe, expect, it } from 'vite-plus/test'

function page(text: string) {
  return (
    <html lang="en">
      <body>{text}</body>
    </html>
  )
}

describe('restoring a snapshot of the route cache', () => {
  afterEach(() => {
    flightRouteCache.clear()
  })

  it('brings back the shell and pages, and forgets later ones', () => {
    const before = page('before')
    flightRouteCache.ingest(before, '/docs/before', '')
    const snapshot = flightRouteCache.snapshot()

    flightRouteCache.ingest(page('after'), '/docs/after', '')
    flightRouteCache.evictLeaf('/docs/before', '')
    flightRouteCache.restore(snapshot)

    expect(flightRouteCache.getShell()).toEqual(before)
    expect(flightRouteCache.readLeaf('/docs/before', '')).toBe(before)
    expect(flightRouteCache.hasRoute('/docs/after', '')).toBe(false)
  })

  it('still refreshes data that only the abandoned page had refreshed', () => {
    flightRouteCache.ingest(page('stale'), '/stale', '')
    flightRouteCache.markRevalidated({ kind: 'all' })
    const snapshot = flightRouteCache.snapshot()

    flightRouteCache.discardRevalidationsCoveredBy(flightRouteCache.currentRevalidationMark())
    expect(flightRouteCache.hasPendingRevalidation()).toBe(false)
    flightRouteCache.restore(snapshot)

    expect(flightRouteCache.hasPendingRevalidation()).toBe(true)
  })

  it('keeps a refresh that was asked for after the snapshot', () => {
    flightRouteCache.ingest(page('page'), '/page', '')
    const snapshot = flightRouteCache.snapshot()
    flightRouteCache.markRevalidated({ kind: 'all' })
    flightRouteCache.restore(snapshot)

    expect(flightRouteCache.hasPendingRevalidation()).toBe(true)
  })
})
