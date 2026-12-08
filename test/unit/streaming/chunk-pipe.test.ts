import fs from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vite-plus/test'

type ReadResult = { done: true; value?: undefined } | { done: false; value: Uint8Array }

interface Reader {
  read: () => Promise<ReadResult>
  cancel: (reason?: unknown) => Promise<void>
}

interface Destination {
  write: (chunk: Uint8Array | string) => boolean
  end: () => void
  flush: () => void
  destroy: (error?: unknown) => void
}

interface ChunkSource {
  getReader: () => Reader
  atFlushBoundary: () => boolean
}

interface ChunkPipe {
  destination: Destination
  source: ChunkSource
}

interface FizzCallbacks {
  onShellReady?: () => void
  onAllReady?: () => void
  onShellError?: (error: unknown) => void
}

type CreatePipe = (onCancel: (reason: unknown) => void) => ChunkPipe
type RenderHtml = (
  element: unknown,
  onError: (error: unknown) => void,
  waitForAll?: boolean,
) => Promise<{ source: ChunkSource; allReady: Promise<void> }>

const source = stripTypeScriptTypes(
  fs.readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../crates/rari/src/rendering/base/js/stream_utils.ts',
    ),
    'utf8',
  ),
)

const requireFromRari = createRequire(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../packages/rari/package.json'),
)

function isCreatePipe(value: unknown): value is CreatePipe {
  return typeof value === 'function'
}

function isRenderHtml(value: unknown): value is RenderHtml {
  return typeof value === 'function'
}

function load(fizz?: ((callbacks: Readonly<FizzCallbacks>) => void) | 'react') {
  const sandbox: Record<string, unknown> = { console, Promise, TextEncoder }
  sandbox.g = sandbox
  const piped: Readonly<Destination>[] = []
  if (fizz === 'react') {
    sandbox['~reactDomServer'] = requireFromRari('react-dom/server.node')
  } else if (fizz) {
    sandbox['~reactDomServer'] = {
      renderToPipeableStream: (_element: unknown, callbacks: Readonly<FizzCallbacks>) => {
        queueMicrotask(() => {
          fizz(callbacks)
        })
        return {
          pipe(destination: Readonly<Destination>) {
            piped.push(destination)
          },
          abort() {},
        }
      },
    }
  }
  vm.runInNewContext(source, sandbox)
  const createPipe = sandbox.rariCreateChunkPipe
  const renderHtml = sandbox.rariRenderHtmlChunks
  if (!isCreatePipe(createPipe) || !isRenderHtml(renderHtml))
    throw new TypeError('stream_utils.ts did not define the chunk pipe helpers')
  return { createPipe, renderHtml, piped }
}

const encoder = new TextEncoder()

async function readAll(reader: Readonly<Reader>): Promise<string[]> {
  const out: string[] = []
  for (;;) {
    const result = await reader.read()
    if (result.done) return out
    out.push(new TextDecoder().decode(result.value))
  }
}

describe('rariCreateChunkPipe', () => {
  it('can be loaded twice into one context, as both pipelines include it', () => {
    const sandbox: Record<string, unknown> = { console, Promise, TextEncoder }
    sandbox.g = sandbox
    vm.runInNewContext(source, sandbox)

    expect(() => {
      vm.runInNewContext(source, sandbox)
    }).not.toThrow()
  })

  it('delivers chunks in order whether reads come before or after writes', async () => {
    const { createPipe } = load()
    const { destination, source: chunks } = createPipe(() => {})
    const reader = chunks.getReader()
    const early = reader.read()
    destination.write(encoder.encode('a'))
    destination.write(encoder.encode('b'))
    destination.end()

    const first = await early
    expect(first.done ? null : new TextDecoder().decode(first.value)).toBe('a')
    expect(await readAll(reader)).toEqual(['b'])
  })

  it('joins chunks written before a read into one', async () => {
    const { createPipe } = load()
    const { destination, source: chunks } = createPipe(() => {})
    destination.write(encoder.encode('a'))
    destination.write(encoder.encode('b'))
    destination.write('c')
    destination.end()

    expect(await readAll(chunks.getReader())).toEqual(['abc'])
  })

  it('encodes string chunks, which React writes for large strings', async () => {
    const { createPipe } = load()
    const { destination, source: chunks } = createPipe(() => {})
    destination.write('héllo →')
    destination.end()

    expect(await readAll(chunks.getReader())).toEqual(['héllo →'])
  })

  it('settles overlapping reads in order and ends all of them', async () => {
    const { createPipe } = load()
    const { destination, source: chunks } = createPipe(() => {})
    const reader = chunks.getReader()
    const first = reader.read()
    const second = reader.read()
    const third = reader.read()
    destination.write(encoder.encode('a'))
    destination.write(encoder.encode('b'))
    destination.end()

    const decode = (result: Readonly<ReadResult>) =>
      result.done ? null : new TextDecoder().decode(result.value)
    expect(decode(await first)).toBe('a')
    expect(decode(await second)).toBe('b')
    expect(await third).toEqual({ done: true })
  })

  it('rejects every pending read when the render is destroyed', async () => {
    const { createPipe } = load()
    const { destination, source: chunks } = createPipe(() => {})
    const reader = chunks.getReader()
    const first = reader.read()
    const second = reader.read()
    destination.destroy(new Error('boom'))

    await expect(first).rejects.toThrow('boom')
    await expect(second).rejects.toThrow('boom')
  })

  it('rejects a pending read when the render is destroyed', async () => {
    const { createPipe } = load()
    const { destination, source: chunks } = createPipe(() => {})
    const pending = chunks.getReader().read()
    destination.destroy(new Error('boom'))

    await expect(pending).rejects.toThrow('boom')
  })

  it('aborts the render once when the reader cancels', async () => {
    const { createPipe } = load()
    const reasons: unknown[] = []
    const { destination, source: chunks } = createPipe(reason => {
      reasons.push(reason)
    })
    const reader = chunks.getReader()
    await reader.cancel('client left')
    await reader.cancel('again')
    destination.write(encoder.encode('late'))

    expect(reasons).toEqual(['client left'])
    expect(await reader.read()).toEqual({ done: true })
  })
})

describe('atFlushBoundary', () => {
  it('holds only once React has flushed and every byte has been read', async () => {
    const { createPipe } = load()
    const { destination, source: chunks } = createPipe(() => {})
    const reader = chunks.getReader()
    expect(chunks.atFlushBoundary()).toBe(false)

    destination.write('<div>')
    destination.flush()
    expect(chunks.atFlushBoundary()).toBe(false)

    await reader.read()
    expect(chunks.atFlushBoundary()).toBe(true)

    destination.write('<p>')
    expect(chunks.atFlushBoundary()).toBe(false)
  })

  it('only marks points between complete markup when React streams a boundary', async () => {
    const React = requireFromRari('react') as typeof import('react') // oxlint-disable-line typescript/no-unsafe-type-assertion
    let resolveData: (value: string) => void = () => {}
    const data = new Promise<string>(resolve => {
      resolveData = resolve
    })
    function Slow() {
      return React.createElement('p', null, React.use(data))
    }
    const element = React.createElement(
      'html',
      null,
      React.createElement('head', null),
      React.createElement(
        'body',
        null,
        React.createElement('main', null, 'shell'),
        React.createElement(
          React.Suspense,
          { fallback: React.createElement('span', null, 'loading') },
          React.createElement(Slow),
        ),
      ),
    )

    const { renderHtml } = load('react')
    const { source: chunks } = await renderHtml(element, () => {})
    const reader = chunks.getReader()
    const boundaries: string[] = []
    let html = ''
    let resolved = false
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      html += new TextDecoder().decode(result.value)
      if (chunks.atFlushBoundary()) boundaries.push(html)
      if (!resolved) {
        resolved = true
        setTimeout(() => {
          resolveData('late')
        }, 0)
      }
    }

    expect(html).toContain('late')
    expect(boundaries.length).toBeGreaterThanOrEqual(2)
    for (const prefix of boundaries) {
      expect(prefix.endsWith('>')).toBe(true)
      expect(prefix.split('<script').length).toBe(prefix.split('</script>').length)
      expect(prefix.split('<template').length).toBe(prefix.split('</template>').length)
    }
  })
})

describe('rariRenderHtmlChunks', () => {
  it('pipes at shell ready when streaming', async () => {
    const { renderHtml, piped } = load(callbacks => {
      callbacks.onShellReady?.()
    })
    await renderHtml(null, () => {})

    expect(piped).toHaveLength(1)
  })

  it('pipes only once everything is ready when waiting for all', async () => {
    let finish: () => void = () => {}
    const { renderHtml, piped } = load(callbacks => {
      callbacks.onShellReady?.()
      finish = () => callbacks.onAllReady?.()
    })
    const rendering = renderHtml(null, () => {}, true)
    await Promise.resolve()
    await Promise.resolve()
    expect(piped).toHaveLength(0)

    finish()
    await rendering
    expect(piped).toHaveLength(1)
  })
})
