import type { ActionRevalidationKind } from './revalidation-kind'
import { isValidElement } from 'react'
import { RARI_EVENTS } from '@/shared/rari-events'
import { emitRariEvent } from '@/shared/router-bus'
import { isFlightThenable, isRecord } from '@/shared/utils/type-guards'
import { currentRouteLocation, flightRouteCache } from '../flight/route-cache'
import {
  ActionDidNotRevalidate,
  ActionDidRevalidateStaticAndDynamic,
  parseActionRevalidationKind,
} from './revalidation-kind'

export interface ActionFlightRefreshDetail {
  element: unknown
  revalidationKind: ActionRevalidationKind
  revalidatedPath?: string
}

export interface ActionFlightResponseShape {
  readonly a?: unknown
  readonly f?: unknown
}

function isRedirectResult(result: unknown): boolean {
  return isRecord(result) && 'redirect' in result
}

function isActionRefreshRoot(value: unknown): boolean {
  return isValidElement(value) || isFlightThenable(value)
}

function resolveRefreshElement(refreshFlight: ActionFlightResponseShape['f']): unknown {
  if (refreshFlight == null || refreshFlight === '') return null
  return refreshFlight
}

export function markActionRevalidation(response: Response): boolean {
  const revalidationKind = parseActionRevalidationKind(response.headers.get('x-action-revalidated'))
  if (revalidationKind === ActionDidNotRevalidate) return false

  const { pathname, search } = currentRouteLocation()
  const revalidatedPath = response.headers.get('x-action-revalidated-path')
  flightRouteCache.markRevalidated(
    revalidationKind === ActionDidRevalidateStaticAndDynamic
      ? { kind: 'all' }
      : {
          kind: 'route',
          pathname: revalidatedPath != null && revalidatedPath !== '' ? revalidatedPath : pathname,
          search,
        },
  )
  return true
}

export function scheduleActionFlightRefresh(
  response: Response,
  flightResponse: ActionFlightResponseShape,
  actionResult: unknown,
): void {
  const revalidationKind = parseActionRevalidationKind(response.headers.get('x-action-revalidated'))
  if (revalidationKind === ActionDidNotRevalidate) return

  const refreshElement = resolveRefreshElement(flightResponse.f)
  if (
    isRedirectResult(actionResult) ||
    refreshElement == null ||
    !isActionRefreshRoot(refreshElement)
  ) {
    markActionRevalidation(response)
    return
  }

  flightRouteCache.forgetReusableResponses()
  const revalidatedPath = response.headers.get('x-action-revalidated-path') ?? undefined

  const applyRefresh = () => {
    emitRariEvent(RARI_EVENTS.actionFlightRefresh, {
      element: refreshElement,
      revalidationKind,
      revalidatedPath,
    } satisfies ActionFlightRefreshDetail)
  }

  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      requestAnimationFrame(applyRefresh)
    })
    return
  }

  queueMicrotask(applyRefresh)
}

export {
  ActionDidNotRevalidate,
  ActionDidRevalidateDynamicOnly,
  ActionDidRevalidateStaticAndDynamic,
} from './revalidation-kind'
