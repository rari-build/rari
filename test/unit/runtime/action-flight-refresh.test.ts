import type { ActionFlightRefreshDetail } from '@rari/runtime/actions/flight-refresh'
import { scheduleActionFlightRefresh } from '@rari/runtime/actions/flight-refresh'
import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { castMock } from '../../helpers/mock-cast'

const refreshElement = createElement('div', null, 'refresh')

describe('action-flight-refresh', () => {
  beforeEach(() => {
    vi.stubGlobal('dispatchEvent', vi.fn())
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('skips refresh when the action result is a redirect', () => {
    const response = new Response('', {
      headers: {
        'x-action-revalidated': '2',
        'x-action-revalidated-path': '/actions',
      },
    })

    scheduleActionFlightRefresh(response, { f: refreshElement }, { redirect: '/elsewhere' })

    expect(globalThis.dispatchEvent).not.toHaveBeenCalled()
  })

  it('marks cached routes stale when the action revalidated but sent no refresh', () => {
    flightRouteCache.clear()
    const response = new Response('', { headers: { 'x-action-revalidated': '1' } })

    scheduleActionFlightRefresh(response, {}, undefined)

    expect(globalThis.dispatchEvent).not.toHaveBeenCalled()
    expect(flightRouteCache.hasPendingRevalidation()).toBe(true)
    flightRouteCache.clear()
  })

  it('refreshes after an action that returns an object', async () => {
    const response = new Response('', {
      headers: {
        'x-action-revalidated': '1',
        'x-action-revalidated-path': '/actions',
      },
    })

    scheduleActionFlightRefresh(response, { f: refreshElement }, { success: true })

    await vi.waitFor(() => {
      expect(globalThis.dispatchEvent).toHaveBeenCalled()
    })
  })

  it('does not refresh when the server did not revalidate', async () => {
    scheduleActionFlightRefresh(new Response(''), { f: refreshElement }, undefined)

    await new Promise(resolve => {
      setTimeout(resolve, 10)
    })
    expect(globalThis.dispatchEvent).not.toHaveBeenCalled()
  })

  it('dispatches action flight refresh for unstructured action results', async () => {
    const response = new Response('', {
      headers: {
        'x-action-revalidated': '2',
        'x-action-revalidated-path': '/actions',
      },
    })

    scheduleActionFlightRefresh(response, { f: refreshElement }, undefined)

    await vi.waitFor(() => {
      expect(globalThis.dispatchEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'rari:action-flight-refresh',
          detail: {
            element: refreshElement,
            revalidationKind: 2,
            revalidatedPath: '/actions',
          },
        }),
      )
    })
  })

  it('dispatches unresolved Flight thenables as refresh roots', async () => {
    const thenable: PromiseLike<unknown> = {
      // oxlint-disable-next-line unicorn/no-thenable fixture models a Flight thenable payload
      async then(onFulfilled) {
        return Promise.resolve(onFulfilled?.(refreshElement)).then(onFulfilled)
      },
    }
    const response = new Response('', {
      headers: {
        'x-action-revalidated': '2',
        'x-action-revalidated-path': '/actions',
      },
    })

    scheduleActionFlightRefresh(response, { f: thenable }, undefined)

    await vi.waitFor(() => {
      expect(globalThis.dispatchEvent).toHaveBeenCalled()
    })

    const event = vi.mocked(globalThis.dispatchEvent).mock.calls[0]?.[0]
    expect(event).toBeInstanceOf(CustomEvent)
    const refreshEvent = castMock<CustomEvent<ActionFlightRefreshDetail>>(event)
    expect(refreshEvent.type).toBe('rari:action-flight-refresh')
    expect(refreshEvent.detail.element).toBe(thenable)
    expect(refreshEvent.detail.revalidationKind).toBe(2)
  })
})
