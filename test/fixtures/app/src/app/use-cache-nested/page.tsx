import type { Metadata } from 'rari'
import { cookies } from 'rari/headers'

// oxlint-disable-next-line typescript/require-await async is required for the 'use cache' transform
async function topLevelArrow(value: string) {
  'use cache'
  return `${value}/${crypto.randomUUID()}`
}

export default async function UseCacheNestedPage() {
  const session = (await cookies()).get('session')?.value ?? 'none'
  const label = (value: string) => `${session}:${value}`

  // oxlint-disable-next-line typescript/require-await async is required for the 'use cache' transform
  async function declared(suffix = session) {
    'use cache'
    return `${session}/${suffix}/${crypto.randomUUID()}`
  }

  // oxlint-disable-next-line typescript/require-await async is required for the 'use cache' transform
  const arrow = async (value: string) => {
    'use cache'
    return `${label(value)}/${crypto.randomUUID()}`
  }

  const readCookies = async () => {
    'use cache'
    return (await cookies()).get('session')?.value ?? 'none'
  }

  return (
    <div>
      <h1>use cache nested Test</h1>
      <p data-testid="declared">{await declared()}</p>
      <p data-testid="declared-again">{await declared()}</p>
      <p data-testid="arrow">{await arrow('x')}</p>
      <p data-testid="arrow-again">{await arrow('x')}</p>
      <p data-testid="arrow-other">{await arrow('y')}</p>
      <p data-testid="top-level-arrow">{await topLevelArrow('shared')}</p>
      <p data-testid="top-level-arrow-again">{await topLevelArrow('shared')}</p>
      <p data-testid="cookies">
        {await readCookies().catch((error: unknown) =>
          error instanceof Error ? error.message : 'unknown error',
        )}
      </p>
    </div>
  )
}

export const metadata: Metadata = {
  title: 'use cache nested Test',
}
