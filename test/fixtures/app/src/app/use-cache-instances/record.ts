import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { cacheLife, cacheTag } from '@rari/use-cache/runtime/cache-wrapper'

export const RECORD_TAG = 'use-cache-instances'

export function recordPath(): string {
  return process.env.USE_CACHE_INSTANCES_RECORD ?? ''
}

async function readRecord(): Promise<string> {
  return recordPath() === '' ? 'none' : readFile(recordPath(), 'utf8')
}

export async function readRemote() {
  'use cache: remote'
  cacheTag(RECORD_TAG)
  cacheLife('hours')
  return readRecord()
}

export async function readInMemory() {
  'use cache'
  cacheTag(RECORD_TAG)
  cacheLife('hours')
  return readRecord()
}
