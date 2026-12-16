type RariChunkReadResult = { done: true; value?: undefined } | { done: false; value: Uint8Array }

interface RariChunkReader {
  read: () => Promise<RariChunkReadResult>
  cancel: (reason?: unknown) => Promise<void>
  releaseLock: () => void
}

interface RariChunkSource {
  getReader: () => RariChunkReader
  atFlushBoundary: () => boolean
}

interface RariPipeDestination {
  write: (chunk: Uint8Array | string) => boolean
  end: () => void
  flush: () => void
  destroy: (error?: unknown) => void
  on: () => RariPipeDestination
}

function rariCreateChunkPipe(onCancel: (reason: unknown) => void): {
  destination: RariPipeDestination
  source: RariChunkSource
} {
  const encoder = new TextEncoder()
  const queue: Uint8Array[] = []
  let ended = false
  let flushed = false
  let failure: { error: unknown } | null = null
  const waiting: PromiseWithResolvers<RariChunkReadResult>[] = []

  function takeQueued(): Uint8Array | undefined {
    if (queue.length <= 1) return queue.shift()
    const parts = queue.splice(0)
    let length = 0
    for (const part of parts) length += part.byteLength
    const joined = new Uint8Array(length)
    let offset = 0
    for (const part of parts) {
      joined.set(part, offset)
      offset += part.byteLength
    }
    return joined
  }

  function settle(): void {
    while (waiting.length > 0) {
      const value = takeQueued()
      if (value !== undefined) waiting.shift()?.resolve({ done: false, value })
      else if (failure) waiting.shift()?.reject(failure.error)
      else if (ended) waiting.shift()?.resolve({ done: true })
      else return
    }
  }

  const destination: RariPipeDestination = {
    write(chunk) {
      if (!ended) {
        flushed = false
        queue.push(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
        settle()
      }
      return true
    },
    flush() {
      flushed = true
    },
    end() {
      ended = true
      settle()
    },
    destroy(error) {
      if (!ended) failure = { error: error ?? new Error('[rari] render stream destroyed') }
      ended = true
      settle()
    },
    on() {
      return destination
    },
  }

  const reader: RariChunkReader = {
    async read() {
      if (waiting.length === 0) {
        const value = takeQueued()
        if (value !== undefined) return { done: false, value }
        if (failure) throw failure.error
        if (ended) return { done: true }
      }
      const pending = Promise.withResolvers<RariChunkReadResult>()
      waiting.push(pending)
      return pending.promise
    },
    async cancel(reason) {
      if (!ended) {
        ended = true
        queue.length = 0
        onCancel(reason)
      }
      settle()
      return Promise.resolve()
    },
    releaseLock() {},
  }

  return {
    destination,
    source: {
      getReader: () => reader,
      atFlushBoundary: () => flushed && queue.length === 0,
    },
  }
}

function rariIsNotFoundError(error: unknown): boolean {
  if (error == null || typeof error !== 'object') return false
  const digest: unknown = Reflect.get(error, 'digest')
  if (digest === 'RARI_NOT_FOUND') return true
  const message: unknown = Reflect.get(error, 'message')
  return message === 'RARI_NOT_FOUND'
}

function rariCreateNotFoundError(): Error {
  return Object.assign(new Error('RARI_NOT_FOUND'), { digest: 'RARI_NOT_FOUND' })
}

function rariErrorDigest(error: unknown): string | undefined {
  if (error == null || typeof error !== 'object') return undefined
  const digest: unknown = Reflect.get(error, 'digest')
  return typeof digest === 'string' ? digest : undefined
}

function rariRenderFlightChunks(
  element: unknown,
  bundlerConfig: unknown,
  options: Readonly<{ onError?: (error: unknown) => void; temporaryReferences?: unknown }>,
): RariChunkSource {
  const server = g['~flightServer']
  if (!server?.renderToPipeableStream) throw new Error('[rari] RSC renderer not loaded')

  let abort: (reason?: unknown) => void = () => {}
  const { destination, source } = rariCreateChunkPipe(reason => {
    abort(reason)
  })
  const rendering = server.renderToPipeableStream(element, bundlerConfig, {
    ...options,
    onError(error: unknown) {
      options.onError?.(error)
      return rariErrorDigest(error)
    },
  })
  abort = rendering.abort
  rendering.pipe(destination)
  return source
}

async function rariRenderHtmlChunks(
  element: unknown,
  onError: (error: unknown) => void,
  waitForAll: boolean | 'auto' = false,
  nonce = '',
): Promise<{ source: RariChunkSource; allReady: Promise<void>; suspended: boolean }> {
  const server = g['~reactDomServer']
  if (!server?.renderToPipeableStream) throw new Error('[rari] Fizz renderer not loaded')

  const shell = Promise.withResolvers<{
    source: RariChunkSource
    allReady: Promise<void>
    suspended: boolean
  }>()
  const allReady = Promise.withResolvers<void>()
  let abort: (reason?: unknown) => void = () => {}
  let piped = false
  let allReadyFired = false
  const { destination, source } = rariCreateChunkPipe(reason => {
    abort(reason)
  })
  const start = (suspended: boolean) => {
    if (piped) return
    piped = true
    rendering.pipe(destination)
    shell.resolve({ source, allReady: allReady.promise, suspended })
  }
  const rendering = server.renderToPipeableStream(element, {
    nonce: nonce === '' ? undefined : nonce,
    onShellReady() {
      if (waitForAll === false) start(true)
      else if (waitForAll === 'auto')
        queueMicrotask(() => {
          if (!allReadyFired) start(true)
        })
    },
    onShellError(error: unknown) {
      shell.reject(error)
      allReady.reject(error)
    },
    onAllReady() {
      allReadyFired = true
      allReady.resolve()
      if (waitForAll !== false) start(false)
    },
    onError,
  })
  abort = rendering.abort
  allReady.promise.catch(() => {})
  return shell.promise
}

async function readChunksToUint8Array(source: Readonly<RariChunkSource>): Promise<Uint8Array> {
  const reader = source.getReader()
  const chunks: Uint8Array[] = []
  let totalLength = 0

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    totalLength += value.byteLength
  }

  if (chunks.length === 1) return chunks[0]
  const fullBuffer = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    fullBuffer.set(chunk, offset)
    offset += chunk.byteLength
  }
  return fullBuffer
}
