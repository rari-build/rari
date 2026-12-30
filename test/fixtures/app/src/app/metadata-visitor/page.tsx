import type { Metadata } from 'rari'
import { headers } from 'rari/headers'

export async function generateMetadata(): Promise<Metadata> {
  return { title: `Hello ${(await headers()).get('x-visitor') ?? 'none'}` }
}

export default function MetadataVisitorPage() {
  return <h1>Only the title depends on the visitor</h1>
}
