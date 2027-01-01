import type { ReactNode } from 'react'
import { headers } from 'rari/headers'

export default async function LayoutReadsRequest({ children }: Readonly<{ children: ReactNode }>) {
  const requestHeaders = await headers()

  return (
    <section>
      <p data-testid="layout-visitor">{requestHeaders.get('x-visitor') ?? 'none'}</p>
      {children}
    </section>
  )
}
