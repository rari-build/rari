import type { Metadata } from 'rari'
import type { CookieStore } from 'rari/headers'
import { cookies } from 'rari/headers'
import { cache } from 'react'

let calls = 0

function countCall(): number {
  calls += 1
  return calls
}

const getRememberedSession = cache(async () => ({
  session: (await cookies()).get('session')?.value ?? 'none',
}))

// oxlint-disable-next-line typescript/require-await async is required for the 'use cache' transform
async function fromValue(session: string) {
  'use cache'
  return `${session}/${countCall()}`
}

// oxlint-disable-next-line typescript/require-await async is required for the 'use cache' transform
async function fromStore(store: CookieStore) {
  'use cache'
  return store.get('session')?.value ?? 'none'
}

async function fromReactCache() {
  'use cache'
  return (await getRememberedSession()).session
}

// oxlint-disable-next-line typescript/require-await async is required for the 'use cache' transform
async function CachedGreeting({ name }: Readonly<{ name: string }>) {
  'use cache'
  return <p data-testid="component">{name}</p>
}

async function resultOrError(run: () => Promise<string>): Promise<string> {
  try {
    return await run()
  } catch (error) {
    return error instanceof Error ? error.message : 'unknown error'
  }
}

async function Remembered() {
  await getRememberedSession()
  return <p data-testid="remembered">{await resultOrError(fromReactCache)}</p>
}

export default async function UseCacheSessionPage() {
  const store = await cookies()
  const { session } = await getRememberedSession()

  return (
    <div>
      <h1>use cache session Test</h1>
      <p data-testid="value">{await fromValue(session)}</p>
      <p data-testid="store">{await resultOrError(async () => fromStore(store))}</p>
      <Remembered />
      <CachedGreeting name={session} />
    </div>
  )
}

export const metadata: Metadata = {
  title: 'use cache session Test',
}
