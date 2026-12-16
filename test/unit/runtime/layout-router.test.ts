import type { ReactElement, ReactNode } from 'react'
import {
  FlightDocument,
  FlightLayoutRouter,
  renderFlightLayoutRouter,
} from '@rari/runtime/flight/layout-router'
import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { Component, createElement } from 'react'
import { beforeEach, describe, expect, it } from 'vite-plus/test'
import { castMock } from '../../helpers/mock-cast'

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

class BoundaryStub extends Component<{ readonly errorComponentId: string }> {}

function reuse(path: string, child: ReactNode): ReactElement {
  return createElement('rari-layout-reuse', { 'data-rari-layout-path': path }, child)
}

function errorBoundary(errorComponentId: string, child: ReactNode): ReactElement {
  return createElement(BoundaryStub, { errorComponentId }, child)
}

describe('flightLayoutRouter / FlightDocument', () => {
  beforeEach(() => {
    flightRouteCache.clear()
  })

  it('keeps a nested layout when navigating between its pages', () => {
    const nested = (page: ReactNode) =>
      createElement('section', { id: 'nested' }, stamp('/blog', page))
    flightRouteCache.set('/blog/a', '', htmlDoc(stamp('/', errorBoundary('first', nested('a')))))

    const refresh = reuse('/', errorBoundary('second', reuse('/blog', 'b')))
    expect(flightRouteCache.ingestSegment(refresh, '/blog/b', '')).toBe(true)

    expect(flightRouteCache.readChrome('/')).toMatchObject({
      props: { errorComponentId: 'second', children: { type: 'section', props: { id: 'nested' } } },
    })
    expect(flightRouteCache.isDeepestLayout('/blog', '/blog/b')).toBe(true)
    expect(flightRouteCache.readLeaf('/blog/b', '')).toBe('b')
  })

  it.each([
    ['an element', (nested: ReactNode) => createElement('section', null, nested)],
    ['a fragment', (nested: ReactNode) => [createElement('p', { key: 'title' }), nested]],
  ])('finds a nested layout that arrived late inside %s', (_label, wrap) => {
    const payload: { status: string; value: ReactNode } = { status: 'pending', value: null }
    const lazy = castMock<ReactNode>({ $$typeof: Symbol.for('react.lazy'), _payload: payload })
    flightRouteCache.set('/blog/a', '', htmlDoc(stamp('/', errorBoundary('', lazy))))
    flightRouteCache.settleLayouts('/blog/a', '')
    expect(flightRouteCache.isDeepestLayout('/', '/blog/a')).toBe(true)

    payload.value = wrap(stamp('/blog', 'a'))
    payload.status = 'fulfilled'
    flightRouteCache.settleLayouts('/blog/a', '')

    expect(flightRouteCache.isDeepestLayout('/', '/blog/a')).toBe(false)
    expect(flightRouteCache.readLeaf('/blog/a', '')).toBe('a')
    const refresh = reuse('/', errorBoundary('', reuse('/blog', 'b')))
    expect(flightRouteCache.ingestSegment(refresh, '/blog/b', '')).toBe(true)
    expect(flightRouteCache.readLeaf('/blog/b', '')).toBe('b')
  })

  it('reads a page shell chunk that arrived but was not unpacked yet', () => {
    const payload: { status: string; value: ReactNode } = { status: 'resolved_model', value: null }
    const lazy = castMock<ReactNode>({
      $$typeof: Symbol.for('react.lazy'),
      _payload: payload,
      _init: () => {
        payload.value = createElement('main', null, stamp('/', 'home'))
        payload.status = 'fulfilled'
        return payload.value
      },
    })
    flightRouteCache.set('/', '', htmlDoc(lazy))

    expect(flightRouteCache.readLeaf('/', '')).toBe('home')
    expect(flightRouteCache.ingestSegment(reuse('/', 'about'), '/about', '')).toBe(true)
    expect(flightRouteCache.readLeaf('/about', '')).toBe('about')
  })

  it('refuses a page it cannot show until the late page shell chunk is settled', () => {
    const payload: { status: string; value: ReactNode } = { status: 'pending', value: null }
    const lazy = castMock<ReactNode>({ $$typeof: Symbol.for('react.lazy'), _payload: payload })
    flightRouteCache.set('/', '', htmlDoc(lazy))

    payload.value = createElement('main', null, stamp('/', 'home'))
    payload.status = 'fulfilled'
    expect(flightRouteCache.ingestSegment(reuse('/', 'about'), '/about', '')).toBe(false)

    flightRouteCache.settleLayouts('/', '')
    expect(flightRouteCache.ingestSegment(reuse('/', 'about'), '/about', '')).toBe(true)
    expect(flightRouteCache.readLeaf('/about', '')).toBe('about')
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
    ['/(shop)/cart', '/cart', false],
  ])(
    'before %s pages are cached, the root layout is deepest for %s: %s',
    (layout, pathname, expected) => {
      flightRouteCache.set('/cached', '', htmlDoc(stamp('/', stamp(layout, 'page'))))
      expect(flightRouteCache.isDeepestLayout('/', pathname)).toBe(expected)
    },
  )

  it('matches a cached page to its route group layout', () => {
    flightRouteCache.set('/about', '', htmlDoc(stamp('/', 'about')))
    flightRouteCache.set('/login', '', htmlDoc(stamp('/', stamp('/(auth)', 'login'))))

    expect(flightRouteCache.isDeepestLayout('/', '/login')).toBe(false)
    expect(flightRouteCache.isDeepestLayout('/(auth)', '/login')).toBe(true)
    expect(flightRouteCache.isDeepestLayout('/', '/about')).toBe(true)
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
