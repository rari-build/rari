import type { Metadata } from 'rari'

export default function MetadataPerRequestPage() {
  return <h1>Metadata per request</h1>
}

export function generateMetadata(): Metadata {
  return { title: `Generated ${Math.random().toString(36).slice(2)}` }
}
