'use client'

import type { ReactNode } from 'react'
import type { NavigationError } from './error-handler'
import type { NavigationOptions } from './types'
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { flightRouteCache, navigationRouterState } from '@/runtime/flight/route-cache'
import { RARI_EVENTS } from '@/shared/rari-events'
import { emitRariEvent, onRariEvent } from '@/shared/router-bus'
import { normalizePath, normalizeRoute } from '@/shared/utils/path'
import { isAbortError, isHistoryState, isRecord } from '@/shared/utils/type-guards'
import { debounce } from './debounce'
import { NavigationErrorHandler } from './error-handler'
import { followFragment, hasFragmentTarget } from './fragment'
import { extractPathname, isExternalUrl } from './match'
import { deregisterNavigate, registerNavigate } from './navigate'
import { ReusableResponses } from './reusable-responses'
import { StatePreserver } from './state-preserver'

function isNavigateCommittedDetail(detail: unknown): detail is { readonly navigationId: number } {
  return isRecord(detail) && typeof detail.navigationId === 'number'
}

function isNavigateErrorDetail(
  detail: unknown,
): detail is { readonly navigationId: number; readonly error: unknown } {
  return isRecord(detail) && typeof detail.navigationId === 'number' && 'error' in detail
}

function applyMetadataFromRscResponse(response: Response): void {
  const encoded = response.headers.get('x-rari-metadata')
  if (encoded == null || encoded === '') return

  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(encoded))
    if (!isRecord(parsed)) return

    if (typeof parsed.title === 'string' && parsed.title !== '') {
      document.title = parsed.title
    }

    if (typeof parsed.description === 'string' && parsed.description !== '') {
      let metaDesc = document.querySelector('meta[name="description"]')
      if (!metaDesc) {
        metaDesc = document.createElement('meta')
        metaDesc.setAttribute('name', 'description')
        document.head.appendChild(metaDesc)
      }
      metaDesc.setAttribute('content', parsed.description)
    }
  } catch {
    // Ignore malformed metadata headers; Flight head injection remains the primary path.
  }
}

async function waitForNavigationSettlement(
  navigationId: number,
  signal: AbortSignal,
): Promise<'committed' | { readonly error: unknown }> {
  if (signal.aborted) {
    return { error: new DOMException('Aborted', 'AbortError') }
  }

  return new Promise(resolve => {
    const unsubscribers: Array<() => void> = []

    function cleanup() {
      for (const unsubscribe of unsubscribers) unsubscribe()
      signal.removeEventListener('abort', onAbort)
    }

    function onCommitted(detail: unknown) {
      if (!isNavigateCommittedDetail(detail) || detail.navigationId !== navigationId) return
      cleanup()
      resolve('committed')
    }

    function onError(detail: unknown) {
      if (!isNavigateErrorDetail(detail) || detail.navigationId !== navigationId) return
      cleanup()
      resolve({ error: detail.error })
    }

    function onAbort() {
      cleanup()
      resolve({ error: new DOMException('Aborted', 'AbortError') })
    }

    unsubscribers.push(
      onRariEvent(RARI_EVENTS.navigateCommitted, onCommitted),
      onRariEvent(RARI_EVENTS.navigateError, onError),
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function currentUrl(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`
}

export interface ClientRouterProps {
  readonly children: ReactNode
  readonly initialRoute: string
}

interface NavigationState {
  currentRoute: string
  navigationId: number
  error: NavigationError | null
}

interface PendingNavigation {
  targetPath: string
  navigationId: number
  promise: Promise<void>
  abortController: AbortController
  bodyHandedOff: boolean
}

interface HistoryState {
  route: string
  navigationId: number
  scrollPosition?: { x: number; y: number }
  timestamp: number
  key: string
}

export function ClientRouter({ children, initialRoute }: ClientRouterProps): ReactNode {
  const [navigationState, setNavigationState] = useState<NavigationState>(() => ({
    currentRoute:
      typeof window !== 'undefined'
        ? `${window.location.pathname}${window.location.search}`
        : normalizePath(initialRoute),
    navigationId: 0,
    error: null,
  }))

  const abortControllerRef = useRef<AbortController | null>(null)
  const isMountedRef = useRef(true)
  const currentRouteRef = useRef<string>(
    typeof window !== 'undefined'
      ? `${window.location.pathname}${window.location.search}`
      : normalizePath(initialRoute),
  )
  const committedUrlRef = useRef<string>(
    typeof window !== 'undefined'
      ? `${window.location.pathname}${window.location.search}${window.location.hash}`
      : normalizePath(initialRoute),
  )
  const navigationIdCounterRef = useRef<number>(0)

  const errorHandlerRef = useRef<NavigationErrorHandler>(
    new NavigationErrorHandler({
      onError: error => {
        console.error('[rari] Router: Navigation error:', error)
      },
    }),
  )

  const pendingNavigationsRef = useRef<Map<string, PendingNavigation>>(new Map())

  const statePreserverRef = useRef<StatePreserver>(
    new StatePreserver({
      maxHistorySize: 50,
    }),
  )

  const reusableResponsesRef = useRef(new ReusableResponses())

  const NAVIGATION_DEBOUNCE_MS = 50
  const NAVIGATION_MAX_WAIT_MS = 200

  const generateHistoryKey = (): string => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }

    return `hk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`
  }

  const cancelNavigation = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
  }

  const cancelAllPendingNavigations = () => {
    for (const [, pending] of pendingNavigationsRef.current.entries()) {
      if (pending.bodyHandedOff) {
        emitRariEvent(RARI_EVENTS.navigateError, {
          navigationId: pending.navigationId,
          error: new DOMException('Aborted', 'AbortError'),
        })
      } else {
        pending.abortController.abort()
      }
    }

    pendingNavigationsRef.current.clear()
  }

  const supersedePendingNavigations = (targetPath: string): number => {
    cancelAllPendingNavigations()
    cancelNavigation()
    navigationIdCounterRef.current += 1
    const navigationId = navigationIdCounterRef.current
    emitRariEvent(RARI_EVENTS.navigationStart, { navigationId, targetPath })
    return navigationId
  }

  const cleanupAbortedNavigation = (pendingPath: string, navigationId: number) => {
    pendingNavigationsRef.current.delete(pendingPath)

    if (isMountedRef.current && navigationState.navigationId === navigationId) {
      setNavigationState(prev => ({
        ...prev,
      }))
    }
  }

  const handleSameRouteNavigation = (
    hash: string,
    options: Readonly<{ replace?: boolean }> = {},
  ) => {
    if (hash) {
      followFragment(hash, options)
    } else {
      const nextUrl = `${window.location.pathname}${window.location.search}`
      if (window.location.hash) {
        if (options.replace) window.history.replaceState(window.history.state, '', nextUrl)
        else window.history.pushState(window.history.state, '', nextUrl)
      }
    }

    committedUrlRef.current = currentUrl()
  }

  const handleScrollAfterNavigation = (
    actualTargetPath: string,
    hash: string,
    options: NavigationOptions,
  ) => {
    if (options.historyKey != null && options.historyKey !== '') {
      requestAnimationFrame(() => {
        statePreserverRef.current.restoreState(actualTargetPath)
      })
    } else if (hash) {
      const settledUrl = currentUrl()
      requestAnimationFrame(() => {
        const scrollToHash = (attempts = 0) => {
          if (currentUrl() !== settledUrl) return
          if (hasFragmentTarget(hash)) followFragment(hash, { replace: true })
          else if (attempts < 10) setTimeout(scrollToHash, 50, attempts + 1)
        }
        scrollToHash()
      })
    }
  }

  const completeNavigation = (
    actualTargetPath: string,
    hash: string,
    options: NavigationOptions,
    navigationId: number,
    settledUrl: string,
  ) => {
    if (!isMountedRef.current) return

    if (navigationIdCounterRef.current !== navigationId) return

    currentRouteRef.current = actualTargetPath
    committedUrlRef.current = settledUrl

    setNavigationState(prev => ({
      ...prev,
      currentRoute: actualTargetPath,
      navigationId,
      error: null,
    }))

    handleScrollAfterNavigation(actualTargetPath, hash, options)
  }

  const handleNavigationError = (
    error: unknown,
    targetPath: string,
    navigationId: number,
    fromRoute: string,
    options: { readonly emitEvent?: boolean } = {},
  ) => {
    if (isAbortError(error)) {
      cleanupAbortedNavigation(targetPath, navigationId)
      return
    }

    const navError = errorHandlerRef.current.handleError(error, targetPath)

    if (isMountedRef.current) {
      setNavigationState(prev => ({
        ...prev,
        error: navError,
      }))
      window.history.replaceState(window.history.state, '', fromRoute)
    }

    pendingNavigationsRef.current.delete(targetPath)

    if (options.emitEvent !== false) {
      emitRariEvent(RARI_EVENTS.navigateError, {
        from: fromRoute,
        to: targetPath,
        error: navError,
        navigationId,
      })
    }
  }

  const navigate = async (href: string, options: NavigationOptions = {}) => {
    if (!href || typeof href !== 'string') return

    const [pathWithoutHash, hash] = href.includes('#') ? href.split('#') : [href, '']
    const targetPath = normalizeRoute(pathWithoutHash)

    if (targetPath === currentRouteRef.current) {
      handleSameRouteNavigation(hash, { replace: options.replace === true })
      return
    }

    const existingPending = pendingNavigationsRef.current.get(targetPath)
    if (existingPending) return existingPending.promise

    const navigationId = supersedePendingNavigations(targetPath)
    const abortController = new AbortController()
    abortControllerRef.current = abortController

    const navigationPromise = (async () => {
      const fromRoute = committedUrlRef.current
      try {
        if (options.historyKey == null || options.historyKey === '')
          statePreserverRef.current.captureState(currentRouteRef.current)

        const historyKey =
          options.historyKey != null && options.historyKey !== ''
            ? options.historyKey
            : generateHistoryKey()

        const fetchUrl = window.location.origin + targetPath

        const historyState: HistoryState = {
          route: targetPath,
          navigationId,
          scrollPosition: { x: window.scrollX, y: window.scrollY },
          timestamp: Date.now(),
          key: historyKey,
        }

        const { response, url, revalidationMark } = await reusableResponsesRef.current.findOrFetch(
          () => `${targetPath} ${navigationRouterState() ?? ''}`,
          () => flightRouteCache.currentRevalidationMark(),
          async () => {
            const routerState = navigationRouterState()
            return fetch(fetchUrl, {
              headers: {
                'Accept': 'text/x-component',
                'rari-navigation-id': String(navigationId),
                ...(routerState == null ? {} : { 'rari-router-state': routerState }),
              },
              cache: 'no-store',
              signal: abortController.signal,
            })
          },
        )

        if (!response.ok && response.status !== 404) {
          handleNavigationError(
            new Error(`Failed to fetch: ${response.status}`),
            targetPath,
            navigationId,
            fromRoute,
          )
          return
        }

        if (abortController.signal.aborted) {
          cleanupAbortedNavigation(targetPath, navigationId)
          return
        }

        const finalUrl = new URL(url)
        const pathname = finalUrl.pathname
        const routeIdentity = `${finalUrl.pathname}${finalUrl.search}`
        const settledHistoryState: HistoryState = {
          ...historyState,
          route: routeIdentity,
        }
        const settledUrl = `${routeIdentity}${hash ? `#${hash}` : ''}`

        if (navigationIdCounterRef.current !== navigationId) return

        const settlement = waitForNavigationSettlement(navigationId, abortController.signal)

        const pending = pendingNavigationsRef.current.get(targetPath)
        if (pending != null) pending.bodyHandedOff = true
        if (abortControllerRef.current === abortController) abortControllerRef.current = null

        emitRariEvent(RARI_EVENTS.navigate, {
          from: new URL(fromRoute, window.location.origin).pathname,
          to: pathname,
          navigationId,
          options,
          abortSignal: abortController.signal,
          rscResponse: response,
          revalidationMark,
          pendingHistory: {
            url: settledUrl,
            state: settledHistoryState,
            replace: options.replace === true,
          },
        })

        if (navigationIdCounterRef.current !== navigationId) {
          emitRariEvent(RARI_EVENTS.navigateError, {
            navigationId,
            error: new DOMException('Aborted', 'AbortError'),
          })
          return
        }

        const settlementResult = await settlement
        if (navigationIdCounterRef.current !== navigationId) return

        if (settlementResult !== 'committed') {
          handleNavigationError(settlementResult.error, targetPath, navigationId, fromRoute, {
            emitEvent: false,
          })
          return
        }

        completeNavigation(routeIdentity, hash, options, navigationId, settledUrl)
        applyMetadataFromRscResponse(response)

        pendingNavigationsRef.current.delete(targetPath)
      } catch (error) {
        handleNavigationError(error, targetPath, navigationId, fromRoute)
      }
    })()

    pendingNavigationsRef.current.set(targetPath, {
      targetPath,
      navigationId,
      promise: navigationPromise,
      abortController,
      bodyHandedOff: false,
    })

    return navigationPromise
  }

  const navigateRef = useRef<typeof navigate | null>(navigate)

  useLayoutEffect(() => {
    navigateRef.current = navigate

    return () => {
      navigateRef.current = null
    }
  })

  const debouncedNavigateRef = useRef<ReturnType<typeof debounce> | null>(null)

  useLayoutEffect(() => {
    if (debouncedNavigateRef.current != null) return
    debouncedNavigateRef.current = debounce(
      (pathname: string, options: NavigationOptions) => {
        void navigateRef.current?.(pathname, options)
      },
      NAVIGATION_DEBOUNCE_MS,
      {
        leading: true,
        trailing: true,
        maxWait: NAVIGATION_MAX_WAIT_MS,
      },
    )
  }, [])

  const handleLinkClick = (event: MouseEvent) => {
    if (event.button !== 0) return

    if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return

    let target: Element | null = event.target instanceof Element ? event.target : null
    while (target && !(target instanceof HTMLAnchorElement)) target = target.parentElement

    if (!(target instanceof HTMLAnchorElement)) return

    const anchor = target

    if (anchor.target && anchor.target !== '_self') return

    if (anchor.hasAttribute('download')) return

    const href = anchor.getAttribute('href')
    if (href == null || href === '') return

    if (isExternalUrl(href)) return

    if (href.startsWith('#')) {
      event.preventDefault()
      followFragment(href.slice(1))
      committedUrlRef.current = currentUrl()

      return
    }

    event.preventDefault()

    const pathname = extractPathname(href)

    debouncedNavigateRef.current?.(pathname, { replace: false })
  }

  const handlePopState = useEffectEvent((event: PopStateEvent) => {
    const href = currentUrl()
    const route = normalizeRoute(`${window.location.pathname}${window.location.search}`)
    const historyState = isHistoryState(event.state) ? event.state : null

    if (route === normalizeRoute(currentRouteRef.current)) {
      const movedThroughHistory = historyState != null
      if (movedThroughHistory && pendingNavigationsRef.current.size > 0) {
        supersedePendingNavigations(route)
        emitRariEvent(RARI_EVENTS.restoreRoute)
      }
      committedUrlRef.current = href
      return
    }

    if (navigateRef.current) {
      void navigateRef.current(href, {
        replace: true,
        scroll: false,
        historyKey: historyState?.key,
      })
    }
  })

  useEffect(() => {
    const currentHistoryState = isHistoryState(window.history.state) ? window.history.state : null

    if (currentHistoryState?.key == null || currentHistoryState.key === '') {
      const initialHistoryState: HistoryState = {
        route: `${window.location.pathname}${window.location.search}`,
        navigationId: 0,
        scrollPosition: { x: window.scrollX, y: window.scrollY },
        timestamp: Date.now(),
        key: generateHistoryKey(),
      }

      window.history.replaceState(
        initialHistoryState,
        '',
        window.location.pathname + window.location.search + window.location.hash,
      )
    }
  }, [initialRoute])

  const handlePageHide = (event: PageTransitionEvent) => {
    if (event.persisted) {
      const currentPath = window.location.pathname
      statePreserverRef.current.captureState(currentPath)
    }
  }

  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      const currentPath = window.location.pathname
      const historyState = isHistoryState(window.history.state) ? window.history.state : null

      requestAnimationFrame(() => {
        statePreserverRef.current.restoreState(currentPath)

        if (historyState?.scrollPosition)
          window.scrollTo(historyState.scrollPosition.x, historyState.scrollPosition.y)
      })
    }
  }

  useEffect(() => {
    document.addEventListener('click', handleLinkClick)
    window.addEventListener('popstate', handlePopState)
    window.addEventListener('pagehide', handlePageHide)
    window.addEventListener('pageshow', handlePageShow)

    return () => {
      document.removeEventListener('click', handleLinkClick)
      window.removeEventListener('popstate', handlePopState)
      window.removeEventListener('pagehide', handlePageHide)
      window.removeEventListener('pageshow', handlePageShow)
    }
  }, [])

  useEffect(() => {
    isMountedRef.current = true

    registerNavigate(async (href, options) => {
      return navigateRef.current?.(href, options) ?? Promise.resolve()
    })

    return () => {
      isMountedRef.current = false

      deregisterNavigate()
      cancelNavigation()
      cancelAllPendingNavigations()

      debouncedNavigateRef.current?.cancel()
    }
  }, [])

  return children
}
