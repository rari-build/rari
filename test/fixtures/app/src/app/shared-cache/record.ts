import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { cacheLife, cacheTag } from '@rari/use-cache/runtime/cache-wrapper'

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
