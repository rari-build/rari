import { RARI_EVENTS } from './rari-events'

type RariEventName = (typeof RARI_EVENTS)[keyof typeof RARI_EVENTS]
type RariEventListener = (detail: unknown) => void

const PUBLIC_EVENTS: ReadonlySet<RariEventName> = new Set([
  RARI_EVENTS.navigationStart,
  RARI_EVENTS.navigate,
  RARI_EVENTS.navigateCommitted,
  RARI_EVENTS.navigateError,
])

const listeners = new Map<RariEventName, Set<RariEventListener>>()

export function onRariEvent(name: RariEventName, listener: RariEventListener): () => void {
  let set = listeners.get(name)
  if (set == null) {
    set = new Set()
    listeners.set(name, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

function reportListenerError(error: unknown): void {
  if (typeof reportError === 'function') reportError(error)
  else console.error(error)
}

export function emitRariEvent(name: RariEventName, detail?: unknown): void {
  const set = listeners.get(name)
  if (set != null) {
    for (const listener of set) {
      try {
        listener(detail)
      } catch (error) {
        reportListenerError(error)
      }
    }
  }

  if (PUBLIC_EVENTS.has(name) && typeof window !== 'undefined')
    window.dispatchEvent(new CustomEvent(name, { detail }))
}
