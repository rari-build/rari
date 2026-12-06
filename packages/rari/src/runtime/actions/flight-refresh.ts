import type { ActionRevalidationKind } from './revalidation-kind'
import { isValidElement } from 'react'
import { isFlightThenable, isRecord } from '@/shared/utils/type-guards'
import { ActionDidNotRevalidate, parseActionRevalidationKind } from './revalidation-kind'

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

export function scheduleActionFlightRefresh(
  response: Response,
  flightResponse: ActionFlightResponseShape,
  actionResult: unknown,
): void {
  if (typeof globalThis.dispatchEvent !== 'function') return

  if (isRedirectResult(actionResult)) return

  const refreshElement = resolveRefreshElement(flightResponse.f)
  if (refreshElement == null || !isActionRefreshRoot(refreshElement)) return

  const revalidationKind = parseActionRevalidationKind(response.headers.get('x-action-revalidated'))
  if (revalidationKind === ActionDidNotRevalidate) return

  const revalidatedPath = response.headers.get('x-action-revalidated-path') ?? undefined

  const applyRefresh = () => {
    globalThis.dispatchEvent(
      new CustomEvent('rari:action-flight-refresh', {
        detail: {
          element: refreshElement,
          revalidationKind,
          revalidatedPath,
        } satisfies ActionFlightRefreshDetail,
      }),
    )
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
