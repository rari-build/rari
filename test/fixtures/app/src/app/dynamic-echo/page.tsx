import { headers } from 'rari/headers'

export default async function DynamicEchoPage() {
  const requestHeaders = await headers()

  return (
    <main>
      <h1>Dynamic echo</h1>
      <p data-testid="echo">{requestHeaders.get('x-echo') ?? 'missing'}</p>
    </main>
  )
}
