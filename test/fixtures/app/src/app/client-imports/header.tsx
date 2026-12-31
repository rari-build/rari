'use client'

import { useState } from 'react'
import { Logo } from './index'

export function Header() {
  const [count, setCount] = useState(1)

  return (
    <>
      <Logo count={count} />
      <button
        type="button"
        onClick={() => {
          setCount(count + 1)
        }}
      >
        Add a letter
      </button>
    </>
  )
}
