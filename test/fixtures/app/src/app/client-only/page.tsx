import { Suspense } from 'react'
import ClientOnlyList from './client-only-list'

export default function ClientOnlyPage() {
  return (
    <Suspense>
      <ClientOnlyList />
    </Suspense>
  )
}
