'use client'

import type { ReactNode } from 'react'
import type { NavigationOptions } from './types'
import type { RouterContextValue } from './use-router'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { RARI_EVENTS } from '@/shared/rari-events'
import { emitRariEvent } from '@/shared/router-bus'
import { navigate } from './navigate'
import {
  getNavigationTransitionServerSnapshot,
  getNavigationTransitionSnapshot,
  subscribeNavigationTransition,
  syncNavigationTransitionFromWindow,
} from './navigation-transition-store'
import { RouterContext } from './use-router'

export interface RouterProviderProps {
  readonly children: ReactNode
  readonly initialPathname: string
}

export function RouterProvider({ children, initialPathname }: RouterProviderProps) {
  const snapshot = useSyncExternalStore(
    subscribeNavigationTransition,
    getNavigationTransitionSnapshot,
    () => getNavigationTransitionServerSnapshot(initialPathname),
  )

  useEffect(() => {
    syncNavigationTransitionFromWindow()
  }, [])

  const searchParams = useMemo(
    () =>
      new URLSearchParams(
        snapshot.search.startsWith('?') ? snapshot.search.slice(1) : snapshot.search,
      ),
    [snapshot.search],
  )

  const value = useMemo<RouterContextValue>(
    () => ({
      pathname: snapshot.pathname,
      searchParams,
      push: async (href: string, options?: NavigationOptions) => navigate(href, options),
      replace: async (href: string, options?: NavigationOptions) =>
        navigate(href, { ...options, replace: true }),
      back: () => {
        window.history.back()
      },
      forward: () => {
        window.history.forward()
      },
      refresh: () => {
        emitRariEvent(RARI_EVENTS.appRouterRerender)
      },
    }),
    [snapshot.pathname, searchParams],
  )

  return <RouterContext value={value}>{children}</RouterContext>
}
