// @vitest-environment happy-dom
import type { Root } from 'react-dom/client'
import { ClientRouter } from '@rari/router/navigation/client-router'
import { navigate } from '@rari/router/navigation/navigate'
import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { RARI_EVENTS } from '@rari/shared/rari-events'
import { emitRariEvent, onRariEvent } from '@rari/shared/router-bus'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

function commitEveryNavigation(): () => void {
  return onRariEvent(RARI_EVENTS.navigate, detail => {
    queueMicrotask(() => {
      emitRariEvent(RARI_EVENTS.navigateCommitted, detail)
    })
  })
}

function pageAt(url: string): Response {
  const response = new Response('page', { headers: { 'x-rari-stale-time': '60' } })
  Object.defineProperty(response, 'url', { value: url })
  return response
}

class FakeTraversal extends Event {
  readonly canIntercept = true
  readonly navigationType = 'traverse'
  readonly destination: { readonly url: string; readonly key: string; readonly sameDocument: true }
  handler: (() => Promise<void>) | undefined

  constructor(path: string) {
    super('navigate')
    const { href } = new URL(path, window.location.href)
    this.destination = { url: href, key: 'earlier', sameDocument: true }
  }

  intercept(options: { readonly handler: () => Promise<void> }) {
    this.handler = options.handler
  }
}

function addNavigationApi(): EventTarget {
  const navigation = Object.assign(new EventTarget(), { currentEntry: { key: 'current' } })
  vi.stubGlobal('navigation', navigation)
  return navigation
}

describe('navigating with ClientRouter', () => {
  const fetchPage = vi.fn(async (url: string) => Promise.resolve(pageAt(url)))
  let root: Root
  let navigation: EventTarget
  let stopCommitting: () => void

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', fetchPage)
    navigation = addNavigationApi()
    fetchPage.mockImplementation(async url => Promise.resolve(pageAt(url)))
    stopCommitting = commitEveryNavigation()
    root = createRoot(document.createElement('div'))
    await act(async () => {
      root.render(<ClientRouter initialRoute="/">content</ClientRouter>)
      await Promise.resolve()
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
      await Promise.resolve()
    })
    stopCommitting()
    vi.unstubAllGlobals()
  })

  async function visit(...paths: readonly string[]) {
    for (const path of paths) await act(async () => navigate(path))
  }

  function fetchesOf(path: string): number {
    return fetchPage.mock.calls.filter(([url]) => new URL(url).pathname === path).length
  }

  function click(href: string) {
    const link = document.createElement('a')
    link.setAttribute('href', href)
    document.body.append(link)
    link.click()
    link.remove()
  }

  function historyKey(): unknown {
    const state: unknown = window.history.state
    return typeof state === 'object' && state != null && 'key' in state ? state.key : undefined
  }

  it('keeps its history entry when a link goes to a section of the page', async () => {
    await visit('/sections')
    window.history.replaceState({ key: 'kept' }, '', '/sections')
    click('#answer')
    expect(window.location.href).toMatch(/\/sections#answer$/)
    expect(historyKey()).toBe('kept')
  })

  it('goes to and from a section of the current page without fetching it', async () => {
    window.history.replaceState(null, '', '/same-page')
    await visit('/same-page')
    fetchPage.mockClear()

    await visit('/same-page#answer')
    expect(window.location.hash).toBe('#answer')
    navigation.dispatchEvent(new Event('currententrychange'))
    await visit('/same-page')
    expect(window.location.hash).toBe('')
    expect(fetchPage).not.toHaveBeenCalled()
  })

  function goBackTo(path: string) {
    const event = new FakeTraversal(path)
    navigation.dispatchEvent(event)
    window.history.replaceState(null, '', path)
    void event.handler?.()
  }

  it('fetches the page when only a trailing slash in the search differs', async () => {
    window.history.replaceState(null, '', '/find?q=docs')
    await visit('/find?q=docs')
    fetchPage.mockClear()

    await act(async () => {
      goBackTo('/find?q=docs/')
      await Promise.resolve()
    })
    expect(fetchPage.mock.calls.map(([url]) => new URL(url).search)).toEqual(['?q=docs/'])
  })

  it('drops a page that is still loading when going back to a section', async () => {
    window.history.replaceState(null, '', '/reading')
    await visit('/reading')
    const held = Promise.withResolvers<Response>()
    fetchPage.mockImplementation(async () => held.promise)
    const shown = vi.fn<(detail: unknown) => void>()
    const stopWatching = onRariEvent(RARI_EVENTS.navigate, shown)

    const slow = navigate('/slow')
    await vi.waitFor(() => {
      expect(fetchesOf('/slow')).toBe(1)
    })
    goBackTo('/reading')
    held.resolve(pageAt(`${window.location.origin}/slow`))
    await act(async () => slow)

    expect(shown).not.toHaveBeenCalled()
    stopWatching()
  })

  it('drops a page that is still rendering when going back to a section', async () => {
    window.history.replaceState(null, '', '/reading-on')
    await visit('/reading-on')
    stopCommitting()
    const rendering: unknown[] = []
    const started: unknown[] = []
    const stopWatching = [
      onRariEvent(RARI_EVENTS.navigate, detail => {
        rendering.push(detail)
      }),
      onRariEvent(RARI_EVENTS.navigationStart, detail => {
        started.push(detail)
      }),
    ]

    const slow = navigate('/rendering')
    await vi.waitFor(() => {
      expect(rendering).toHaveLength(1)
    })
    goBackTo('/reading-on')

    expect(started).toHaveLength(2)
    expect(started[1]).toMatchObject({ targetPath: '/reading-on' })
    await act(async () => slow)
    for (const stop of stopWatching) stop()
  })

  it('replaces the entry when leaving a section with replace', async () => {
    await visit('/replaced')
    window.history.replaceState(null, '', '/replaced#answer')
    const entries = window.history.length
    await act(async () => navigate('/replaced', { replace: true }))
    expect(window.location.hash).toBe('')
    expect(window.history.length).toBe(entries)
  })

  it('waits for the section to render after moving to another page', async () => {
    const goTo = vi.spyOn(window.location, 'replace').mockImplementation(() => {})
    stopCommitting()
    stopCommitting = onRariEvent(RARI_EVENTS.navigate, detail => {
      window.history.replaceState(null, '', '/late#answer')
      queueMicrotask(() => {
        emitRariEvent(RARI_EVENTS.navigateCommitted, detail)
      })
    })
    await visit('/late#answer')
    await new Promise(resolve => {
      setTimeout(resolve, 80)
    })
    expect(goTo).not.toHaveBeenCalled()

    const section = document.createElement('p')
    section.id = 'answer'
    document.body.append(section)
    await vi.waitFor(() => {
      expect(goTo).toHaveBeenCalledWith(expect.stringMatching(/\/late#answer$/))
    })
    section.remove()
    goTo.mockRestore()
  })

  it('leaves a newer section alone when the page has just arrived', async () => {
    const section = document.createElement('p')
    section.id = 'first'
    document.body.append(section)
    const goTo = vi.spyOn(window.location, 'replace').mockImplementation(() => {})
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame))

    await visit('/arrived#first')
    window.history.replaceState(null, '', '/arrived#second')
    for (const frame of frames) frame(0)

    expect(frames.length).toBeGreaterThan(0)
    expect(goTo).not.toHaveBeenCalled()
    section.remove()
    goTo.mockRestore()
  })

  it('stops waiting for a section once the visitor leaves', async () => {
    const goTo = vi.spyOn(window.location, 'replace').mockImplementation(() => {})
    await visit('/left#answer')
    window.history.replaceState(null, '', '/somewhere-else')
    const section = document.createElement('p')
    section.id = 'answer'
    document.body.append(section)
    await new Promise(resolve => {
      setTimeout(resolve, 150)
    })
    expect(goTo).not.toHaveBeenCalled()
    section.remove()
    goTo.mockRestore()
  })

  it('reuses a page that the browser may keep', async () => {
    await visit('/a', '/b', '/a')
    expect([fetchesOf('/a'), fetchesOf('/b')]).toEqual([1, 1])
  })

  it('fetches the page again once its response may not be reused', async () => {
    await visit('/a', '/b')
    flightRouteCache.forgetReusableResponses()
    await visit('/a')
    expect(fetchesOf('/a')).toBe(2)
  })
})
