import type { Metadata } from 'rari'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { readRecord } from '../record'

export default async function SharedCachePage() {
  const record = await readRecord()
  const server = process.env.SHARED_CACHE_SERVER ?? 'none'
  return <p>{`record=${record} render=${server}/${randomUUID()};`}</p>
}

export const metadata: Metadata = {
  title: 'Shared cache Test',
}
