import type { Metadata } from 'rari'

const timeFormat = new Intl.DateTimeFormat('en', { timeStyle: 'medium' })

export default function HomePage() {
  return (
    <main>
      <h1>Custom cache handler</h1>
      <p>{`Rendered at ${timeFormat.format()}`}</p>
      <p>Restart the server and reload: the time stays the same until the page expires.</p>
    </main>
  )
}

export const metadata: Metadata = {
  title: 'Custom cache handler',
}
