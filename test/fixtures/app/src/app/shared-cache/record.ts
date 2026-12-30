import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { cacheLife, cacheTag } from 'rari/cache'

export const SHARED_TAG = 'shared-cache'

export function recordPath(): string {
  return process.env.SHARED_CACHE_RECORD ?? ''
}

export async function readRecord() {
  'use cache'
  cacheTag(SHARED_TAG)
  cacheLife('hours')
  return recordPath() === '' ? 'none' : readFile(recordPath(), 'utf8')
}
