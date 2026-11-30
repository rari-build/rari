'use client'

import { useSyncExternalStore } from 'react'

const subscribe = () => () => {}

export default function StringsList({ strings }: Readonly<{ strings: readonly string[] }>) {
  const hydrated = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )

  return (
    <ul data-testid="strings" data-hydrated={hydrated ? 'true' : undefined}>
      {strings.map(value => (
        <li key={value}>{value}</li>
      ))}
    </ul>
  )
}
