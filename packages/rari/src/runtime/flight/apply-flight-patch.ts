import type { ReactElement, ReactNode } from 'react'
import { isValidElement } from 'react'
import { mergeFlightRefresh } from './merge-refresh'
import {
  flightTreeMaySuspend,
  isDocumentRoot,
  isLayoutReuseMarker,
  leafHasLoadingFallback,
} from './react-helpers'
import { flightRouteCache } from './route-cache'

export interface PendingLeafEviction {
  readonly pathname: string
  readonly search: string
}

export type SoftNavFlightPatchResult =
  | {
      readonly kind: 'merged'
      readonly element: ReactElement
      readonly maySuspend: boolean
      readonly hasLoadingFallback?: boolean
      readonly pendingEvictLeaf?: PendingLeafEviction
    }
  | { readonly kind: 'hard-nav' }

function ensureShell(
  previousDocument: ReactElement,
  fromPathname: string,
  fromSearch: string,
): void {
  if (flightRouteCache.getShell() == null) {
    flightRouteCache.ingest(previousDocument, fromPathname, fromSearch)
  }
}

function pendingEvictForSoftNav(options: {
  readonly fromPathname: string
  readonly toPathname: string
  readonly fromSearch: string
  readonly search: string
}): PendingLeafEviction | undefined {
  if (options.fromPathname === '/') return undefined
  if (options.fromPathname === options.toPathname && options.fromSearch === options.search) {
    return undefined
  }
  return { pathname: options.fromPathname, search: options.fromSearch }
}

export function applySoftNavFlightPatch(options: {
  readonly previousDocument: ReactElement
  readonly refresh: ReactNode
  readonly fromPathname: string
  readonly toPathname: string
  readonly fromSearch: string
  readonly search: string
  readonly revalidationMark?: number
}): SoftNavFlightPatchResult {
  if (flightRouteCache.hasPendingRevalidation() && !isDocumentRoot(options.refresh)) {
    return { kind: 'hard-nav' }
  }

  ensureShell(options.previousDocument, options.fromPathname, options.fromSearch)
  flightRouteCache.settleLayouts(options.fromPathname, options.fromSearch)

  if (isDocumentRoot(options.refresh)) {
    if (!flightRouteCache.ingest(options.refresh, options.toPathname, options.search)) {
      return { kind: 'hard-nav' }
    }
    flightRouteCache.discardRevalidationsCoveredBy(options.revalidationMark ?? 0)
  } else if (isValidElement(options.refresh)) {
    const ok = flightRouteCache.ingestSegment(options.refresh, options.toPathname, options.search)
    if (!ok) return { kind: 'hard-nav' }
  } else {
    return { kind: 'hard-nav' }
  }

  if (
    flightRouteCache.getShell() == null ||
    !flightRouteCache.hasRoute(options.toPathname, options.search)
  ) {
    return { kind: 'hard-nav' }
  }

  const leaf = flightRouteCache.readLeaf(options.toPathname, options.search)
  const maySuspend =
    flightTreeMaySuspend(options.refresh) || (leaf != null && flightTreeMaySuspend(leaf))
  const hasLoadingFallback =
    (leaf != null && leafHasLoadingFallback(leaf)) || leafHasLoadingFallback(options.refresh)
  const pendingEvictLeaf = pendingEvictForSoftNav(options)
  if (isDocumentRoot(options.refresh)) {
    return {
      kind: 'merged',
      element: options.refresh,
      maySuspend,
      hasLoadingFallback,
      pendingEvictLeaf,
    }
  }
  return {
    kind: 'merged',
    element: options.previousDocument,
    maySuspend,
    hasLoadingFallback,
    pendingEvictLeaf,
  }
}

function ingestActionRefresh(
  previousDocument: ReactNode | null,
  refresh: ReactNode,
  pathname: string,
  search: string,
): boolean {
  if (isDocumentRoot(refresh)) {
    return flightRouteCache.ingest(refresh, pathname, search)
  }

  if (isValidElement(refresh) && flightRouteCache.getShell() != null) {
    return flightRouteCache.ingestSegment(refresh, pathname, search)
  }

  const merged = mergeFlightRefresh(previousDocument, refresh)
  if (isValidElement(refresh) && isLayoutReuseMarker(refresh) && merged === previousDocument) {
    return false
  }
  if (!isDocumentRoot(merged)) return false
  return flightRouteCache.ingest(merged, pathname, search)
}

function actionPatchElement(
  refresh: ReactNode,
  previousDocument: ReactNode | null,
): SoftNavFlightPatchResult {
  const maySuspend = flightTreeMaySuspend(refresh)
  const hasLoadingFallback = leafHasLoadingFallback(refresh)
  if (isDocumentRoot(refresh)) {
    return { kind: 'merged', element: refresh, maySuspend, hasLoadingFallback }
  }
  if (isDocumentRoot(previousDocument)) {
    return { kind: 'merged', element: previousDocument, maySuspend, hasLoadingFallback }
  }
  return { kind: 'hard-nav' }
}

export function applyActionFlightPatch(options: {
  readonly previousDocument: ReactNode | null
  readonly refresh: ReactNode
  readonly pathname: string
  readonly search: string
}): SoftNavFlightPatchResult {
  if (
    isDocumentRoot(options.previousDocument) &&
    flightRouteCache.getShell() == null &&
    !flightRouteCache.ingest(options.previousDocument, options.pathname, options.search)
  ) {
    return { kind: 'hard-nav' }
  }

  if (
    !ingestActionRefresh(
      options.previousDocument,
      options.refresh,
      options.pathname,
      options.search,
    )
  ) {
    return { kind: 'hard-nav' }
  }

  if (
    flightRouteCache.getShell() == null ||
    !flightRouteCache.hasRoute(options.pathname, options.search)
  ) {
    return { kind: 'hard-nav' }
  }

  return actionPatchElement(options.refresh, options.previousDocument)
}
