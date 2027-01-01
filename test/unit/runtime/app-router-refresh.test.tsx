// @vitest-environment happy-dom
import type { Root } from 'react-dom/client'
import { AppRouterProvider } from '@rari/runtime/flight/app-router-provider'
import { flightRouteCache } from '@rari/runtime/flight/route-cache'
import { RARI_EVENTS } from '@rari/shared/rari-events'
import { emitRariEvent } from '@rari/shared/router-bus'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

function page(text: string) {
  return (
    <html lang="en">
      <head />
      <body>
        <p>{text}</p>
      </body>
    </html>
  )
}

vi.mock('virtual:react-flight-client', () => ({
  createFromFetch: async (response: Promise<Response>) => page(await (await response).text()),
  createFromReadableStream: async (body: ReadableStream) => page(await new Response(body).text()),
}))

describe('refreshing the page', () => {
  let root: Root

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.resolve(new Response('after'))),
    )
    flightRouteCache.clear()
    root = createRoot(document)
    await act(async () => {
      root.render(
        <AppRouterProvider initialPayload={{ element: page('before') }}>{null}</AppRouterProvider>,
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

  it('shows the new page and stops earlier responses from being reused', async () => {
    expect(document.body.textContent).toBe('before')
    const mark = flightRouteCache.currentRevalidationMark()

    await act(async () => {
      emitRariEvent(RARI_EVENTS.appRouterRerender)
      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledOnce()
      })
    })

    await vi.waitFor(() => {
      expect(document.body.textContent).toBe('after')
    })
    expect(flightRouteCache.currentRevalidationMark()).not.toBe(mark)
  })

  async function refreshTo(text: string) {
    vi.mocked(fetch).mockResolvedValue(new Response(text))
    await act(async () => {
      emitRariEvent(RARI_EVENTS.appRouterRerender)
      await new Promise(resolve => {
        setTimeout(resolve, 20)
      })
    })
  }

  it('shows new data that has an old timestamp in it', async () => {
    await refreshTo('{"text":"first","timestamp":1700000000000}')
    await refreshTo('{"text":"second","timestamp":1700000000000}')

    expect(document.body.textContent).toBe('{"text":"second","timestamp":1700000000000}')
  })

  it('goes back to an earlier version after a server action changed the page', async () => {
    await refreshTo('original')
    await act(async () => {
      emitRariEvent(RARI_EVENTS.actionFlightRefresh, { element: page('changed') })
      await new Promise(resolve => {
        setTimeout(resolve, 20)
      })
    })
    expect(document.body.textContent).toBe('changed')

    await refreshTo('original')

    expect(document.body.textContent).toBe('original')
  })

  it('keeps the page mounted by asking for it under the same key', async () => {
    await act(async () => {
      emitRariEvent(RARI_EVENTS.rscInvalidate)
      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledOnce()
      })
    })

    const headers = new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers)
    expect(headers.has('rari-navigation-id')).toBe(false)
  })

  describe('when updates keep failing', () => {
    async function failTwice() {
      const logged = vi.spyOn(console, 'error').mockReturnValue(undefined)
      vi.mocked(fetch).mockRejectedValue(new Error('offline'))
      const reported = vi.fn<(event: Readonly<Event>) => void>()
      window.addEventListener('rari:hmr-failure', reported)
      for (const count of [1, 2]) {
        // oxlint-disable-next-line no-await-in-loop
        await act(async () => {
          emitRariEvent(RARI_EVENTS.appRouterRerender)
          await vi.waitFor(() => {
            expect(logged).toHaveBeenCalledTimes(count)
          })
        })
      }
      window.removeEventListener('rari:hmr-failure', reported)
      return reported
    }

    afterEach(() => {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    })

    it('tells the developer', async () => {
      const reported = await failTwice()
      expect(reported).toHaveBeenCalledTimes(2)
      expect(document.body.textContent).toContain('HMR Update Failed')

      vi.mocked(fetch).mockResolvedValue(new Response('fixed'))
      await act(async () => {
        emitRariEvent(RARI_EVENTS.appRouterRerender)
        await vi.waitFor(() => {
          expect(fetch).toHaveBeenCalledTimes(3)
        })
      })
      await vi.waitFor(() => {
        expect(document.body.textContent).toBe('fixed')
      })
    })

    it('does not show visitors a development message', async () => {
      vi.stubEnv('DEV', false)
      const reported = await failTwice()
      expect(reported).not.toHaveBeenCalled()
      expect(document.body.textContent).toBe('before')
    })
  })
})
