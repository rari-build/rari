import { createTemporaryReferenceSet, encodeReply } from 'react-server-dom-webpack/client'
import { encodeFormData } from './encode-form-data'

const PLACEHOLDER = '"$T"'

export interface EncodedCacheKey {
  readonly text: string
  readonly complete: boolean
}

function describe(value: unknown): readonly string[] | undefined {
  if (value instanceof RegExp) return ['RegExp', value.source, value.flags]

  const name = typeof value === 'symbol' ? Symbol.keyFor(value) : undefined
  return name === undefined ? undefined : ['Symbol', name]
}

function describePlaceholders(references: unknown): string[] {
  if (!(references instanceof Map)) return []

  return Array.from(references as ReadonlyMap<unknown, unknown>).flatMap(([path, value]) => {
    const description = describe(value)
    return description ? [JSON.stringify([path, ...description])] : []
  })
}

export async function encodeCacheKeyParts(parts: readonly unknown[]): Promise<EncodedCacheKey> {
  const temporaryReferences = createTemporaryReferenceSet()
  const encoded = await encodeReply(parts, { temporaryReferences })
  const text = typeof encoded === 'string' ? encoded : await encodeFormData(encoded)
  const described = describePlaceholders(temporaryReferences)
  const placeholders = text.split(PLACEHOLDER).length - 1

  return { text: [text, ...described].join('\n'), complete: placeholders === described.length }
}
