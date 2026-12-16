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

type FormatFlightItems = (items: ReadonlyArray<Readonly<FlightItem>>, nonce: string) => string

type FinishStaticDocument = (fizzHtml: string, headContent: string, bodyInjection: string) => string

type FinishStaticDocumentBytes = (
  fizzBytes: Uint8Array,
  headContent: string,
  bodyInjection: string,
) => Uint8Array

interface FlightInternals {
  createLiveFlightSource: () => LiveFlightSource
  formatFlightItems: FormatFlightItems
  finishStaticDocument: FinishStaticDocument
  finishStaticDocumentBytes: FinishStaticDocumentBytes
  stripLeadingDoctype: (html: string) => string
  findClosingHeadTag: (html: string) => number
}

function isFlightSourceFactory(value: unknown): value is () => LiveFlightSource {
  return typeof value === 'function'
}

function isFormatFlightItems(value: unknown): value is FormatFlightItems {
  return typeof value === 'function'
}

function isFinishStaticDocument(value: unknown): value is FinishStaticDocument {
  return typeof value === 'function'
}

function isFinishStaticDocumentBytes(value: unknown): value is FinishStaticDocumentBytes {
  return typeof value === 'function'
}

function isStringTransform(value: unknown): value is (html: string) => string {
  return typeof value === 'function'
}

function isOffsetLookup(value: unknown): value is (html: string) => number {
  return typeof value === 'function'
}

function loadFlightInternals(): FlightInternals {
  const sourcePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../crates/rari/src/rendering/layout/js/streaming_fizz.ts',
  )
  const source = stripTypeScriptTypes(fs.readFileSync(sourcePath, 'utf8'))
  const hook = 'rari.pumpFlightStream = pumpFlightStream'
  if (!source.includes(hook)) throw new Error(`streaming_fizz.ts no longer contains "${hook}"`)
  const exposed = source.replace(
    hook,
    `${hook}\n  rari.createLiveFlightSource = rariCreateLiveFlightSource\n  rari.formatFlightItems = rariFormatFlightItems\n  rari.finishStaticDocument = rariFinishStaticDocument\n  rari.finishStaticDocumentBytes = rariFinishStaticDocumentBytes\n  rari.stripLeadingDoctype = rariStripLeadingDoctype\n  rari.findClosingHeadTag = rariFindClosingHeadTag`,
  )

  const sandbox: Record<string, unknown> = {
    TextDecoder,
    TextEncoder,
    Uint8Array,
    btoa,
    console,
  }
  sandbox.g = sandbox
  vm.runInNewContext(exposed, sandbox)
  const rari = sandbox['~rari']
  const read = (name: string): unknown =>
    typeof rari === 'object' && rari !== null ? Reflect.get(rari, name) : undefined
  const create = read('createLiveFlightSource')
  const format = read('formatFlightItems')
  const finish = read('finishStaticDocument')
  const finishBytes = read('finishStaticDocumentBytes')
  const strip = read('stripLeadingDoctype')
  const findHead = read('findClosingHeadTag')
  if (
    !isFlightSourceFactory(create) ||
    !isFormatFlightItems(format) ||
    !isFinishStaticDocument(finish) ||
    !isFinishStaticDocumentBytes(finishBytes) ||
    !isStringTransform(strip) ||
    !isOffsetLookup(findHead)
  )
    throw new TypeError('failed to load flight internals from streaming_fizz.ts')

  return {
    createLiveFlightSource: create,
    formatFlightItems: format,
    finishStaticDocument: finish,
    finishStaticDocumentBytes: finishBytes,
    stripLeadingDoctype: strip,
    findClosingHeadTag: findHead,
  }
}

const {
  createLiveFlightSource,
  formatFlightItems,
  finishStaticDocument,
  finishStaticDocumentBytes,
  stripLeadingDoctype,
  findClosingHeadTag,
} = loadFlightInternals()

/** The static document assembly as it was before RARI-20, kept to pin its output. */
function legacyFinishStaticDocument(fizzHtml: string, headContent: string, injection: string) {
  let html = stripLeadingDoctype(fizzHtml)
  if (!html.trimStart().toLowerCase().startsWith('<!doctype')) html = `<!DOCTYPE html>\n${html}`

  if (headContent) {
    const headClose = findClosingHeadTag(html)
    if (headClose !== -1) html = `${html.slice(0, headClose)}${headContent}${html.slice(headClose)}`
  }

  const bodyClose = html.lastIndexOf('</body>')
  if (bodyClose === -1) return `${html}${injection}`

  return `${html.slice(0, bodyClose)}${injection}\n${html.slice(bodyClose)}`
}

/** Runs the emitted scripts the way a browser would and returns the queue. */
function runEmbedScripts(html: string): unknown[] {
  const self: { __rari_f?: unknown[] } = {}
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script[^>]*>/gi))
    vm.runInNewContext(match[1], { self })

  return self.__rari_f ?? []
}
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

describe('static document assembly', () => {
  const documents = [
    '<!DOCTYPE html><html><head><title>T</title></head><body><main>x</main></body></html>',
    '<!doctype html>\n<html><HEAD></HEAD><body><p>a</p></body></html>',
    '  <html><head></head><body>leading space, no doctype</body></html>',
    '<html><body>no head</body></html>',
    '<html><head></head>no body close',
    '<!DOCTYPE html><!DOCTYPE html><html><head></head><body></body></html>',
    '<html><head><script>const s = "</head>"</script></head><body></body></html>',
    '<html><head></head><body><template></body></template></body></html>',
    '',
  ]
  const heads = ['', '<script src="/entry.js"></script>', '<link rel="stylesheet" href="/a.css">']
  const injections = ['', '<script>(self.__rari_f=self.__rari_f||[]).push(0)</script>']

  it('produces the same document as before for every combination', () => {
    for (const fizzHtml of documents)
      for (const head of heads)
        for (const injection of injections)
          expect(finishStaticDocument(fizzHtml, head, injection)).toBe(
            legacyFinishStaticDocument(fizzHtml, head, injection),
          )
  })

  it('assembles the same document from Fizz bytes as from the decoded string', () => {
    const decoder = new TextDecoder()
    const rawHeadCloses = '<script>"</head>"</script>'.repeat(12)
    const byteDocuments = [
      ...documents,
      '<!DOCTYPE html><html><head><title>→ é 😀</title></head><body><a>View →</a></body></html>',
      '  <!DOCTYPE html>\n<html><head><!-- </head> --></head><body>→</body></html>',
      `<!DOCTYPE html><html><head>${rawHeadCloses}</head><body>many raw candidates</body></html>`,
      '<!DOCTYPE html><html><head></head><body>→</body><p>after</p></html>',
      '<html><body></body></html><head></head>',
    ]
    const byteInjections = [...injections, '<script>push("→ \\u003c/script")</script>']

    for (const fizzHtml of byteDocuments)
      for (const head of [...heads, '<meta name="x" content="→">'])
        for (const injection of byteInjections)
          expect(
            decoder.decode(finishStaticDocumentBytes(encoder.encode(fizzHtml), head, injection)),
          ).toBe(finishStaticDocument(fizzHtml, head, injection))
  })
})

describe('closing head tag lookup', () => {
  it.each([
    ['a plain head', '<html><head>', '</head><body></head>'],
    ['upper-case tags', '<HTML><HEAD><TITLE></head></TITLE>', '</HEAD><BODY>'],
    ['a comment', '<head><!-- </head> <script> -->', '</head>'],
    ['a comment opener inside a script', '<head><script>"<!--"</script>', '</head><!-- -->'],
    ['every text-only element', '<head><style></head></style><title></head></title>', '</head>'],
    ['a self-closing tag', '<head><script src="/a.js"/>', '</head>'],
    ['a tag that only starts like one', '<head><titles>', '</head></titles>'],
  ])('finds it past %s', (_name, before, after) => {
    expect(findClosingHeadTag(before + after)).toBe(before.length)
  })

  it.each(['', '<html><body>', '<head><!-- </head>', '<head><script></head>', '<head><script'])(
    'reports none in %j',
    html => {
      expect(findClosingHeadTag(html)).toBe(-1)
    },
  )

  it('starts from the beginning on every call', () => {
    expect(findClosingHeadTag('<head><title>long</title></head>')).toBe(25)
    expect(findClosingHeadTag('</head>')).toBe(0)
  })
})

describe('flight embed script tags', () => {
  it('groups consecutive rows into one script tag', () => {
    const items: FlightItem[] = TEXT_ROWS.map(line => ({ type: 'line', line }))
    const html = formatFlightItems(items, '')

    expect(html.match(/<script/g)).toHaveLength(1)
    expect(runEmbedScripts(html)).toEqual([`${TEXT_ROWS.join('\n')}\n`])
  })

  it('starts a new tag only around binary chunks', () => {
    const items: FlightItem[] = [
      { type: 'line', line: TEXT_ROWS[0] },
      { type: 'line', line: TEXT_ROWS[1] },
      { type: 'binary', b64: 'AAEC' },
      { type: 'line', line: TEXT_ROWS[2] },
    ]
    const html = formatFlightItems(items, 'n0nce')

    expect(html.match(/<script nonce="n0nce">/g)).toHaveLength(3)
    expect(runEmbedScripts(html)).toEqual([
      `${TEXT_ROWS[0]}\n${TEXT_ROWS[1]}\n`,
      [2, 'AAEC'],
      `${TEXT_ROWS[2]}\n`,
    ])
  })

  it('round-trips text that could break out of or alter an inline script', () => {
    const hostile = [
      '1:"</script><script>alert(1)</script>"',
      '2:"<!-- comment --> and <!--<script>"',
      '3:"line\u2028separator\u2029paragraph"',
      '4:"quotes \\"double\\" \'single\' `back` and \\\\ backslash"',
      '5:"emoji 🎉 accents café CJK 漢字 lone \uD800 surrogate"',
    ]
    const html = formatFlightItems(
      hostile.map(line => ({ type: 'line', line })),
      '',
    )
    const body = html.slice(html.indexOf('>') + 1, html.lastIndexOf('</script>'))

    expect(body).not.toContain('<')
    expect(body).not.toMatch(/[\u2028\u2029]/)
    expect(runEmbedScripts(html)).toEqual([`${hostile.join('\n')}\n`])
  })
})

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
