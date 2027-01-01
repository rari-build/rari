import type { ReactNode } from 'react'
import { applyActionFlightPatch } from '@rari/runtime/flight/apply-flight-patch'
import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { createElement } from 'react'
import { beforeEach, describe, expect, it } from 'vite-plus/test'

function stamped(element: string, content: ReactNode) {
  return createElement(element, { 'data-rari-layout-path': '/' }, content)
}

function documentWith(text: string) {
  const page = createElement('p', null, text)
  return createElement(
    'html',
    null,
    createElement('body', null, stamped('rari-layout-stamp', page)),
  )
}

function patch(previousDocument: ReactNode, refresh: ReactNode) {
  return applyActionFlightPatch({ previousDocument, refresh, pathname: '/actions', search: '' })
}

describe('applyActionFlightPatch', () => {
  beforeEach(() => {
    flightRouteCache.clear()
  })

  it.each([
    ['the page on screen', documentWith('before')],
    ['no page', null],
  ])('shows a complete refreshed document over %s', (_, previousDocument) => {
    const refresh = documentWith('after')

    expect(patch(previousDocument, refresh)).toMatchObject({ kind: 'merged', element: refresh })
    expect(flightRouteCache.readLeaf('/actions', '')).toMatchObject({
      props: { children: 'after' },
    })
  })

  it('puts a partial refresh into the page on screen', () => {
    const before = documentWith('before')
    const refresh = stamped('rari-layout-reuse', createElement('p', null, 'after'))

    expect(patch(before, refresh)).toMatchObject({ kind: 'merged', element: before })
    expect(flightRouteCache.readLeaf('/actions', '')).toMatchObject({
      props: { children: 'after' },
    })
  })

  it.each([
    ['a partial refresh', stamped('rari-layout-reuse', createElement('p', null, 'after'))],
    ['an element that is not a page', createElement('p', null, 'after')],
    ['text', 'after'],
  ])('reloads when there is no page to put %s into', (_, refresh) => {
    expect(patch(null, refresh)).toEqual({ kind: 'hard-nav' })
  })
})
