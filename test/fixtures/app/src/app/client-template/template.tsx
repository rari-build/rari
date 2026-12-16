'use client'

import type { ReactNode } from 'react'
import { useState } from 'react'

export default function ClientTemplate({ children }: Readonly<{ children: ReactNode }>) {
  const [count, setCount] = useState(0)

  return (
    <section>
      <button
        type="button"
        data-testid="client-template-button"
        onClick={() => {
          setCount(count + 1)
        }}
      >
        Template {count}
      </button>
      {children}
    </section>
  )
}
