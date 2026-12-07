import {
  createFromFetch,
  createTemporaryReferenceSet,
  encodeReply,
} from 'virtual:react-flight-client'
import { RARI_EVENTS } from '@/shared/rari-events'
import { emitRariEvent } from '@/shared/router-bus'
import { serializeRouterState } from '../flight/route-cache'
import { markActionRevalidation, scheduleActionFlightRefresh } from './flight-refresh'

interface ActionFlightResponse {
  a: unknown
  f?: unknown
}

function actionPostUrl(): string {
  if (typeof window !== 'undefined') return window.location.pathname + window.location.search

  return '/'
}

const ALLOWED_REDIRECT_PROTOCOLS = new Set(['http:', 'https:'])

function applyRedirect(redirect: string, response: Response) {
  if (typeof window === 'undefined') return

  try {
    const absoluteRedirect = new URL(redirect, window.location.href)
    if (!ALLOWED_REDIRECT_PROTOCOLS.has(absoluteRedirect.protocol)) return

    if (absoluteRedirect.href !== window.location.href) {
      window.location.href = absoluteRedirect.href
      return
    }

    markActionRevalidation(response)
    emitRariEvent(RARI_EVENTS.rscInvalidate)
  } catch {
    // Ignore malformed redirect targets.
  }
}

export async function callServer(id: string, args: readonly unknown[]): Promise<unknown> {
  const temporaryReferences = createTemporaryReferenceSet()
  const encoded = await encodeReply(args, { temporaryReferences })
  const headers: Record<string, string> = {
    'Accept': 'text/x-component',
    'rsc-action-id': id,
    'rari-router-state': serializeRouterState(),
  }
  if (typeof encoded === 'string') headers['Content-Type'] = 'text/plain;charset=UTF-8'

  const response = await fetch(actionPostUrl(), { method: 'POST', headers, body: encoded })

  const redirectResult = tryActionRedirect(response)
  if (redirectResult != null) return redirectResult

  await assertFlightActionResponse(id, response)

  const flightResponse = await createFromFetch<ActionFlightResponse>(Promise.resolve(response), {
    callServer,
    temporaryReferences,
  })

  const resolvedActionResult: unknown = await flightResponse.a

  scheduleActionFlightRefresh(response, flightResponse, resolvedActionResult)

  return resolvedActionResult
}

function tryActionRedirect(response: Response): { redirect: string } | null {
  const redirectHeader = response.headers.get('x-action-redirect')
  if (redirectHeader == null || redirectHeader === '') return null
  const [location = ''] = redirectHeader.split(';')
  if (location !== '') applyRedirect(location, response)
  return { redirect: location }
}

async function assertFlightActionResponse(id: string, response: Response): Promise<void> {
  const contentTypeHeader = response.headers.get('content-type')
  const contentType = contentTypeHeader != null && contentTypeHeader !== '' ? contentTypeHeader : ''
  if (contentType.startsWith('text/x-component')) return

  const message =
    response.status >= 400 && contentType.startsWith('text/plain')
      ? await response.text().catch(() => response.statusText)
      : `Server action "${id}" failed with status ${response.status}: ${response.statusText}`

  throw new Error(message)
}
