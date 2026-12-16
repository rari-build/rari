'use client'

import { useState } from 'react'

export default function ClientNotFound() {
  const [count, setCount] = useState(0)

  return (
    <button
      type="button"
      data-testid="client-not-found"
      onClick={() => {
        setCount(count + 1)
      }}
    >
      Not found {count}
    </button>
  )
}
