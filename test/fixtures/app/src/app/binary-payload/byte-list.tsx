'use client'

import { useSyncExternalStore } from 'react'

const subscribe = () => () => {}

// oxlint-disable-next-line typescript/prefer-readonly-parameter-types
export default function ByteList({ bytes }: Readonly<{ bytes: Uint8Array }>) {
  const hydrated = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )

  return (
    <p data-testid="bytes" data-hydrated={hydrated ? 'true' : undefined}>
      {Array.from(bytes).join(',')}
    </p>
  )
}
