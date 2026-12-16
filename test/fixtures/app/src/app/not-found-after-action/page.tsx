import { notFound } from 'rari'
import { cookies } from 'rari/headers'
import { removePost } from './actions'

export default async function RemovablePostPage() {
  const store = await cookies()
  if (store.get('post-removed') != null) notFound()

  return (
    <form action={removePost}>
      <h1 data-testid="removable-post">Post</h1>
      <button type="submit" data-testid="remove-post">
        Remove
      </button>
    </form>
  )
}
