'use client'

import type { PageProps } from 'rari'
import { useState } from 'react'

export default function InteractivePage({ searchParams }: PageProps) {
  const [count, setCount] = useState(0)

  return (
    <button
      type="button"
      data-testid="client-page"
      onClick={() => {
        setCount(count + 1)
      }}
    >
      Page {String(searchParams.from ?? 'none')} {count}
    </button>
  )
}
