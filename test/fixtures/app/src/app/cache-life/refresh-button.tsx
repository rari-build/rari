'use client'

import { useRouter } from 'rari/router'

export function RefreshButton() {
  const router = useRouter()
  return (
    <button type="button" onClick={router.refresh}>
      refresh
    </button>
  )
}
