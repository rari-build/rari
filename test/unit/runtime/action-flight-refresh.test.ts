import type { ActionFlightRefreshDetail } from '@rari/runtime/actions/flight-refresh'
import { scheduleActionFlightRefresh } from '@rari/runtime/actions/flight-refresh'
import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { RARI_EVENTS } from '@rari/shared/rari-events'
import { onRariEvent } from '@rari/shared/router-bus'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { castMock } from '../../helpers/mock-cast'

const refreshElement = createElement('div', null, 'refresh')

describe('action-flight-refresh', () => {
  const refreshes: ActionFlightRefreshDetail[] = []
  let unsubscribe = () => {}

  beforeEach(() => {
    unsubscribe = onRariEvent(RARI_EVENTS.actionFlightRefresh, detail => {
      refreshes.push(castMock<ActionFlightRefreshDetail>(detail))
    })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
  })

  afterEach(() => {
    unsubscribe()
    refreshes.length = 0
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

    expect(refreshes).toHaveLength(0)
  })

  it('marks cached routes stale when the action revalidated but sent no refresh', () => {
    flightRouteCache.clear()
    const response = new Response('', { headers: { 'x-action-revalidated': '1' } })

    scheduleActionFlightRefresh(response, {}, undefined)

    expect(refreshes).toHaveLength(0)
    expect(flightRouteCache.hasPendingRevalidation()).toBe(true)
    flightRouteCache.clear()
  })

  it('stops earlier responses from being reused before the action returns', () => {
    const before = flightRouteCache.currentRevalidationMark()
    vi.stubGlobal('requestAnimationFrame', () => 0)
    const response = new Response('', { headers: { 'x-action-revalidated': '1' } })

    scheduleActionFlightRefresh(response, { f: refreshElement }, undefined)

    expect(refreshes).toHaveLength(0)
    expect(flightRouteCache.currentRevalidationMark()).not.toBe(before)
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
      expect(refreshes).toHaveLength(1)
    })
  })

  it('does not refresh when the server did not revalidate', async () => {
    scheduleActionFlightRefresh(new Response(''), { f: refreshElement }, undefined)

    await new Promise(resolve => {
      setTimeout(resolve, 10)
    })
    expect(refreshes).toHaveLength(0)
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
      expect(refreshes).toEqual([
        {
          element: refreshElement,
          revalidationKind: 2,
          revalidatedPath: '/actions',
        },
      ])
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
      expect(refreshes).toHaveLength(1)
    })

    expect(refreshes[0]?.element).toBe(thenable)
    expect(refreshes[0]?.revalidationKind).toBe(2)
  })
})
