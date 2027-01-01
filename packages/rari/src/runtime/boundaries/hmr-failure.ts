export type HmrFailureType = 'fetch' | 'parse' | 'network'

export interface HmrFailure {
  readonly timestamp: number
  readonly error: Error
  readonly type: HmrFailureType
  readonly details: string
  readonly filePath?: string
  readonly consecutiveFailures: number
}

export const HMR_FAILURE_EVENT = 'rari:hmr-failure'
export const HMR_RECOVERED_EVENT = 'rari:hmr-recovered'

export function reportHmrFailure(failure: HmrFailure): void {
  window.dispatchEvent(new CustomEvent(HMR_FAILURE_EVENT, { detail: failure }))
}

export function clearHmrFailure(): void {
  window.dispatchEvent(new CustomEvent(HMR_RECOVERED_EVENT))
}

export function isHmrFailureEvent(event: Readonly<Event>): event is CustomEvent<HmrFailure> {
  return event instanceof CustomEvent && event.type === HMR_FAILURE_EVENT
}
