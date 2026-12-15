'use client'

import type { ReactNode } from 'react'
import { ViewTransition } from 'react'

const navEnter = {
  'nav-forward': 'rari-page-vt-enter',
  'nav-traverse': 'rari-page-vt-enter',
  'nav-replace': 'rari-page-vt-enter',
  'default': 'none',
} as const

const navExit = {
  'nav-forward': 'rari-page-vt-exit',
  'nav-traverse': 'rari-page-vt-exit',
  'nav-replace': 'rari-page-vt-exit',
  'default': 'none',
} as const

export function LoadingReveal({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <ViewTransition exit="rari-reveal-exit" default="none">
      {children}
    </ViewTransition>
  )
}

export function PageTransition({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <ViewTransition enter={navEnter} exit={navExit} default="none">
      <ViewTransition enter="rari-reveal-enter" default="none">
        <div className="rari-page-shell">{children}</div>
      </ViewTransition>
    </ViewTransition>
  )
}
