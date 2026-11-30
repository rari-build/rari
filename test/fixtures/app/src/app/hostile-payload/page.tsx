import { HOSTILE_STRINGS } from './payload'
import StringsList from './strings-list'

export default function HostilePayloadPage() {
  return (
    <main>
      <h1>Hostile payload</h1>
      <StringsList strings={HOSTILE_STRINGS} />
    </main>
  )
}
