import { writeFile } from 'node:fs/promises'
import process from 'node:process'
import { revalidatePath, revalidateTag } from '@rari/use-cache/runtime/cache-wrapper'
import { recordPath, SHARED_TAG } from '@/app/shared-cache/record'

const NOT_FOUND = 404

export async function GET(_request: Request) {
  const source = process.env.SHARED_CACHE_SOURCE ?? ''
  if (source === '') return new Response(null, { status: NOT_FOUND })
  return fetch(source, { rari: { revalidate: 300, tags: [SHARED_TAG] } })
}

export async function POST(request: Request) {
  if (recordPath() === '') return new Response(null, { status: NOT_FOUND })

  await writeFile(recordPath(), await request.text())
  const revalidatedPath = new URL(request.url).searchParams.get('path')
  await (revalidatedPath == null ? revalidateTag(SHARED_TAG) : revalidatePath(revalidatedPath))
  return new Response(null, { status: 204 })
}
