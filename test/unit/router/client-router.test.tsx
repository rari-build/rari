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

describe('navigating with ClientRouter', () => {
  const fetchPage = vi.fn(async (url: string) => Promise.resolve(pageAt(url)))
  let root: Root
  let stopCommitting: () => void

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', fetchPage)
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
