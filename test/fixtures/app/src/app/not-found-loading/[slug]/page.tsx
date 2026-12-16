import type { PageProps } from 'rari'
import { notFound } from 'rari'

export default function PostPage({ params }: PageProps<{ readonly slug: string }>) {
  const { slug } = params
  if (slug === 'missing') notFound()

  return (
    <div>
      <h1 data-testid="post-title">{slug}</h1>
      <a href="/not-found-loading/missing" data-testid="to-missing">
        Missing post
      </a>
      {slug === 'missing-part' && <MissingPart />}
      {slug === 'broken' && <BrokenPart />}
    </div>
  )
}

async function MissingPart(): Promise<never> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 300)
  })
  notFound()
}

function BrokenPart(): never {
  throw new Error('Broken post')
}
