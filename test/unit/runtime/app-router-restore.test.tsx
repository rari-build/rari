// @vitest-environment happy-dom
import type { Root } from 'react-dom/client'
import { AppRouterProvider } from '@rari/runtime/flight/app-router-provider'
import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { RARI_EVENTS } from '@rari/shared/rari-events'
import { emitRariEvent, onRariEvent } from '@rari/shared/router-bus'
import { act, use, useEffect, useLayoutEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const slow = Promise.withResolvers<string>()
const replaced = Promise.withResolvers<string>()
const lateRoot = Promise.withResolvers<undefined>()

function SlowText({ text }: Readonly<{ text: Promise<string> }>) {
  return use(text)
}

let arrive = () => {}

function AbandonedOnArrival() {
  const [arriving, setArriving] = useState(false)
  useEffect(() => {
    arrive = () => {
      setArriving(true)
    }
  }, [])
  useLayoutEffect(() => {
    if (!arriving) return
    window.history.replaceState(null, '', '/reading')
    emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 2, targetPath: '/reading' })
    emitRariEvent(RARI_EVENTS.restoreRoute)
  }, [arriving])
  return 'abandoned'
}

function content(text: string) {
  if (text === 'abandoned') return <AbandonedOnArrival />
  if (text === 'slow') return <SlowText text={slow.promise} />
  if (text === 'replaced') return <SlowText text={replaced.promise} />
  return text
}

function page(text: string) {
  return (
    <html lang="en">
      <head />
      <body>
        <p>{content(text)}</p>
      </body>
    </html>
  )
}

vi.mock('virtual:react-flight-client', () => ({
  createFromFetch: async (response: Promise<Response>) => {
    const text = await (await response).text()
    if (text === 'late') await lateRoot.promise
    return page(text)
  },
}))

describe('restoring the page', () => {
  let root: Root

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.history.replaceState(null, '', '/reading')
    flightRouteCache.clear()
    root = createRoot(document)
    await act(async () => {
      root.render(
        <AppRouterProvider initialPayload={{ element: page('reading') }}>{null}</AppRouterProvider>,
      )
      await Promise.resolve()
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
      await Promise.resolve()
    })
    flightRouteCache.clear()
    vi.unstubAllGlobals()
  })

  it('keeps an abandoned page that arrives late out of the cache', async () => {
    const shell = flightRouteCache.getShell()
    await act(async () => {
      emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 1, targetPath: '/late' })
      emitRariEvent(RARI_EVENTS.navigate, {
        from: '/reading',
        to: '/late',
        navigationId: 1,
        options: {},
        rscResponse: new Response('late'),
        pendingHistory: { url: '/late', state: {} },
      })
      await new Promise(resolve => {
        setTimeout(resolve, 20)
      })
    })

    await act(async () => {
      emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 2, targetPath: '/reading' })
      emitRariEvent(RARI_EVENTS.restoreRoute)
      lateRoot.resolve(undefined)
      await new Promise(resolve => {
        setTimeout(resolve, 20)
      })
    })

    expect(flightRouteCache.hasRoute('/late', '')).toBe(false)
    expect(flightRouteCache.getShell()).toBe(shell)
    expect(document.body.textContent).toBe('reading')
  })

  it('keeps a page out of the cache when it is abandoned as it appears', async () => {
    const shell = flightRouteCache.getShell()
    const pushState = window.history.pushState.bind(window.history)
    const settle = vi.spyOn(window.history, 'pushState').mockImplementation((...entry) => {
      pushState(...entry)
      arrive()
    })
    await act(async () => {
      emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 1, targetPath: '/abandoned' })
      emitRariEvent(RARI_EVENTS.navigate, {
        from: '/reading',
        to: '/abandoned',
        navigationId: 1,
        options: {},
        rscResponse: new Response('abandoned'),
        pendingHistory: { url: '/abandoned', state: {} },
      })
      await new Promise(resolve => {
        setTimeout(resolve, 20)
      })
    })

    expect(document.body.textContent).toBe('reading')
    expect(settle).toHaveBeenCalledOnce()
    expect(flightRouteCache.hasRoute('/abandoned', '')).toBe(false)
    expect(flightRouteCache.getShell()).toBe(shell)
    settle.mockRestore()
  })

  it('says when the restored page is back', async () => {
    const committed = vi.fn<(detail: unknown) => void>()
    const stopWatching = onRariEvent(RARI_EVENTS.navigateCommitted, committed)
    await act(async () => {
      const detail = { navigationId: 1, targetPath: '/reading' }
      emitRariEvent(RARI_EVENTS.navigationStart, detail)
      emitRariEvent(RARI_EVENTS.restoreRoute, detail)
      await Promise.resolve()
    })
    expect(committed).toHaveBeenCalledExactlyOnceWith({ navigationId: 1 })
    stopWatching()
  })

  it('goes back past a page that another one replaced before it appeared', async () => {
    const shell = flightRouteCache.getShell()
    await act(async () => {
      emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 1, targetPath: '/replaced' })
      emitRariEvent(RARI_EVENTS.navigate, {
        from: '/reading',
        to: '/replaced',
        navigationId: 1,
        options: {},
        rscResponse: new Response('replaced'),
        pendingHistory: { url: '/replaced', state: {} },
      })
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe('/replaced')
      })
    })
    await act(async () => {
      emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 2, targetPath: '/next' })
      replaced.resolve('replaced page')
      await replaced.promise
    })
    expect(document.body.textContent).toBe('replaced page')

    await act(async () => {
      window.history.replaceState(null, '', '/reading')
      emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 3, targetPath: '/reading' })
      emitRariEvent(RARI_EVENTS.restoreRoute)
      await Promise.resolve()
    })

    expect(document.body.textContent).toBe('reading')
    expect(flightRouteCache.getShell()).toBe(shell)
  })

  it('never shows an abandoned page that React was still rendering', async () => {
    const committed = vi.fn<(detail: unknown) => void>()
    const stopWatching = onRariEvent(RARI_EVENTS.navigateCommitted, committed)
    await act(async () => {
      emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 1, targetPath: '/slow' })
      emitRariEvent(RARI_EVENTS.navigate, {
        from: '/reading',
        to: '/slow',
        navigationId: 1,
        options: {},
        rscResponse: new Response('slow'),
        pendingHistory: { url: '/slow', state: {} },
      })
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe('/slow')
      })
    })
    expect(document.body.textContent).toBe('reading')

    await act(async () => {
      window.history.replaceState(null, '', '/reading')
      emitRariEvent(RARI_EVENTS.navigationStart, { navigationId: 2, targetPath: '/reading' })
      emitRariEvent(RARI_EVENTS.restoreRoute)
      await Promise.resolve()
    })
    await act(async () => {
      slow.resolve('slow page')
      await slow.promise
    })

    expect(document.body.textContent).toBe('reading')
    expect(committed).not.toHaveBeenCalled()
    stopWatching()
  })
})
