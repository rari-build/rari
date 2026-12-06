import type { ReactElement, ReactNode } from 'react'
import { applySoftNavFlightPatch } from '@rari/runtime/flight/apply-flight-patch'
import { flightRouteCache, navigationRouterState } from '@rari/runtime/flight/route-cache'
import { createElement } from 'react'
import { beforeEach, describe, expect, it } from 'vite-plus/test'

function stamp(path: string, child: ReactNode): ReactElement {
  return createElement(
    'div',
    { 'data-rari-layout-path': path, 'style': { display: 'contents' } },
    child,
  )
}

function doc(text: string): ReactElement {
  return createElement(
    'html',
    { lang: 'en' },
    createElement('body', null, stamp('/', createElement('section', null, text))),
  )
}

function reuse(text: string): ReactElement {
  return createElement(
    'rari-layout-reuse',
    { 'data-rari-layout-path': '/' },
    createElement('section', null, text),
  )
}

function softNav(refresh: ReactNode, previousDocument: ReactElement, revalidationMark = 0) {
  return applySoftNavFlightPatch({
    previousDocument,
    refresh,
    revalidationMark,
    fromPathname: '/',
    toPathname: '/about',
    fromSearch: '',
    search: '',
  })
}

describe('route cache revalidation after a server action', () => {
  beforeEach(() => {
    flightRouteCache.clear()
  })

  it('keeps revalidated content on screen until it is applied', () => {
    const home = doc('home')
    flightRouteCache.set('/', '', home)

    flightRouteCache.markRevalidated({ kind: 'route', pathname: '/', search: '' })
    expect(flightRouteCache.hasRoute('/', '')).toBe(true)

    flightRouteCache.applyPendingRevalidation()
    expect(flightRouteCache.hasRoute('/', '')).toBe(false)
    expect(flightRouteCache.hasPendingRevalidation()).toBe(false)
  })

  it('merges pending revalidations, with a full clear covering the rest', () => {
    flightRouteCache.set('/', '', doc('home'))
    flightRouteCache.markRevalidated({ kind: 'all' })
    flightRouteCache.markRevalidated({ kind: 'route', pathname: '/other', search: '' })

    flightRouteCache.applyPendingRevalidation()
    expect(flightRouteCache.getShell()).toBeNull()
  })

  it('leaves the router state out of navigations while cached layouts are stale', () => {
    expect(navigationRouterState()).not.toBeNull()
    flightRouteCache.markRevalidated({ kind: 'all' })
    expect(navigationRouterState()).toBeNull()
  })

  it('does not reuse stale layouts on a soft navigation', () => {
    const home = doc('home')
    flightRouteCache.set('/', '', home)
    flightRouteCache.markRevalidated({ kind: 'all' })

    expect(softNav(reuse('about'), home).kind).toBe('hard-nav')
    expect(flightRouteCache.hasPendingRevalidation()).toBe(true)
  })

  it('drops only the revalidations queued before the navigation request', () => {
    const home = doc('home')
    flightRouteCache.set('/', '', home)
    flightRouteCache.markRevalidated({ kind: 'all' })
    const requestMark = flightRouteCache.currentRevalidationMark()
    flightRouteCache.markRevalidated({ kind: 'route', pathname: '/', search: '' })

    expect(softNav(doc('about'), home, requestMark).kind).toBe('merged')
    expect(flightRouteCache.hasRoute('/about', '')).toBe(true)
    expect(flightRouteCache.hasPendingRevalidation()).toBe(true)

    flightRouteCache.discardRevalidationsCoveredBy(flightRouteCache.currentRevalidationMark())
    expect(flightRouteCache.hasPendingRevalidation()).toBe(false)
  })

  it('keeps the queue when a document does not say when it was requested', () => {
    const home = doc('home')
    flightRouteCache.set('/', '', home)
    flightRouteCache.markRevalidated({ kind: 'all' })

    expect(softNav(doc('about'), home).kind).toBe('merged')
    expect(flightRouteCache.hasPendingRevalidation()).toBe(true)
  })
})
