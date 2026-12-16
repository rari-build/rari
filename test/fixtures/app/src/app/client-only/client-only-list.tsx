'use client'

import { use } from 'react'
import { browser } from 'react-dom'

export default function ClientOnlyList() {
  use(browser())

  return <p data-testid="client-only">Rendered in the browser</p>
}
