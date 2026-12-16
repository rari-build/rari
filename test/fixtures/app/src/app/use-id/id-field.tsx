'use client'

import { useEffect, useId, useRef } from 'react'

export default function IdField() {
  const id = useId()
  const ref = useRef<HTMLInputElement>(null)

  useEffect(() => {
    ref.current?.setAttribute('data-found', String(ref.current.id === id))
  }, [id])

  return <input ref={ref} id={id} data-testid="id-field" />
}
