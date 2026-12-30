import { writeFile } from 'node:fs/promises'
import { revalidateTag } from 'rari/cache'
import { readRemote, RECORD_TAG, recordPath } from '@/app/use-cache-instances/record'

export async function GET(_request: Request) {
  return new Response(await readRemote())
}

export async function POST(request: Request) {
  if (recordPath() === '') return new Response(null, { status: 404 })

  await writeFile(recordPath(), await request.text())
  await revalidateTag(RECORD_TAG)
  return new Response(null, { status: 204 })
}
