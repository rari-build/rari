import { headers } from 'rari/headers'

async function pause(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

export default async function ConcurrentEchoPage() {
  await pause(5)
  const requestHeaders = await headers()
  const value = requestHeaders.get('x-echo') ?? 'missing'
  await pause(Number(value.split('-').at(-1) ?? 0) % 7)

  return (
    <main>
      <h1>Concurrent echo</h1>
      <p data-testid="echo">{value}</p>
    </main>
  )
}
