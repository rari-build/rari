import type { ReactElement, ReactNode } from 'react'
import {
  FlightDocument,
  FlightLayoutRouter,
  renderFlightLayoutRouter,
} from '@rari/runtime/flight/layout-router'
import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { createElement } from 'react'
import { beforeEach, describe, expect, it } from 'vite-plus/test'

function stamp(path: string, child: ReactNode): ReactElement {
  return createElement('div', { 'data-rari-layout-path': path }, child)
}

function htmlDoc(bodyChild: ReactNode): ReactElement {
  return createElement(
    'html',
    { lang: 'en' },
    createElement('head', null),
    createElement('body', null, bodyChild),
  )
}

describe('flightLayoutRouter / FlightDocument', () => {
  beforeEach(() => {
    flightRouteCache.clear()
  })

  it('parent chrome stays stable while nested leaf is deepest', () => {
    const page = createElement('main', null, 'page-a')
    flightRouteCache.set('/blog/a', '', htmlDoc(stamp('/', stamp('/blog', page))))

    expect(flightRouteCache.isDeepestLayout('/', '/blog/a')).toBe(false)
    expect(flightRouteCache.isDeepestLayout('/blog', '/blog/a')).toBe(true)
    expect(flightRouteCache.readChrome('/')).not.toBeNull()
    expect(flightRouteCache.readLeaf('/blog/a', '')).toEqual(page)
  })

  it.each([
    ['/blog/[slug]', '/blog/a', false],
    ['/blog/[slug]', '/blog/a/comments', false],
    ['/blog/[slug]', '/blog', true],
    ['/blog/[slug]/edit', '/blog/a/comments', true],
    ['/docs/[...path]', '/docs/a/b', false],
    ['/docs/[...path]', '/docs', true],
    ['/shop/[[...categories]]', '/shop', false],
    ['/shop/[[...categories]]', '/shop/a/b', false],
    ['/shop/[[...categories]]', '/about', true],
  ])('with a %s layout, the root layout is deepest for %s: %s', (layout, pathname, expected) => {
    flightRouteCache.set(pathname, '', htmlDoc(stamp('/', stamp(layout, 'page'))))
    expect(flightRouteCache.isDeepestLayout('/', pathname)).toBe(expected)
  })

  it('first render keeps a dynamic layout from the server document', () => {
    const location = { pathname: '/blog/a', search: '' }
    const layout = createElement('section', null, stamp('/blog/[slug]', 'page'))
    flightRouteCache.set('/blog/a', '', htmlDoc(stamp('/', layout)))

    expect(renderFlightLayoutRouter({ layoutPath: '/', ...location })).toMatchObject({
      type: 'section',
      props: {
        children: {
          props: {
            'data-rari-layout-path': '/blog/[slug]',
            'children': { type: FlightLayoutRouter, props: { layoutPath: '/blog/[slug]' } },
          },
        },
      },
    })
    expect(renderFlightLayoutRouter({ layoutPath: '/blog/[slug]', ...location })).toBe('page')
  })

  it('ingestSegment under a nested layout keeps parent chrome', () => {
    const pageA = createElement('main', null, 'a')
    const pageB = createElement('main', null, 'b')
    flightRouteCache.set('/blog/a', '', htmlDoc(stamp('/', stamp('/blog', pageA))))
    const chrome = flightRouteCache.readChrome('/')

    expect(
      flightRouteCache.ingestSegment(
        createElement('rari-layout-reuse', { 'data-rari-layout-path': '/blog' }, pageB),
        '/blog/b',
        '',
      ),
    ).toBe(true)

    expect(flightRouteCache.readChrome('/')).toBe(chrome)
    expect(flightRouteCache.readLeaf('/blog/b', '')).toEqual(pageB)
  })

  it('exports LayoutRouter components for live cache walk', () => {
    expect(typeof FlightDocument).toBe('function')
    expect(typeof FlightLayoutRouter).toBe('function')
  })
})
