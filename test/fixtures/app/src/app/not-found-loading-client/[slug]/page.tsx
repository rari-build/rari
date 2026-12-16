import type { PageProps } from 'rari'
import { notFound } from 'rari'

export default async function PostPage({ params }: PageProps<{ readonly slug: string }>) {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 500)
  })
  if (params.slug === 'missing') notFound()

  return (
    <div>
      <h1 data-testid="server-page">{params.slug}</h1>
      <a href="/not-found-loading-client/interactive" data-testid="to-interactive">
        Client page
      </a>
    </div>
  )
}
