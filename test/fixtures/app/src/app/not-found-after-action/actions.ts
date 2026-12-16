'use server'

import { cookies } from 'rari/headers'

export async function removePost(): Promise<void> {
  const store = await cookies()
  store.set('post-removed', '1')
}
