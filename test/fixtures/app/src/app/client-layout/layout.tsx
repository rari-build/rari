'use client'

import type { LayoutProps } from 'rari'
import { useState } from 'react'

export default function ClientLayout({ children, pathname }: LayoutProps) {
  const [count, setCount] = useState(0)

  return (
    <section data-testid="client-layout">
      <button
        type="button"
        data-testid="client-layout-button"
        onClick={() => {
          setCount(count + 1)
        }}
      >
        Layout {count}
      </button>
      <span data-testid="client-layout-pathname">{pathname}</span>
      {children}
    </section>
  )
}
