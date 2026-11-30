import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vite-plus/test'

type FlightItem = { type: 'line'; line: string } | { type: 'binary'; b64: string }
type BinaryItem = Extract<FlightItem, { type: 'binary' }>

const isBinary = (item: Readonly<FlightItem>): item is BinaryItem => item.type === 'binary'

interface LiveFlightSource {
  consumeChunk: (value: Uint8Array) => void
  markStreamEnd: () => void
  tryDrainNext: () => FlightItem | null
}

function isFlightSourceFactory(value: unknown): value is () => LiveFlightSource {
  return typeof value === 'function'
}

function loadCreateLiveFlightSource(): () => LiveFlightSource {
  const sourcePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../crates/rari/src/rendering/layout/js/streaming_fizz.ts',
  )
  const source = stripTypeScriptTypes(fs.readFileSync(sourcePath, 'utf8'))
  const hook = 'rari.pumpRscElementStream = pumpRscElementStream'
  if (!source.includes(hook)) throw new Error(`streaming_fizz.ts no longer contains "${hook}"`)
  const exposed = source.replace(
    hook,
    `${hook}\n  rari.createLiveFlightSource = rariCreateLiveFlightSource`,
  )

  const sandbox: Record<string, unknown> = { TextDecoder, TextEncoder, btoa, console }
  sandbox.g = sandbox
  vm.runInNewContext(exposed, sandbox)
  const rari = sandbox['~rari']
  const create: unknown =
    typeof rari === 'object' && rari !== null
      ? Reflect.get(rari, 'createLiveFlightSource')
      : undefined
  if (!isFlightSourceFactory(create))
    throw new TypeError('failed to load rariCreateLiveFlightSource from streaming_fizz.ts')

  return create
}

const createLiveFlightSource = loadCreateLiveFlightSource()
const encoder = new TextEncoder()

function embed(chunks: readonly Uint8Array[]): FlightItem[] {
  const source = createLiveFlightSource()
  for (const chunk of chunks) source.consumeChunk(chunk)
  source.markStreamEnd()
  const items: FlightItem[] = []
  for (let item = source.tryDrainNext(); item; item = source.tryDrainNext()) items.push(item)

  return items
}

function splitInto(bytes: Uint8Array, size: number): Uint8Array[] {
  const chunks: Uint8Array[] = []
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size))

  return chunks
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }

  return out
}

const decodeB64 = (b64: string) => Uint8Array.from(atob(b64), char => char.charCodeAt(0))

const TEXT_ROWS = [
  '1:I["/assets/table.js",["table"],"Table"]',
  '2:[{"id":"a1","name":"first"},{"id":"b2","name":"second"}]',
  '0:["$","$L1",null,{"rows":"$2"}]',
]

describe('flight embed', () => {
  it('embeds a text payload once, with no binary copy', () => {
    const payload = encoder.encode(`${TEXT_ROWS.join('\n')}\n`)
    const items = embed(splitInto(payload, 7))

    expect(items.every(item => item.type === 'line')).toBe(true)
    expect(items.map(item => (item.type === 'line' ? item.line : '')).sort()).toEqual(
      [...TEXT_ROWS].sort(),
    )
  })

  it('keeps a final row that has no trailing newline', () => {
    const items = embed([encoder.encode(TEXT_ROWS.join('\n'))])

    expect(items.every(item => item.type === 'line')).toBe(true)
    expect(items).toHaveLength(TEXT_ROWS.length)
  })

  it('falls back to binary when a large text row contains newlines', () => {
    const text = 'line one\nline two\n'
    const payload = encoder.encode(`1:T${encoder.encode(text).length.toString(16)},${text}0:"$1"\n`)
    const binary = embed([payload]).filter(isBinary)

    expect(binary).toHaveLength(1)
    expect(decodeB64(binary[0].b64)).toEqual(payload)
  })

  it('falls back to binary when row IDs repeat, since the text rows lose one', () => {
    const rows = [':HL["/a.css","style"]', ':HL["/b.css","style"]', ...TEXT_ROWS]
    const payload = encoder.encode(`${rows.join('\n')}\n`)
    const binary = embed([payload]).filter(isBinary)

    expect(binary).toHaveLength(1)
    expect(decodeB64(binary[0].b64)).toEqual(payload)
  })

  it('falls back to binary for typed array rows, keeping the exact bytes', () => {
    const raw = new Uint8Array([0xff, 0x0a, 0x00, 0xc3, 0x28, 0x0a])
    const payload = concat([
      encoder.encode(`1:o${raw.length.toString(16)},`),
      raw,
      encoder.encode('0:"$o1"\n'),
    ])
    const binary = embed([payload]).filter(isBinary)

    expect(binary).toHaveLength(1)
    expect(decodeB64(binary[0].b64)).toEqual(payload)
  })

  it('base64-encodes binary payloads larger than one encoding chunk', () => {
    const raw = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 31) % 256)
    const payload = concat([
      encoder.encode(`1:o${raw.length.toString(16)},`),
      raw,
      encoder.encode('0:"$o1"\n'),
    ])
    const binary = embed(splitInto(payload, 4096)).filter(isBinary)

    expect(binary).toHaveLength(1)
    expect(decodeB64(binary[0].b64)).toEqual(payload)
  })
})
