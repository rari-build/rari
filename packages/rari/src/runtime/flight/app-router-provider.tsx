'use client'

import type { ReactNode } from 'react'
import type { HmrFailure } from '../boundaries/hmr-failure-banner'
import type { PendingLeafEviction } from './apply-flight-patch'
import type { PendingLoadingLeaf } from './pending-loading'
import type { PendingScrollToTop } from './pending-scroll'
import type { FlightContent } from './react-helpers'
import type { FlightRouteCacheSnapshot } from './route-cache'
import type { NavigationOptions } from '@/router/navigation/types'
import {
  isValidElement,
  startTransition,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createFromFetch, createFromReadableStream } from 'virtual:react-flight-client'
import { syncNavigationTransitionFromWindow } from '@/router/navigation/navigation-transition-store'
import { captureIndexedFormData, restoreIndexedFormData } from '@/shared/form-state'
import { RARI_EVENTS } from '@/shared/rari-events'
import { emitRariEvent, onRariEvent } from '@/shared/router-bus'
import {
  errorMessage,
  isAbortError,
  isError,
  isFlightThenable,
  isRecord,
  toError,
} from '@/shared/utils/type-guards'
import { ActionDidRevalidateStaticAndDynamic } from '../actions/revalidation-kind'
import { HmrFailureBanner } from '../boundaries/hmr-failure-banner'
import { clientComponentsSettled } from '../shared/get-client-component'
import { applyActionFlightPatch, applySoftNavFlightPatch } from './apply-flight-patch'
import {
  commitNavigationPayload,
  resolveNavigationTransitionTypes,
  routeLocationFromPendingHistory,
} from './commit-navigation-payload'
import { FlightDocument } from './layout-router'
import { normalizeFlightContent, resolveFlightContent } from './normalize-flight-content'
import { PendingLoadingLeafContext } from './pending-loading'
import { resolvePendingScrollToTop } from './pending-scroll'
import {
  flightTreeMaySuspend,
  fulfilledFlightValue,
  isDocumentRoot,
  isLayoutReuseMarker,
  leafHasLoadingFallback,
} from './react-helpers'
import { resolvePreviousDocument } from './resolve-previous-document'
import { containsLayoutSlot, currentRouteLocation, flightRouteCache } from './route-cache'

const TIMESTAMP_REGEX = /"timestamp":(\d+)/
const STALE_PAYLOAD_THRESHOLD_MS = 5000
const HMR_REFETCH_RETRIES = 3
const HMR_REFETCH_RETRY_MS = 150

function isTransientHmrFetchError(error: unknown): boolean {
  if (!isError(error)) return false
  if (isAbortError(error)) return false
  const message = error.message
  return (
    message === 'Failed to fetch' ||
    message.includes('NetworkError') ||
    message.includes('network error') ||
    message.includes('Load failed')
  )
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

interface FlightPayload {
  readonly element: FlightContent
  readonly flightProtocol?: string
  readonly maySuspend?: boolean
  readonly hasLoadingFallback?: boolean
  readonly pendingEvictLeaf?: PendingLeafEviction
  readonly bodyComplete?: Promise<boolean>
  readonly navigationId?: number
}

const LOADING_SETTLE_MS = 100

async function refineMaySuspendAfterSettle(
  payload: FlightPayload,
  pathname: string,
  search: string,
): Promise<FlightPayload> {
  if (payload.maySuspend !== true || payload.hasLoadingFallback !== true) return payload

  if (payload.bodyComplete == null) {
    await Promise.resolve()
    const leaf = flightRouteCache.readLeaf(pathname, search)
    if (leaf != null && !flightTreeMaySuspend(leaf)) {
      return { ...payload, maySuspend: false }
    }
    return payload
  }

  const winner = await Promise.race([
    payload.bodyComplete.then(ok => (ok ? ('body' as const) : ('failed' as const))),
    sleep(LOADING_SETTLE_MS).then(() => 'timeout' as const),
  ])

  if (winner === 'body') {
    return { ...payload, maySuspend: false }
  }

  const leaf = flightRouteCache.readLeaf(pathname, search)
  if (leaf != null && !flightTreeMaySuspend(leaf)) {
    return { ...payload, maySuspend: false }
  }
  return payload
}

interface AppRouterProviderProps {
  readonly children: ReactNode
  readonly initialPayload?: FlightPayload
  readonly onNavigate?: (detail: Readonly<NavigationDetail>) => void
}

interface NavigationDetail {
  readonly from: string
  readonly to: string
  readonly navigationId: number
  readonly options: NavigationOptions
  readonly abortSignal?: AbortSignal
  readonly flightProtocol?: string
  readonly rscResponse?: Response
  readonly rscResponsePromise?: Promise<Response>
  readonly isStreaming?: boolean
  readonly revalidationMark?: number
  readonly pendingHistory?: {
    readonly url: string
    readonly state: object
    readonly replace?: boolean
  }
}

function isReactNode(value: unknown): value is ReactNode {
  return (
    value == null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    isValidElement(value) ||
    Array.isArray(value)
  )
}

function isNavigationDetail(detail: unknown): detail is NavigationDetail {
  return (
    isRecord(detail) &&
    typeof detail.from === 'string' &&
    typeof detail.to === 'string' &&
    typeof detail.navigationId === 'number' &&
    isRecord(detail.options)
  )
}

function isActionFlightRefreshDetail(detail: unknown): detail is {
  element: unknown
  revalidationKind?: number
  revalidatedPath?: string
} {
  return isRecord(detail) && 'element' in detail
}

function isNavigationStartDetail(detail: unknown): detail is {
  navigationId: number
  targetPath: string
} {
  return (
    isRecord(detail) &&
    typeof detail.navigationId === 'number' &&
    typeof detail.targetPath === 'string'
  )
}

function peekFulfilledFlightContent(content: FlightContent): ReactNode | undefined {
  if (!isFlightThenable<ReactNode>(content)) return content
  const value = fulfilledFlightValue(content)
  return isReactNode(value) ? value : undefined
}

function isMergeableFlightRoot(node: ReactNode): boolean {
  return isDocumentRoot(node) || (isValidElement(node) && isLayoutReuseMarker(node))
}

function searchFromNavigationDetail(detail: NavigationDetail): string {
  const pendingUrl = detail.pendingHistory?.url
  if (pendingUrl != null && pendingUrl !== '') {
    try {
      return new URL(pendingUrl, window.location.origin).search
    } catch {
      // fall through
    }
  }
  return currentRouteLocation().search
}

function emitNavigateError(
  detail: Readonly<{
    readonly from: string
    readonly to: string
    readonly navigationId: number
  }>,
  error: Error,
): void {
  console.error('[rari] AppRouter: Navigation failed:', error)
  emitRariEvent(RARI_EVENTS.navigateError, {
    from: detail.from,
    to: detail.to,
    error,
    navigationId: detail.navigationId,
  })
}

function shouldScrollToTopForNavigation(detail: NavigationDetail): boolean {
  return (
    (detail.options.historyKey == null || detail.options.historyKey === '') &&
    detail.options.scroll !== false
  )
}

async function mergeNavigatedFlightPayload(
  parsedPayload: FlightPayload,
  previousElement: FlightContent | undefined,
  beginMerge: () => boolean,
  fromPathname: string,
  toPathname: string,
  search: string,
  fromSearch: string,
  revalidationMark: number,
): Promise<
  | { readonly kind: 'payload'; readonly payload: FlightPayload }
  | { readonly kind: 'hard-nav' }
  | { readonly kind: 'error'; readonly error: Error }
  | { readonly kind: 'superseded' }
> {
  const resolvedElement = await resolveFlightContent(parsedPayload.element)
  if (!beginMerge()) return { kind: 'superseded' }
  if (!isMergeableFlightRoot(resolvedElement)) {
    return {
      kind: 'error',
      error: new Error(
        '[rari] AppRouter: navigated Flight content did not resolve to an <html> document root',
      ),
    }
  }
  const previousDocument = resolvePreviousDocument(previousElement)
  if (
    isValidElement(resolvedElement) &&
    isLayoutReuseMarker(resolvedElement) &&
    previousDocument == null
  ) {
    return {
      kind: 'error',
      error: new Error(
        '[rari] AppRouter: layout-reuse Flight marker requires a previous <html> document',
      ),
    }
  }

  if (previousDocument == null) {
    if (!isDocumentRoot(resolvedElement)) {
      return {
        kind: 'error',
        error: new Error(
          '[rari] AppRouter: navigated Flight content did not resolve to an <html> document root',
        ),
      }
    }
    flightRouteCache.set(toPathname, search, resolvedElement)
    flightRouteCache.discardRevalidationsCoveredBy(revalidationMark)
    const fullDocumentPayload = await refineMaySuspendAfterSettle(
      {
        ...parsedPayload,
        element: resolvedElement,
        maySuspend: flightTreeMaySuspend(resolvedElement),
        hasLoadingFallback: leafHasLoadingFallback(resolvedElement),
      },
      toPathname,
      search,
    )
    return { kind: 'payload', payload: fullDocumentPayload }
  }

  const patched = applySoftNavFlightPatch({
    previousDocument,
    refresh: resolvedElement,
    fromPathname,
    toPathname,
    fromSearch,
    search,
    revalidationMark,
  })
  if (patched.kind === 'hard-nav') return { kind: 'hard-nav' }

  const softNavPayload = await refineMaySuspendAfterSettle(
    {
      ...parsedPayload,
      element: patched.element,
      maySuspend: patched.maySuspend,
      hasLoadingFallback: patched.hasLoadingFallback === true,
      pendingEvictLeaf: patched.pendingEvictLeaf,
    },
    toPathname,
    search,
  )
  return { kind: 'payload', payload: softNavPayload }
}

// oxlint-disable-next-line sonarjs/cognitive-complexity
export function AppRouterProvider({
  children,
  initialPayload,
  onNavigate,
}: AppRouterProviderProps) {
  const [flightPayload, setFlightPayload] = useState(() => {
    if (initialPayload != null && !isFlightThenable(initialPayload.element)) {
      const { pathname, search } = currentRouteLocation()
      flightRouteCache.set(pathname, search, initialPayload.element)
    }
    return initialPayload
  })
  const flightPayloadRef = useRef(initialPayload)
  const [renderKey, setRenderKey] = useState(0)
  const [routeLocation, setRouteLocation] = useState(() => currentRouteLocation())
  const [pendingLoadingLeaf, setPendingLoadingLeaf] = useState<PendingLoadingLeaf | null>(null)
  const routeLocationRef = useRef(routeLocation)
  const scrollPositionRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const pendingScrollPayloadRef = useRef<PendingScrollToTop<FlightPayload> | null>(null)
  const formDataRef = useRef<Map<string, FormData>>(new Map())
  const onNavigateRef = useRef(onNavigate)

  const currentNavigationIdRef = useRef<number>(0)
  const actionRefreshGenerationRef = useRef(0)
  const hmrRouteCacheSeqRef = useRef(new Map<string, number>())
  const pendingFormScrollRestoreRef = useRef<FlightPayload | null>(null)
  const pendingNavigateCommittedIdRef = useRef<number | null>(null)
  const [committedNavigationId, setCommittedNavigationId] = useState<number | null>(null)
  const pendingEvictLeavesRef = useRef<PendingLeafEviction[]>([])
  const cacheBeforeNavigationRef = useRef<FlightRouteCacheSnapshot | null>(null)
  const pendingFetchesRef = useRef<Map<string, Promise<FlightPayload | undefined>>>(new Map())
  const failureHistoryRef = useRef<HmrFailure[]>([])
  const lastSuccessfulPayloadRef = useRef<string | null>(null)
  const consecutiveFailuresRef = useRef<number>(0)
  const [hmrError, setHmrError] = useState<HmrFailure | null>(null)
  const MAX_RETRIES = 3

  useEffect(() => {
    routeLocationRef.current = routeLocation
  }, [routeLocation])

  useEffect(() => {
    onNavigateRef.current = onNavigate
  }, [onNavigate])

  const wasSuperseded = useEffectEvent((payload: FlightPayload | undefined) => {
    const navigationId = payload?.navigationId
    return navigationId != null && navigationId !== currentNavigationIdRef.current
  })

  useLayoutEffect(() => {
    if (wasSuperseded(flightPayload)) return
    flightPayloadRef.current = flightPayload
    cacheBeforeNavigationRef.current = null
  }, [flightPayload])

  useLayoutEffect(() => {
    const { shouldScroll, nextPending } = resolvePendingScrollToTop(
      pendingScrollPayloadRef.current,
      flightPayload,
      renderKey,
    )
    pendingScrollPayloadRef.current = nextPending
    if (shouldScroll) window.scrollTo(0, 0)

    const pendingNavigationId = pendingNavigateCommittedIdRef.current
    if (pendingNavigationId == null) return
    if (committedNavigationId !== pendingNavigationId) return
    pendingNavigateCommittedIdRef.current = null

    const evictions = pendingEvictLeavesRef.current
    if (evictions.length > 0) {
      pendingEvictLeavesRef.current = []
      const current = currentRouteLocation()
      for (const evict of evictions) {
        if (evict.pathname !== current.pathname || evict.search !== current.search)
          flightRouteCache.evictLeaf(evict.pathname, evict.search)
      }
    }
    emitRariEvent(RARI_EVENTS.navigateCommitted, { navigationId: pendingNavigationId })
  }, [flightPayload, renderKey, committedNavigationId])

  useEffect(() => {
    syncNavigationTransitionFromWindow()
  }, [renderKey])

  const rememberRouteCache = useCallback(
    (element: FlightContent) => {
      if (element == null || isFlightThenable(element)) return
      if (!isValidElement(element)) return
      if (element.type !== 'html' && element.type !== 'HTML') return
      if (containsLayoutSlot(element)) return

      const { pathname, search } = routeLocation

      if (flightRouteCache.getShell() != null && flightRouteCache.hasRoute(pathname, search)) {
        return
      }
      flightRouteCache.set(pathname, search, element)
    },
    [routeLocation],
  )

  const rememberRouteCacheRef = useRef(rememberRouteCache)
  useEffect(() => {
    rememberRouteCacheRef.current = rememberRouteCache
  }, [rememberRouteCache])

  useEffect(() => {
    if (flightPayload?.element == null || wasSuperseded(flightPayload)) return
    rememberRouteCache(flightPayload.element)
  }, [flightPayload, rememberRouteCache])

  useEffect(() => {
    if (flightPayload?.element != null) {
      const element = flightPayload.element
      if (isRecord(element) && 'status' in element) {
        const status = element.status
        if (status === 'rejected') {
          const reason = element.reason
          if (reason != null && reason !== '')
            console.error('[rari] AppRouter: Flight payload rejected:', reason)
        }
      }
    }
  }, [flightPayload])

  const saveFormState = () => {
    formDataRef.current = captureIndexedFormData()
  }

  const restoreFormState = () => {
    restoreIndexedFormData(formDataRef.current)
  }

  useLayoutEffect(() => {
    const pending = pendingFormScrollRestoreRef.current
    if (pending == null || flightPayload !== pending) return
    pendingFormScrollRestoreRef.current = null
    window.scrollTo(scrollPositionRef.current.x, scrollPositionRef.current.y)
    restoreFormState()
  }, [flightPayload, renderKey])

  const trackHMRFailure = (
    error: Error,
    type: HmrFailure['type'],
    details: string,
    filePath?: string,
  ) => {
    consecutiveFailuresRef.current += 1

    const failure: HmrFailure = {
      timestamp: Date.now(),
      error,
      type,
      details,
      filePath,
      consecutiveFailures: consecutiveFailuresRef.current,
    }

    failureHistoryRef.current.push(failure)

    if (failureHistoryRef.current.length > 10) failureHistoryRef.current.shift()

    if (consecutiveFailuresRef.current >= MAX_RETRIES - 1) setHmrError(failure)

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('rari:hmr-failure', {
          detail: failure,
        }),
      )
    }
  }

  const handleFallbackReload = () => {
    setTimeout(() => {
      window.location.reload()
    }, 1000)
  }

  const resetFailureTracking = () => {
    if (consecutiveFailuresRef.current > 0) consecutiveFailuresRef.current = 0
  }

  const isStaleContent = (flightProtocol: string): boolean => {
    if (lastSuccessfulPayloadRef.current == null || lastSuccessfulPayloadRef.current === '')
      return false

    if (flightProtocol === lastSuccessfulPayloadRef.current) return true

    const timestampMatch = TIMESTAMP_REGEX.exec(flightProtocol)
    if (timestampMatch) {
      const payloadTimestamp = Number.parseInt(timestampMatch[1], 10)
      const now = Date.now()
      if (now - payloadTimestamp > STALE_PAYLOAD_THRESHOLD_MS) return true
    }

    return false
  }

  const parseFlightProtocol = (flightProtocol: string): FlightPayload => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(flightProtocol))
        controller.close()
      },
    })

    const element = createFromReadableStream<ReactNode>(stream)

    return {
      element,
      flightProtocol,
    }
  }

  const parseFlightResponse = async (responsePromise: Promise<Response>) => {
    const response = await responsePromise

    if (!response.body) throw new Error('Response has no body stream')

    const protocolClone = response.clone()
    const element = createFromFetch<ReactNode>(Promise.resolve(response))

    const bodyComplete = protocolClone
      .text()
      .then(async flightProtocol => {
        await element
        await clientComponentsSettled()
        if (flightProtocol !== '') lastSuccessfulPayloadRef.current = flightProtocol
        return true
      })
      .catch(() => false)

    return {
      element,
      flightProtocol: '',
      bodyComplete,
    }
  }

  const parseRefetchResponse = async (
    response: Response,
    requestKey: string,
  ): Promise<FlightPayload | Error | 'stale'> => {
    try {
      const flightProtocol = await response.text()

      if (isStaleContent(flightProtocol)) {
        pendingFetchesRef.current.delete(requestKey)
        return 'stale'
      }

      const parsed = parseFlightProtocol(flightProtocol)
      const resolvedElement = await resolveFlightContent(parsed.element)
      if (!isDocumentRoot(resolvedElement)) {
        throw new Error(
          '[rari] AppRouter: refetched Flight content did not resolve to an <html> document root',
        )
      }
      return {
        element: resolvedElement,
        flightProtocol,
      }
    } catch (parseError) {
      if (isAbortError(parseError)) throw parseError
      const error = toError(parseError)
      const wrapped = new Error(`Failed to parse Flight protocol: ${error.message}`, {
        cause: error,
      })
      trackHMRFailure(wrapped, 'parse', wrapped.message, window.location.pathname)
      return wrapped
    }
  }

  const refetchFlightPayload = async (
    targetPath?: string,
    abortSignal?: AbortSignal,
    options?: {
      readonly commit?: boolean
      readonly expectedRoute?: string
      readonly expectedSeq?: number
    },
  ) => {
    const pathToFetch =
      targetPath != null && targetPath !== '' ? targetPath : window.location.pathname

    const navigationId = currentNavigationIdRef.current
    const commit = options?.commit !== false
    const hmrSeqKey =
      options?.expectedRoute != null && options.expectedSeq != null
        ? `:hmr:${options.expectedRoute}:${options.expectedSeq}`
        : ''
    const requestKey = `${navigationId}:${pathToFetch}${window.location.search}:${commit ? 'commit' : 'defer'}${hmrSeqKey}`
    const existingFetch = pendingFetchesRef.current.get(requestKey)
    if (existingFetch) return existingFetch

    const expectedRoute = options?.expectedRoute
    const expectedSeq = options?.expectedSeq

    const fetchPromise = (async (): Promise<FlightPayload | undefined> => {
      try {
        const url = pathToFetch + window.location.search
        const response = await fetch(url, {
          headers: {
            Accept: 'text/x-component',
            ...(navigationId > 0 ? { 'rari-navigation-id': String(navigationId) } : {}),
          },
          cache: 'no-store',
          signal: abortSignal,
        })

        if (!response.ok) {
          const error = new Error(
            `Failed to fetch RSC data: ${response.status} ${response.statusText}`,
          )
          trackHMRFailure(
            error,
            'fetch',
            `HTTP ${response.status} when fetching ${url}`,
            window.location.pathname,
          )
          throw error
        }

        const parsed = await parseRefetchResponse(response, requestKey)
        if (parsed === 'stale') return undefined
        if (parsed instanceof Error) throw parsed

        const hmrStillCurrent =
          expectedRoute == null ||
          expectedSeq == null ||
          hmrRouteCacheSeqRef.current.get(expectedRoute) === expectedSeq

        if (currentNavigationIdRef.current === navigationId && hmrStillCurrent) {
          if (commit) setFlightPayload(parsed)
          if (parsed.flightProtocol != null && parsed.flightProtocol !== '')
            lastSuccessfulPayloadRef.current = parsed.flightProtocol
          resetFailureTracking()
        }
        pendingFetchesRef.current.delete(requestKey)
        return parsed
      } catch (error) {
        pendingFetchesRef.current.delete(requestKey)
        if (
          isError(error) &&
          !isAbortError(error) &&
          !error.message.includes('Failed to fetch RSC data') &&
          !error.message.includes('Failed to parse')
        ) {
          trackHMRFailure(
            error,
            'network',
            `Network error: ${error.message}`,
            window.location.pathname,
          )
        }
        throw toError(error)
      }
    })()

    pendingFetchesRef.current.set(requestKey, fetchPromise)

    return fetchPromise
  }

  const parseFlightProtocolRef =
    useRef<(flightProtocol: string) => FlightPayload | Promise<FlightPayload>>(parseFlightProtocol)
  const parseFlightResponseRef =
    useRef<(responsePromise: Promise<Response>) => Promise<FlightPayload>>(parseFlightResponse)
  const refetchFlightPayloadRef = useRef<
    (
      targetPath?: string,
      abortSignal?: AbortSignal,
      options?: {
        readonly commit?: boolean
        readonly expectedRoute?: string
        readonly expectedSeq?: number
      },
    ) => Promise<FlightPayload | undefined>
  >(refetchFlightPayload)

  useEffect(() => {
    parseFlightProtocolRef.current = parseFlightProtocol
    parseFlightResponseRef.current = parseFlightResponse
    refetchFlightPayloadRef.current = refetchFlightPayload
  })

  useEffect(() => {
    if (typeof window === 'undefined') return undefined

    const loadNavigationPayload = async (
      detail: NavigationDetail,
    ): Promise<FlightPayload | undefined> => {
      if (detail.rscResponsePromise) {
        const response = await detail.rscResponsePromise
        if (currentNavigationIdRef.current !== detail.navigationId) return undefined
        const parsed = await parseFlightResponseRef.current(Promise.resolve(response))
        if (currentNavigationIdRef.current !== detail.navigationId) return undefined
        return parsed
      }
      if (detail.rscResponse) {
        const parsed = await parseFlightResponseRef.current(Promise.resolve(detail.rscResponse))
        if (currentNavigationIdRef.current !== detail.navigationId) return undefined
        return parsed
      }
      if (detail.flightProtocol != null && detail.flightProtocol !== '') {
        return parseFlightProtocolRef.current(detail.flightProtocol)
      }
      if (!detail.isStreaming) {
        return refetchFlightPayloadRef.current(detail.to, detail.abortSignal, {
          commit: false,
        })
      }
      return undefined
    }

    const resolveNavigatedPayload = async (
      detail: NavigationDetail,
      parsedPayload: FlightPayload,
      revalidationMark: number,
    ): Promise<FlightPayload | null> => {
      try {
        const beginMerge = () => {
          if (currentNavigationIdRef.current !== detail.navigationId) return false
          cacheBeforeNavigationRef.current ??= flightRouteCache.snapshot()
          return true
        }
        const merged = await mergeNavigatedFlightPayload(
          parsedPayload,
          flightPayloadRef.current?.element,
          beginMerge,
          detail.from,
          detail.to,
          searchFromNavigationDetail(detail),
          routeLocationRef.current.search,
          revalidationMark,
        )
        if (merged.kind === 'superseded') return null
        if (merged.kind === 'hard-nav') {
          if (currentNavigationIdRef.current !== detail.navigationId) return null
          const href =
            detail.pendingHistory?.url != null && detail.pendingHistory.url !== ''
              ? detail.pendingHistory.url
              : detail.to
          emitRariEvent(RARI_EVENTS.navigateCommitted, {
            navigationId: detail.navigationId,
            hardNavigation: true,
          })
          window.location.assign(href)
          return null
        }
        if (merged.kind === 'error') {
          emitNavigateError(detail, merged.error)
          return null
        }
        if (currentNavigationIdRef.current !== detail.navigationId) return null
        return merged.payload
      } catch (resolveError) {
        emitNavigateError(detail, toError(resolveError))
        return null
      }
    }

    const commitSuccessfulNavigation = (
      detail: NavigationDetail,
      resolvedPayload: FlightPayload,
    ): void => {
      const nextLocation = routeLocationFromPendingHistory(detail.pendingHistory, {
        pathname: detail.to,
        search: searchFromNavigationDetail(detail),
      })
      commitNavigationPayload({
        parsedPayload: resolvedPayload,
        shouldScrollToTop: shouldScrollToTopForNavigation(detail),
        navigationId: detail.navigationId,
        transitionTypes: resolveNavigationTransitionTypes({
          historyKey: detail.options.historyKey,
          replace: detail.options.replace,
        }),
        maySuspend: resolvedPayload.maySuspend === true,
        hasLoadingFallback: resolvedPayload.hasLoadingFallback === true,
        pendingHistory: detail.pendingHistory,
        routeLocation: nextLocation,
        pendingEvictLeaf: resolvedPayload.pendingEvictLeaf,
        pendingEvictLeavesRef,
        startTransition,
        currentNavigationIdRef,
        pendingScrollPayloadRef,
        setRenderKey,
        setFlightPayload,
        setRouteLocation,
        setPendingLoadingLeaf,
        clearHmrError: () => {
          setHmrError(null)
        },
        pendingNavigateCommittedIdRef,
        setCommittedNavigationId,
      })

      if (resolvedPayload.flightProtocol != null && resolvedPayload.flightProtocol !== '')
        lastSuccessfulPayloadRef.current = resolvedPayload.flightProtocol

      resetFailureTracking()

      if (onNavigateRef.current) onNavigateRef.current(detail)
    }

    const loadParsedNavigationPayload = async (
      detail: NavigationDetail,
    ): Promise<
      | { readonly kind: 'payload'; readonly payload: FlightPayload | undefined }
      | { readonly kind: 'error'; readonly error: Error }
      | { readonly kind: 'aborted' }
    > => {
      try {
        return { kind: 'payload', payload: await loadNavigationPayload(detail) }
      } catch (error) {
        if (isAbortError(error)) return { kind: 'aborted' }
        return { kind: 'error', error: toError(error) }
      }
    }

    const handleNavigate = async (detail: unknown) => {
      if (!isNavigationDetail(detail)) return
      if (detail.navigationId !== currentNavigationIdRef.current) return

      scrollPositionRef.current = {
        x: window.scrollX,
        y: window.scrollY,
      }
      saveFormState()

      const fetchesHere =
        detail.rscResponsePromise == null &&
        detail.rscResponse == null &&
        (detail.flightProtocol == null || detail.flightProtocol === '')
      const revalidationMark =
        detail.revalidationMark ?? (fetchesHere ? flightRouteCache.currentRevalidationMark() : 0)

      const loaded = await loadParsedNavigationPayload(detail)
      if (loaded.kind === 'aborted') return
      if (loaded.kind === 'error') {
        emitNavigateError(detail, loaded.error)
        if (consecutiveFailuresRef.current >= MAX_RETRIES) handleFallbackReload()
        return
      }

      const parsedPayload = loaded.payload
      if (
        parsedPayload == null &&
        detail.isStreaming &&
        currentNavigationIdRef.current === detail.navigationId
      ) {
        return
      }

      if (parsedPayload == null || currentNavigationIdRef.current !== detail.navigationId) return

      const resolvedPayload = await resolveNavigatedPayload(detail, parsedPayload, revalidationMark)
      if (resolvedPayload == null) return
      commitSuccessfulNavigation(detail, {
        ...resolvedPayload,
        navigationId: detail.navigationId,
      })
    }

    const refetchForHmr = async (options: {
      readonly expectedRoute: string
      readonly expectedSeq: number
    }): Promise<FlightPayload | undefined> => {
      let lastError: unknown
      for (let attempt = 0; attempt < HMR_REFETCH_RETRIES; attempt += 1) {
        try {
          return await refetchFlightPayloadRef.current(undefined, undefined, {
            commit: true,
            expectedRoute: options.expectedRoute,
            expectedSeq: options.expectedSeq,
          })
        } catch (error) {
          lastError = error
          if (!isTransientHmrFetchError(error) || attempt === HMR_REFETCH_RETRIES - 1) throw error
          await sleep(HMR_REFETCH_RETRY_MS * (attempt + 1))
        }
      }
      throw toError(lastError)
    }

    const refetchAndCacheIfCurrent = async (): Promise<boolean> => {
      const expectedNavigationId = currentNavigationIdRef.current
      const { pathname, search } = currentRouteLocation()
      const expectedRoute = `${pathname}${search}`
      const seqMap = hmrRouteCacheSeqRef.current
      const seq = (seqMap.get(expectedRoute) ?? 0) + 1
      seqMap.set(expectedRoute, seq)

      const parsed = await refetchForHmr({ expectedRoute, expectedSeq: seq })

      if (currentNavigationIdRef.current !== expectedNavigationId) return false
      const { pathname: currentPath, search: currentSearch } = currentRouteLocation()
      if (`${currentPath}${currentSearch}` !== expectedRoute) return false
      if (seqMap.get(expectedRoute) !== seq) return false

      const element = parsed?.element
      if (
        element != null &&
        !isFlightThenable(element) &&
        isValidElement(element) &&
        (element.type === 'html' || element.type === 'HTML') &&
        !containsLayoutSlot(element)
      ) {
        flightRouteCache.set(pathname, search, element)
      }
      return true
    }

    const handleAppRouterRerender = async () => {
      flightRouteCache.forgetReusableResponses()
      scrollPositionRef.current = {
        x: window.scrollX,
        y: window.scrollY,
      }

      saveFormState()

      try {
        const applied = await refetchAndCacheIfCurrent()
        if (!applied) return

        const acceptedNavigationId = currentNavigationIdRef.current
        const { pathname: acceptedPath, search: acceptedSearch } = currentRouteLocation()
        const acceptedRoute = `${acceptedPath}${acceptedSearch}`
        const acceptedScroll = {
          x: scrollPositionRef.current.x,
          y: scrollPositionRef.current.y,
        }

        setRenderKey(prev => prev + 1)
        setHmrError(null)

        requestAnimationFrame(() => {
          if (currentNavigationIdRef.current !== acceptedNavigationId) return
          const { pathname, search } = currentRouteLocation()
          if (`${pathname}${search}` !== acceptedRoute) return
          window.scrollTo(acceptedScroll.x, acceptedScroll.y)
          restoreFormState()
        })
      } catch (error) {
        console.error('HMR refetch error:', errorMessage(error, String(error)))
        if (consecutiveFailuresRef.current >= MAX_RETRIES) handleFallbackReload()
      }
    }

    const handleActionFlightRefresh = (detail: unknown) => {
      if (
        !isActionFlightRefreshDetail(detail) ||
        detail.element == null ||
        (!isReactNode(detail.element) && !isFlightThenable<ReactNode>(detail.element))
      )
        return

      const { pathname, search } = currentRouteLocation()
      const refreshGeneration = ++actionRefreshGenerationRef.current
      const expectedNavigationId = currentNavigationIdRef.current
      const expectedRoute = `${pathname}${search}`

      scrollPositionRef.current = {
        x: window.scrollX,
        y: window.scrollY,
      }
      saveFormState()

      flightRouteCache.markRevalidated(
        detail.revalidationKind === ActionDidRevalidateStaticAndDynamic
          ? { kind: 'all' }
          : {
              kind: 'route',
              pathname:
                detail.revalidatedPath != null && detail.revalidatedPath !== ''
                  ? detail.revalidatedPath
                  : pathname,
              search,
            },
      )

      try {
        const currentPayload = flightPayloadRef.current
        const fallbackElement = currentPayload?.element
        const refreshElement = detail.element

        void (async () => {
          try {
            const resolvedRefresh = await resolveFlightContent(refreshElement)
            if (refreshGeneration !== actionRefreshGenerationRef.current) return
            const { pathname: currentPath, search: currentSearch } = currentRouteLocation()
            if (`${currentPath}${currentSearch}` !== expectedRoute) return

            flightRouteCache.applyPendingRevalidation()
            const cachedElement =
              flightRouteCache.getElement(pathname, search) ??
              (fallbackElement != null && isFlightThenable<ReactNode>(fallbackElement)
                ? null
                : (fallbackElement ?? null))

            const patched = applyActionFlightPatch({
              previousDocument: cachedElement ?? null,
              refresh: resolvedRefresh,
              pathname,
              search,
            })
            if (patched.kind === 'hard-nav') {
              window.location.reload()
              return
            }
            const resolved = patched.element
            if (
              refreshGeneration !== actionRefreshGenerationRef.current ||
              currentNavigationIdRef.current !== expectedNavigationId
            )
              return
            const afterMergeLocation = currentRouteLocation()
            if (`${afterMergeLocation.pathname}${afterMergeLocation.search}` !== expectedRoute)
              return

            const nextPayload: FlightPayload = {
              element: resolved,
            }
            pendingFormScrollRestoreRef.current = nextPayload
            startTransition(() => {
              setFlightPayload(nextPayload)
              setHmrError(null)
            })
            rememberRouteCacheRef.current(resolved)
            resetFailureTracking()
          } catch (error: unknown) {
            if (
              refreshGeneration !== actionRefreshGenerationRef.current ||
              currentNavigationIdRef.current !== expectedNavigationId
            )
              return
            const refreshError = toError(error)
            trackHMRFailure(
              refreshError,
              'parse',
              `Action flight refresh failed: ${refreshError.message}`,
              window.location.pathname,
            )
            if (consecutiveFailuresRef.current >= MAX_RETRIES) handleFallbackReload()
          }
        })()
      } catch (error) {
        const refreshError = toError(error)
        trackHMRFailure(
          refreshError,
          'parse',
          `Action flight refresh failed: ${refreshError.message}`,
          window.location.pathname,
        )
        if (consecutiveFailuresRef.current >= MAX_RETRIES) handleFallbackReload()
      }
    }

    const handleRscInvalidate = async () => {
      const generationAtStart = actionRefreshGenerationRef.current
      try {
        const applied = await refetchAndCacheIfCurrent()
        if (!applied) return
        if (actionRefreshGenerationRef.current === generationAtStart)
          actionRefreshGenerationRef.current += 1

        setRenderKey(prev => prev + 1)
        setHmrError(null)
      } catch (error) {
        console.error('RSC invalidate error:', errorMessage(error, String(error)))
        if (consecutiveFailuresRef.current >= MAX_RETRIES) handleFallbackReload()
      }
    }

    const handleNavigationStart = (detail: unknown) => {
      if (!isNavigationStartDetail(detail)) return

      currentNavigationIdRef.current = detail.navigationId
      actionRefreshGenerationRef.current += 1
      pendingScrollPayloadRef.current = null
      pendingFormScrollRestoreRef.current = null
      setPendingLoadingLeaf(null)
    }

    const restoreCommittedRoute = (detail: unknown) => {
      const navigationId = isNavigationStartDetail(detail) ? detail.navigationId : null
      pendingNavigateCommittedIdRef.current = navigationId
      setCommittedNavigationId(navigationId)
      pendingEvictLeavesRef.current = []
      if (cacheBeforeNavigationRef.current != null) {
        flightRouteCache.restore(cacheBeforeNavigationRef.current)
        cacheBeforeNavigationRef.current = null
      }
      setRouteLocation(currentRouteLocation())
      setFlightPayload(flightPayloadRef.current)
    }

    const unsubscribers = [
      onRariEvent(RARI_EVENTS.navigationStart, handleNavigationStart),
      onRariEvent(RARI_EVENTS.restoreRoute, restoreCommittedRoute),
      onRariEvent(RARI_EVENTS.navigate, detail => {
        void handleNavigate(detail)
      }),
      onRariEvent(RARI_EVENTS.appRouterRerender, () => {
        void handleAppRouterRerender()
      }),
      onRariEvent(RARI_EVENTS.actionFlightRefresh, handleActionFlightRefresh),
      onRariEvent(RARI_EVENTS.rscInvalidate, () => {
        void handleRscInvalidate()
      }),
    ]

    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return

    if (window.location.hash && flightPayload) {
      const hash = window.location.hash.slice(1)

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const element = document.getElementById(hash)
          if (element) element.scrollIntoView({ behavior: 'instant', block: 'start' })
        })
      })
    }
  }, [flightPayload])

  const rawContent = flightPayload?.element ?? children
  const contentToRender = normalizeFlightContent(rawContent)
  const [committedDocument, setCommittedDocument] = useState<ReactNode | null>(null)
  const fulfilledContent = peekFulfilledFlightContent(contentToRender)
  const isPendingFlight = isFlightThenable(contentToRender) && fulfilledContent === undefined
  const resolvedContent =
    fulfilledContent !== undefined
      ? normalizeFlightContent(fulfilledContent)
      : !isFlightThenable(contentToRender)
        ? contentToRender
        : null
  const resolvedDocument =
    resolvedContent != null && !isFlightThenable(resolvedContent) && isDocumentRoot(resolvedContent)
      ? resolvedContent
      : null

  if (
    resolvedDocument != null &&
    !Object.is(resolvedDocument, committedDocument) &&
    !containsLayoutSlot(resolvedDocument)
  ) {
    setCommittedDocument(resolvedDocument)
  }

  const resolvedOrCommitted = isPendingFlight ? committedDocument : resolvedDocument
  const usableFallback =
    resolvedOrCommitted != null &&
    isDocumentRoot(resolvedOrCommitted) &&
    !containsLayoutSlot(resolvedOrCommitted)
      ? resolvedOrCommitted
      : committedDocument != null &&
          isDocumentRoot(committedDocument) &&
          !containsLayoutSlot(committedDocument)
        ? committedDocument
        : null

  if (
    usableFallback == null &&
    !flightRouteCache.hasRoute(routeLocation.pathname, routeLocation.search)
  ) {
    throw new Error('[rari] AppRouter: expected a resolved <html> document root')
  }

  const documentFallback = usableFallback

  const flightDocument = (
    <FlightDocument
      key="document"
      fallback={documentFallback}
      pathname={routeLocation.pathname}
      search={routeLocation.search}
    />
  )

  return (
    <PendingLoadingLeafContext value={pendingLoadingLeaf}>
      {!import.meta.env.DEV || hmrError == null
        ? flightDocument
        : [
            <HmrFailureBanner
              key="hmr-failure"
              failure={hmrError}
              maxRetries={MAX_RETRIES}
              onRefresh={() => {
                window.location.reload()
              }}
              onDismiss={() => {
                setHmrError(null)
              }}
            />,
            flightDocument,
          ]}
    </PendingLoadingLeafContext>
  )
}
