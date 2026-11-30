import type { Metadata, PageProps } from 'rari'

export function getData({ params }: PageProps) {
  if (params.slug === 'missing') return { notFound: true }

  return { props: {} }
}

export const metadata: Metadata = {
  title: 'Data not found fixture',
}

export default function DataNotFoundPage({ params }: PageProps) {
  return <h1 data-testid="data-slug">{String(params.slug)}</h1>
}
