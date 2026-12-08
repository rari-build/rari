'use client'

import { usePathname, useSearchParams } from 'rari/router'
import { useSyncExternalStore } from 'react'

function subscribe(): () => void {
  return () => {}
}

export function PathnameLabel() {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const hydrated = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )

  return (
    <p data-testid="router-pathname" data-hydrated={hydrated ? 'true' : 'false'}>
      Pathname: {pathname} (query: {searchParams.get('q') ?? 'none'})
    </p>
  )
}
