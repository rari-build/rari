import type { Metadata } from 'rari'
import { cookies, headers } from 'rari/headers'

let calls = 0

function countCall(): number {
  calls += 1
  return calls
}

async function getVisitor() {
  'use cache: private'
  const session = (await cookies()).get('session')?.value ?? 'none'
  const visitor = (await headers()).get('x-visitor') ?? 'none'
  return `${session}/${visitor}/${countCall()}`
}

export default async function UseCachePrivatePage() {
  const first = await getVisitor()
  const second = await getVisitor()

  return (
    <div>
      <h1>use cache: private Test</h1>
      <p data-testid="first">{first}</p>
      <p data-testid="second">{second}</p>
    </div>
  )
}

export const metadata: Metadata = {
  title: 'use cache: private Test',
}
