import type { Metadata } from 'rari'
import { cookies } from 'rari/headers'

async function getSession() {
  'use cache'
  return (await cookies()).get('session')?.value ?? 'none'
}

async function readSession(): Promise<string> {
  try {
    return await getSession()
  } catch (error) {
    return error instanceof Error ? error.message : 'unknown error'
  }
}

export default async function UseCacheRequestDataPage() {
  return (
    <div>
      <h1>use cache request data Test</h1>
      <p data-testid="session">{await readSession()}</p>
    </div>
  )
}

export const metadata: Metadata = {
  title: 'use cache request data Test',
}
