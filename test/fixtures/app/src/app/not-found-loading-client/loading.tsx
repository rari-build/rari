'use client'

import { useState } from 'react'

export default function ClientLoading() {
  const [label] = useState('Loading...')

  return <div data-testid="client-loading">{label}</div>
}
