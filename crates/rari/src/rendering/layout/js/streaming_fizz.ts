// oxlint-disable typescript/prefer-readonly-parameter-types
;(() => {
  if (typeof g['~rari']?.renderStreamingDocument === 'function') return

  const flightStreamPromises = new WeakMap<ReadableStream, Promise<unknown>>()

  function rariFlightRenderOptions(onError: (error: unknown) => void) {
    return {
      onError(error: unknown): string | undefined {
        onError(error)
        if (error == null || typeof error !== 'object') return undefined
        const digest: unknown = Reflect.get(error, 'digest')
        return typeof digest === 'string' ? digest : undefined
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
    const error = new Error('RARI_NOT_FOUND')
    Reflect.set(error, 'digest', 'RARI_NOT_FOUND')
    return error
  }

  function rariThrowIfCaughtNotFound(caughtErrors: readonly unknown[]): void {
    if (caughtErrors.some(rariIsNotFoundError)) throw rariCreateNotFoundError()
  }

  function rariStreamLog(phase: string, detail?: string) {
    // Hot-path logging adds Deno-op cost under concurrent streams; keep off by default.
    if (!g.RARI_STREAM_DEBUG) return
    const message =
      detail != null && detail !== '' ? `[streaming] ${phase}: ${detail}` : `[streaming] ${phase}`
    try {
      Deno.core.ops.op_internal_log(message)
    } catch {
      console.error(message)
    }
  }

  function rariGetCurrentNonce(): string {
    try {
      const requestId = g['~rari']?.currentRequestId?.() ?? ''
      if (!requestId) return ''
      return Deno.core.ops.op_get_csp_nonce(requestId)
    } catch {
      return ''
    }
  }

  function rariScriptOpen(nonce: string): string {
    return nonce ? `<script nonce="${nonce}">` : '<script>'
  }

  type RariFlightItem = Readonly<{ type: 'line'; line: string } | { type: 'binary'; b64: string }>

  function rariFormatFlightItems(items: readonly RariFlightItem[], nonce: string): string {
    let out = ''
    let rows = ''
    for (const item of items) {
      if (item.type === 'line') {
        rows += `${item.line}\n`
        continue
      }
      if (rows) out += rariFormatFlightScriptPush(rows, nonce)
      rows = ''
      out += rariFormatFlightBinaryPush(item.b64, nonce)
    }
    if (rows) out += rariFormatFlightScriptPush(rows, nonce)

    return out
  }

  const RARI_LEADING_DOCTYPE = /^\s*<!doctype/i

  function rariStripLeadingDoctype(text: string): string {
    const match = /^\s*<!doctype[^>]*>/i.exec(text)
    if (!match) return text

    return text.slice(match[0].length)
  }

  const RARI_ENCODER = new TextEncoder()
  const RARI_DECODER = new TextDecoder()
  const RARI_EMPTY_BYTES = new Uint8Array(0)
  const RARI_NEWLINE_BYTES = RARI_ENCODER.encode('\n')
  const RARI_DOCTYPE_BYTES = RARI_ENCODER.encode('<!DOCTYPE html>\n')
  const RARI_TAG_END = 0x3e
  const RARI_TAG_OPEN = 0x3c
  const RARI_HEAD_CANDIDATE_LIMIT = 8

  function rariConcatBytes(parts: readonly Uint8Array[]): Uint8Array {
    if (parts.length === 1) return parts[0]
    let length = 0
    for (const part of parts) length += part.length
    const out = new Uint8Array(length)
    let offset = 0
    for (const part of parts) {
      out.set(part, offset)
      offset += part.length
    }
    return out
  }

  function rariDecodeThroughTagEnd(bytes: Uint8Array): string {
    const end = bytes.indexOf(RARI_TAG_END)
    return RARI_DECODER.decode(end === -1 ? bytes : bytes.subarray(0, end + 1))
  }

  function rariMatchesAscii(bytes: Uint8Array, at: number, needle: string, ignoreCase: boolean) {
    if (at < 0 || at + needle.length > bytes.length) return false
    for (let j = 0; j < needle.length; j++) {
      let byte = bytes[at + j]
      if (ignoreCase && byte >= 0x41 && byte <= 0x5a) byte += 0x20
      if (byte !== needle.charCodeAt(j)) return false
    }
    return true
  }

  function rariLastIndexOfAscii(bytes: Uint8Array, needle: string): number {
    if (bytes.length < needle.length) return -1
    const first = needle.charCodeAt(0)
    for (let i = bytes.lastIndexOf(first, bytes.length - needle.length); i !== -1;) {
      if (rariMatchesAscii(bytes, i, needle, false)) return i
      i = i === 0 ? -1 : bytes.lastIndexOf(first, i - 1)
    }
    return -1
  }

  function rariFindClosingHeadByte(bytes: Uint8Array): number | null {
    const HEAD_CLOSE = '</head>'
    let tried = 0
    for (let i = bytes.indexOf(RARI_TAG_OPEN); i !== -1; i = bytes.indexOf(RARI_TAG_OPEN, i + 1)) {
      if (!rariMatchesAscii(bytes, i, HEAD_CLOSE, true)) continue
      tried += 1
      if (tried > RARI_HEAD_CANDIDATE_LIMIT) return null
      const prefix = RARI_DECODER.decode(bytes.subarray(0, i + HEAD_CLOSE.length))
      if (rariFindClosingHeadTag(prefix) === prefix.length - HEAD_CLOSE.length) return i
    }
    return -1
  }

  interface RariFizzSession {
    streamId: string
    disconnected: boolean
    pumpFizzChunk: (text: string) => Promise<boolean>
  }

  function rariCreateFizzSession(streamId: string): RariFizzSession {
    const session: RariFizzSession = {
      streamId,
      disconnected: false,
      async pumpFizzChunk(text: string) {
        if (!text || session.disconnected) return false
        try {
          // Prefer sync try-send; only await the async op under channel backpressure.
          const status = Deno.core.ops.op_fizz_chunk_try(session.streamId, text)
          if (status === 0) return true
          if (status === 2) {
            session.disconnected = true
            return false
          }
          await Deno.core.ops.op_fizz_chunk(session.streamId, text)
          return true
        } catch (e: unknown) {
          const message =
            e != null && typeof e === 'object' && 'message' in e ? String(e.message) : String(e)
          if (message.includes('disconnected')) {
            session.disconnected = true
            return false
          }
          throw e
        }
      },
    }
    return session
  }

  const RARI_LINE_SEPARATORS = /[\u2028\u2029]/

  /**
   * A JS string literal that is safe inside an inline `<script>`. JSON.stringify
   * (native, one pass) escapes quotes, backslashes and control characters; `<`
   * is then escaped so neither `</script` nor `<!--` can end or alter the
   * script, along with U+2028/U+2029, which JSON leaves raw.
   */
  function rariScriptStringLiteral(text: string): string {
    const literal = JSON.stringify(text).replaceAll('<', '\\u003c')
    if (!RARI_LINE_SEPARATORS.test(literal)) return literal

    return literal.replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
  }

  function rariFormatFlightScriptPush(payload: string | 0, nonce = ''): string {
    const value = payload === 0 ? '0' : rariScriptStringLiteral(payload)
    return `${rariScriptOpen(nonce)}(self.__rari_f=self.__rari_f||[]).push(${value})</script>`
  }

  function rariFormatFlightBinaryPush(b64: string, nonce = ''): string {
    return `${rariScriptOpen(nonce)}(self.__rari_f=self.__rari_f||[]).push([2,"${b64}"])</script>`
  }

  function rariParseFlightRowId(line: string): number {
    const trimmed = line.trim()
    const colon = trimmed.indexOf(':')
    if (colon === -1) return Number.MAX_SAFE_INTEGER
    const parsed = Number.parseInt(trimmed.slice(0, colon), 16)
    return Number.isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed
  }

  function rariFlightBytesToB64(bytes: Uint8Array): string {
    const CHUNK = 0x8000
    let binary = ''
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
    }

    return btoa(binary)
  }

  const RARI_FLIGHT_LENGTH_PREFIXED_ROW = /^[0-9a-f]+:[AGLMOS-Vbglmos][0-9a-f]+,/

  function rariFlightEmbedLooksText(lines: readonly string[]): boolean {
    if (lines.length === 0) return false

    return lines.some(line => /^[0-9a-f]+:/i.test(line.trim()))
  }

  function rariEnsureFlightRow0(buffer: Map<number, string>) {
    if (buffer.has(0)) return
    let maxId = 0
    for (const id of buffer.keys()) {
      if (id !== Number.MAX_SAFE_INTEGER && id > maxId) maxId = id
    }
    if (maxId > 0) buffer.set(0, `0:"$${maxId.toString(16)}"`)
  }

  function rariCreateLiveFlightSource() {
    const buffer = new Map<number, string>()
    let nextExpectedId = 0
    let complete = false
    let binaryB64: string | null = null
    const waiters: Array<() => void> = []
    let pendingText = ''
    const rawChunks: Uint8Array[] = []
    const textDecoder = new TextDecoder()
    let totalBytes = 0
    let chunksConsumed = 0
    let rowsInserted = 0
    let sawLengthPrefixedRow = false
    const seenRowIds = new Set<number>()
    let sawDuplicateRowId = false

    const notifyWaiters = () => {
      const pending = waiters.splice(0)
      for (const resolve of pending) resolve()
    }

    const insertRow = (line: string) => {
      const trimmed = line.trim()
      if (RARI_FLIGHT_LENGTH_PREFIXED_ROW.test(trimmed)) sawLengthPrefixedRow = true
      const id = rariParseFlightRowId(trimmed)
      if (seenRowIds.has(id)) sawDuplicateRowId = true
      else seenRowIds.add(id)
      buffer.set(id, trimmed)
      rowsInserted++
      notifyWaiters()
    }

    const takeNextReady = () => {
      if (buffer.has(nextExpectedId)) {
        const line = buffer.get(nextExpectedId)!
        buffer.delete(nextExpectedId)
        nextExpectedId++
        return { type: 'line' as const, line }
      }
      if (binaryB64 != null && complete && buffer.size === 0) {
        const b64 = binaryB64
        binaryB64 = null
        return { type: 'binary' as const, b64 }
      }
      if (complete && buffer.size > 0) {
        const ids = [...buffer.keys()].sort((a, b) => a - b)
        nextExpectedId = ids[0]!
        return takeNextReady()
      }

      return null
    }

    const flushPendingText = () => {
      const tailLines = pendingText
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
      pendingText = ''
      const tailIsText = tailLines.length === 0 || rariFlightEmbedLooksText(tailLines)
      if (tailIsText) for (const line of tailLines) insertRow(line)
      if (tailIsText && rowsInserted > 0 && !sawLengthPrefixedRow && !sawDuplicateRowId) return
      if (totalBytes > 0) {
        const out = new Uint8Array(totalBytes)
        let offset = 0
        for (const chunk of rawChunks) {
          out.set(chunk, offset)
          offset += chunk.byteLength
        }
        binaryB64 = rariFlightBytesToB64(out)
      }
    }

    return {
      consumeChunk(value: Uint8Array) {
        chunksConsumed++
        rawChunks.push(value)
        totalBytes += value.byteLength
        pendingText += textDecoder.decode(value, { stream: true })
        let newline = pendingText.indexOf('\n')
        while (newline !== -1) {
          const line = pendingText.slice(0, newline)
          pendingText = pendingText.slice(newline + 1)
          if (line.trim()) insertRow(line)
          newline = pendingText.indexOf('\n')
        }
      },

      markStreamEnd() {
        if (complete) return
        pendingText += textDecoder.decode()
        flushPendingText()
        // Only synthesize row 0 if it was never received/pumped.
        if (nextExpectedId === 0) rariEnsureFlightRow0(buffer)
        complete = true
        rariStreamLog(
          'liveFlight.end',
          `chunks=${chunksConsumed} rows=${nextExpectedId} binary=${binaryB64 != null}`,
        )
        notifyWaiters()
      },

      tryDrainNext() {
        return takeNextReady()
      },

      async drainNext() {
        for (;;) {
          const item = takeNextReady()
          if (item) return item
          if (complete) return null
          await new Promise<void>(resolve => {
            waiters.push(resolve)
          })
        }
      },

      async collectAllRemainingText(nonce = ''): Promise<string> {
        const items: RariFlightItem[] = []
        for (;;) {
          const item = await this.drainNext()
          if (!item) break
          items.push(item)
        }

        return rariFormatFlightItems(items, nonce)
      },
    }
  }

  function rariCreatePullFlightFanout(source: RariChunkSource) {
    const sourceReader = source.getReader()
    const liveFlight = rariCreateLiveFlightSource()
    let pullCount = 0
    let sourceDone = false

    const flightReadable = new ReadableStream({
      async pull(controller) {
        pullCount++
        rariStreamLog('fanout.pull', `n=${pullCount}`)
        const { done, value } = await sourceReader.read()
        if (done) {
          sourceDone = true
          liveFlight.markStreamEnd()
          controller.close()
          rariStreamLog('fanout.sourceDone', `pulls=${pullCount}`)
          return
        }
        liveFlight.consumeChunk(value)
        controller.enqueue(value)
        rariStreamLog('fanout.chunk', `bytes=${value.byteLength}`)
      },
      cancel(reason) {
        rariStreamLog('fanout.cancel', String(reason))
        void sourceReader.cancel(reason)
        if (!sourceDone) {
          sourceDone = true
          liveFlight.markStreamEnd()
        }
      },
    })

    async function ensureSourceComplete() {
      if (sourceDone) return
      for (;;) {
        const { done, value } = await sourceReader.read()
        if (done) {
          sourceDone = true
          liveFlight.markStreamEnd()
          rariStreamLog('fanout.sourceDone', `pulls=${pullCount} drained=true`)
          return
        }
        pullCount++
        liveFlight.consumeChunk(value)
        rariStreamLog('fanout.chunk', `bytes=${value.byteLength} drained=true`)
      }
    }

    return {
      flightReadable,
      liveFlight,
      ensureSourceComplete,
      get sourceDone() {
        return sourceDone
      },
    }
  }

  async function rariGetFlightStream(stream: ReadableStream): Promise<unknown> {
    const cached = flightStreamPromises.get(stream)
    if (cached) return cached

    const FlightClient = g['~flightClient']
    if (!FlightClient?.createFromReadableStream)
      throw new Error('[rari] Flight client not loaded for streaming')

    rariStreamLog('flight.createFromReadableStream.start')
    // createFromReadableStream returns a ReactPromise (custom thenable), not a
    // native Promise, do not chain .then/.catch directly or .catch throws.
    const ssrModules = g['~rari']?.ssrModules ?? {}
    const flightPromise = FlightClient.createFromReadableStream(stream, {
      ssrManifest: {
        moduleMap: ssrModules,
        moduleLoading: null,
      },
    })

    Promise.resolve(flightPromise).then(
      (result: unknown) => {
        rariStreamLog(
          'flight.createFromReadableStream.done',
          result == null ? 'null' : typeof result,
        )
      },
      (error: unknown) => {
        rariStreamLog('flight.createFromReadableStream.error', String(error))
      },
    )

    flightStreamPromises.set(stream, flightPromise)
    return flightPromise
  }

  type RouterProviderComponent = (props: {
    readonly children: unknown
    readonly initialPathname: string
  }) => unknown

  const RARI_ROUTER_SPECIFIER = 'rari/router'

  let rariRouterProviderPromise: Promise<RouterProviderComponent | null> | null = null

  function rariIsRouterProvider(value: unknown): value is RouterProviderComponent {
    return typeof value === 'function'
  }

  async function rariImportRouterProvider(): Promise<RouterProviderComponent | null> {
    try {
      const mod: unknown = await import(RARI_ROUTER_SPECIFIER)
      const provider: unknown =
        mod != null && typeof mod === 'object' ? Reflect.get(mod, 'RouterProvider') : undefined
      return rariIsRouterProvider(provider) ? provider : null
    } catch (error) {
      console.error('[rari] SSR: failed to load rari/router:', error)
      return null
    }
  }

  async function rariLoadRouterProvider(): Promise<RouterProviderComponent | null> {
    rariRouterProviderPromise ??= rariImportRouterProvider()
    return rariRouterProviderPromise
  }

  async function rariCreateStreamingRoot(
    flightStream: ReadableStream,
    pathname: string | undefined,
  ): Promise<unknown> {
    const react = g.React
    if (
      react == null ||
      typeof react.createElement !== 'function' ||
      typeof react.use !== 'function'
    )
      throw new Error('[rari] use not available for streaming App')

    const { createElement, use } = react

    function RariStreamingApp() {
      const payload = use(rariGetFlightStream(flightStream))
      return payload
    }

    const app = createElement(RariStreamingApp, null)
    if (pathname == null) return app

    const RouterProvider = await rariLoadRouterProvider()
    if (RouterProvider == null) return app
    return createElement(RouterProvider, { initialPathname: pathname }, app)
  }

  function rariFormatCaughtErrorHtml(allCaughtErrors: readonly unknown[]): string {
    if (allCaughtErrors.length === 0) return ''
    const caughtErrors = allCaughtErrors.filter(e => !rariIsNotFoundError(e))
    if (caughtErrors.length === 0) return '<meta name="robots" content="noindex">'
    const foundError = caughtErrors.find(e => {
      if (e == null || typeof e !== 'object' || !('message' in e)) return false
      const message = String(e.message)
      return message !== '' && !message.includes('omitted in production')
    })
    const displayError = foundError ?? caughtErrors[0]
    const errMsg = String(
      displayError != null && typeof displayError === 'object' && 'message' in displayError
        ? displayError.message
        : 'Unknown error',
    )
      .split('<')
      .join('&lt;')
    return `<div class=rari-error style=color:red;border:1px_solid_red;padding:10px;border-radius:4px;background-color:#fff5f5><strong>Error loading content: </strong>${errMsg}</div>`
  }

  const RARI_HEAD_SCAN = /<(?:!--|\/head>|(script|style|title|textarea|noscript)(?=[\t\n\r />]))/gi

  const RARI_RAW_TEXT_CLOSE: Readonly<Record<string, RegExp>> = {
    script: /<\/script>/gi,
    style: /<\/style>/gi,
    title: /<\/title>/gi,
    textarea: /<\/textarea>/gi,
    noscript: /<\/noscript>/gi,
  }

  function rariProcessHeadScanMatch(html: string, match: RegExpExecArray): number | null {
    const at = match.index
    if (match[0] === '<!--') {
      const end = html.indexOf('-->', at + 4)
      if (end === -1) return null
      RARI_HEAD_SCAN.lastIndex = end + 3
      return -1
    }

    const rawTag = match[1] as string | undefined
    if (rawTag === undefined) return at

    const openEnd = html.indexOf('>', at)
    if (openEnd === -1) return null
    RARI_HEAD_SCAN.lastIndex = openEnd + 1
    if (html.charAt(openEnd - 1) === '/') return -1

    const close = RARI_RAW_TEXT_CLOSE[rawTag.toLowerCase()]
    close.lastIndex = openEnd + 1
    if (!close.test(html)) return null
    RARI_HEAD_SCAN.lastIndex = close.lastIndex
    return -1
  }

  function rariFindClosingHeadTag(html: string): number {
    RARI_HEAD_SCAN.lastIndex = 0
    for (;;) {
      const match = RARI_HEAD_SCAN.exec(html)
      if (!match) return -1

      const result = rariProcessHeadScanMatch(html, match)
      if (result === null) return -1
      if (result !== -1) return result
    }
  }

  function rariInjectHeadContent(
    chunk: string,
    headContent: string,
    alreadyInjected: boolean,
    pendingPrefix = '',
  ): {
    readonly chunk: string
    readonly injected: boolean
    readonly pending: string
  } {
    if (alreadyInjected || !headContent) {
      return { chunk: pendingPrefix + chunk, injected: alreadyInjected, pending: '' }
    }

    const combined = pendingPrefix + chunk
    const headClose = rariFindClosingHeadTag(combined)
    if (headClose === -1) {
      return { chunk: '', injected: false, pending: combined }
    }

    return {
      chunk: `${combined.slice(0, headClose)}${headContent}${combined.slice(headClose)}`,
      injected: true,
      pending: '',
    }
  }

  async function rariPumpLiveMux(
    session: RariFizzSession,
    fizzSource: RariChunkSource,
    liveFlight: ReturnType<typeof rariCreateLiveFlightSource>,
    ensureSourceComplete?: () => Promise<void>,
    caughtErrors?: unknown[],
    nonce = '',
    headContent = '',
  ) {
    const reader = fizzSource.getReader()
    const decoder = new TextDecoder()
    let htmlChunkCount = 0
    let flightPumpCount = 0
    let flightBootstrapped = false
    let strippedDoctype = false
    let finalPackageSent = false
    let headInjected = false
    let headPending = ''

    const takeFlightBootstrap = (): string => {
      if (flightBootstrapped) return ''
      flightBootstrapped = true
      return rariFormatFlightScriptPush(0, nonce)
    }

    const takeErrorHtml = (): string => {
      if (!caughtErrors || caughtErrors.length === 0) return ''
      const html = rariFormatCaughtErrorHtml(caughtErrors)
      caughtErrors.length = 0
      return html
    }

    const collectPendingFlight = (): string => {
      const items: RariFlightItem[] = []
      while (fizzSource.atFlushBoundary()) {
        const item = liveFlight.tryDrainNext()
        if (!item) break
        flightPumpCount++
        items.push(item)
      }

      return rariFormatFlightItems(items, nonce)
    }

    const prepareFizzChunk = (text: string): string => {
      let chunk = text
      if (!strippedDoctype) {
        strippedDoctype = true
        chunk = rariStripLeadingDoctype(chunk)
      }

      const injected = rariInjectHeadContent(chunk, headContent, headInjected, headPending)
      headInjected = injected.injected
      headPending = injected.pending
      return injected.chunk
    }

    const flushHeadPending = async (): Promise<boolean> => {
      if (!headPending) return true
      let pending = headPending
      headPending = ''
      if (!headInjected && headContent) {
        const injected = rariInjectHeadContent('', headContent, false, pending)
        if (injected.injected) {
          pending = injected.chunk
          headInjected = true
        } else {
          pending = `${pending}${headContent}`
          headInjected = true
        }
      }
      if (!pending || session.disconnected) return true
      return session.pumpFizzChunk(pending)
    }

    const pumpPendingFlight = async (): Promise<boolean> => {
      const bootstrap = takeFlightBootstrap()
      const pending = collectPendingFlight()
      const combined = bootstrap + pending
      if (!combined) return true

      return session.pumpFizzChunk(combined)
    }

    const markFinalPackageSent = () => {
      finalPackageSent = true
      // Drop the mpsc sender in this turn so HTTP endgame coalesce sees
      // disconnect instead of spinning the full 500µs wait.
      if (session.disconnected) return
      try {
        Deno.core.ops.op_fizz_done(session.streamId)
      } catch {
        // Outer script also calls op_fizz_done; ignore double-close.
      }
    }

    const pumpFizzText = async (text: string) => {
      if (!text || session.disconnected) return true

      const chunk = prepareFizzChunk(text)
      if (!chunk) return true

      const bodyClose = chunk.indexOf('</body>')
      if (bodyClose === -1) return session.pumpFizzChunk(chunk)

      const before = chunk.slice(0, bodyClose)
      const after = chunk.slice(bodyClose)
      // Collect flight before pumping so we don't await between "before" and
      // "tail", that yield lets HTTP flush a penultimate chunk alone.
      if (ensureSourceComplete) await ensureSourceComplete()
      const flight = takeFlightBootstrap() + (await liveFlight.collectAllRemainingText(nonce))
      const combined = before + flight + takeErrorHtml() + after
      if (!combined) return true

      // Sync try-send when possible so we don't microtask-yield before op_fizz_done.
      const status = Deno.core.ops.op_fizz_chunk_try(session.streamId, combined)
      if (status === 2) {
        session.disconnected = true
        return false
      }
      if (status === 1 && !(await session.pumpFizzChunk(combined))) return false
      markFinalPackageSent()
      return true
    }

    const handleFizzDone = async (): Promise<boolean> => {
      const tail = decoder.decode()
      if (tail && !(await pumpFizzText(tail))) return false
      if (!(await flushHeadPending())) return false
      if (!finalPackageSent && fizzSource.atFlushBoundary() && !(await pumpPendingFlight())) {
        return false
      }
      rariStreamLog('mux.fizzLoop.done', `htmlChunks=${htmlChunkCount}`)
      return true
    }

    const drainRemainingFlight = async (): Promise<void> => {
      if (finalPackageSent) return
      rariStreamLog('mux.drainRemaining.start')
      if (ensureSourceComplete) await ensureSourceComplete()
      const flight = takeFlightBootstrap() + (await liveFlight.collectAllRemainingText(nonce))
      const tail = takeErrorHtml() + flight
      if (tail) {
        const status = Deno.core.ops.op_fizz_chunk_try(session.streamId, tail)
        if (status === 2) {
          session.disconnected = true
          return
        }
        if (status === 1 && !(await session.pumpFizzChunk(tail))) return
      }
      markFinalPackageSent()
      rariStreamLog('mux.drainRemaining.done')
    }

    const pumpFizzLoop = async () => {
      rariStreamLog('mux.fizzLoop.start')
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          if (!(await handleFizzDone())) return
          break
        }
        htmlChunkCount++
        const chunkText = decoder.decode(value, { stream: true })
        rariStreamLog('mux.htmlChunk', `n=${htmlChunkCount} bytes=${value.byteLength}`)
        if (!(await pumpFizzText(chunkText))) return
        if (
          !finalPackageSent &&
          !headPending &&
          fizzSource.atFlushBoundary() &&
          !(await pumpPendingFlight())
        ) {
          return
        }
      }
      await drainRemainingFlight()
    }

    await pumpFizzLoop()
    rariStreamLog('mux.complete', `htmlChunks=${htmlChunkCount} flightRows=${flightPumpCount}`)
  }

  async function injectStreamError(caughtErrors: unknown[], streamId: string) {
    const errorHtml = rariFormatCaughtErrorHtml(caughtErrors)
    if (!errorHtml) return
    caughtErrors.length = 0
    const session = rariCreateFizzSession(streamId)
    await session.pumpFizzChunk(errorHtml)
  }

  interface RenderStreamingDocumentOptions {
    capturedElement: unknown
    headContent: string
    caughtErrors: unknown[]
    streamId: string
    pathname?: string
  }

  interface RenderStaticDocumentOptions {
    capturedElement: unknown
    headContent: string
    caughtErrors: unknown[]
    streamId?: string | null
    onStream?: () => void
    pathname?: string
  }

  async function renderStreamingDocument(options: RenderStreamingDocumentOptions) {
    const { capturedElement, headContent, caughtErrors, streamId, pathname } = options
    if (!streamId) throw new Error('[rari] renderStreamingDocument requires streamId')

    const nonce = rariGetCurrentNonce()
    const session = rariCreateFizzSession(streamId)

    rariStreamLog('render.start')

    const bundlerConfig = g['~rari']?.clientReferenceManifest ?? {}

    const flightSource = rariRenderFlightChunks(
      capturedElement,
      bundlerConfig,
      rariFlightRenderOptions((error: unknown) => {
        console.error('[rari] RSC error:', error)
        caughtErrors.push(error)
      }),
    )
    rariStreamLog('rsc.stream.ready')

    const { flightReadable, liveFlight, ensureSourceComplete } =
      rariCreatePullFlightFanout(flightSource)

    const fullDoc = await rariCreateStreamingRoot(flightReadable, pathname)

    rariStreamLog('fizz.render.start')
    const { source: fizzSource } = await rariRenderHtmlChunks(
      fullDoc,
      (error: unknown) => {
        console.error('[rari] Fizz streaming error:', error)
        caughtErrors.push(error)
      },
      false,
      nonce,
    )
    rariStreamLog('fizz.stream.ready')

    await rariPumpLiveMux(
      session,
      fizzSource,
      liveFlight,
      ensureSourceComplete,
      caughtErrors,
      nonce,
      headContent,
    )
    rariStreamLog('render.done')
  }

  async function rariCollectFlightEmbedScripts(
    liveFlight: ReturnType<typeof rariCreateLiveFlightSource>,
    nonce = '',
  ): Promise<string> {
    return rariFormatFlightScriptPush(0, nonce) + (await liveFlight.collectAllRemainingText(nonce))
  }

  /** Normalizes the doctype, then adds the head content and payload scripts. */
  function rariFinishStaticDocument(
    fizzHtml: string,
    headContent: string,
    bodyInjection: string,
  ): string {
    const body = rariStripLeadingDoctype(fizzHtml)
    const html = RARI_LEADING_DOCTYPE.test(body) ? body : `<!DOCTYPE html>\n${body}`

    return rariAssembleStaticDocument(html, headContent, bodyInjection)
  }

  function rariFinishStaticDocumentBytes(
    fizzBytes: Uint8Array,
    headContent: string,
    bodyInjection: string,
  ): Uint8Array {
    const doctype = /^\s*<!doctype[^>]*>/i.exec(rariDecodeThroughTagEnd(fizzBytes))
    const body = doctype ? fizzBytes.subarray(RARI_ENCODER.encode(doctype[0]).length) : fizzBytes
    const prefix = RARI_LEADING_DOCTYPE.test(rariDecodeThroughTagEnd(body))
      ? RARI_EMPTY_BYTES
      : RARI_DOCTYPE_BYTES

    const headClose = headContent ? rariFindClosingHeadByte(body) : -1
    if (headClose === null) {
      const html = RARI_DECODER.decode(fizzBytes)
      return RARI_ENCODER.encode(rariFinishStaticDocument(html, headContent, bodyInjection))
    }

    const parts: Uint8Array[] = [prefix]
    let at = 0
    if (headClose !== -1) {
      parts.push(body.subarray(0, headClose), RARI_ENCODER.encode(headContent))
      at = headClose
    }

    const injection = RARI_ENCODER.encode(bodyInjection)
    const bodyClose = rariLastIndexOfAscii(body, '</body>')
    if (bodyClose === -1 || bodyClose < at) parts.push(body.subarray(at), injection)
    else
      parts.push(
        body.subarray(at, bodyClose),
        injection,
        RARI_NEWLINE_BYTES,
        body.subarray(bodyClose),
      )

    return rariConcatBytes(parts)
  }

  /**
   * Puts the head content before `</head>` and the payload scripts before the
   * last `</body>` in one pass: both offsets come from the original document,
   * and the result is built with a single concatenation.
   */
  function rariAssembleStaticDocument(
    html: string,
    headContent: string,
    bodyInjection: string,
  ): string {
    const headClose = headContent ? rariFindClosingHeadTag(html) : -1
    const bodyClose = html.lastIndexOf('</body>')
    const headAt = headClose === -1 ? 0 : headClose
    const head = headClose === -1 ? '' : headContent

    if (bodyClose === -1 || bodyClose < headAt)
      return `${html.slice(0, headAt)}${head}${html.slice(headAt)}${bodyInjection}`

    return `${html.slice(0, headAt)}${head}${html.slice(headAt, bodyClose)}${bodyInjection}\n${html.slice(bodyClose)}`
  }

  async function renderStaticDocument(
    options: RenderStaticDocumentOptions,
  ): Promise<Uint8Array | null> {
    const { capturedElement, headContent, caughtErrors } = options
    const streamId = options.streamId ?? ''

    const nonce = rariGetCurrentNonce()
    const bundlerConfig = g['~rari']?.clientReferenceManifest ?? {}

    try {
      const flightSource = rariRenderFlightChunks(
        capturedElement,
        bundlerConfig,
        rariFlightRenderOptions((error: unknown) => {
          if (!rariIsNotFoundError(error)) console.error('[rari] RSC error:', error)
          caughtErrors.push(error)
        }),
      )

      const { flightReadable, liveFlight, ensureSourceComplete } =
        rariCreatePullFlightFanout(flightSource)

      const fullDoc = await rariCreateStreamingRoot(flightReadable, options.pathname)

      const { source: fizzSource, suspended } = await rariRenderHtmlChunks(
        fullDoc,
        (error: unknown) => {
          if (!rariIsNotFoundError(error)) console.error('[rari] Fizz static error:', error)
          caughtErrors.push(error)
        },
        streamId === '' ? true : 'auto',
        nonce,
      )

      if (suspended && streamId !== '') {
        rariThrowIfCaughtNotFound(caughtErrors)
        options.onStream?.()
        const session = rariCreateFizzSession(streamId)
        await rariPumpLiveMux(
          session,
          fizzSource,
          liveFlight,
          ensureSourceComplete,
          caughtErrors,
          nonce,
          headContent,
        )
        return null
      }

      await ensureSourceComplete()
      rariThrowIfCaughtNotFound(caughtErrors)

      const fizzBytes = await readChunksToUint8Array(fizzSource)
      const flightScripts = await rariCollectFlightEmbedScripts(liveFlight, nonce)

      return rariFinishStaticDocumentBytes(fizzBytes, headContent, flightScripts)
    } catch (error) {
      if (rariIsNotFoundError(error) || caughtErrors.some(rariIsNotFoundError)) {
        throw rariCreateNotFoundError()
      }
      throw error
    }
  }

  async function pumpFlightStream(
    element: unknown,
    pumpChunk: (text: string) => Promise<boolean>,
  ): Promise<void> {
    let disconnected = false
    const wrappedPump = async (text: string) => {
      if (disconnected) return false
      const ok = await pumpChunk(text)
      if (!ok) disconnected = true

      return ok
    }

    const bundlerConfig = g['~rari']?.clientReferenceManifest ?? {}
    const stream = rariRenderFlightChunks(
      element,
      bundlerConfig,
      rariFlightRenderOptions((error: unknown) => {
        console.error('[rari] RSC stream error:', error)
      }),
    )

    const reader = stream.getReader()
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        if (!(await wrappedPump(text))) break
      }
      const tail = decoder.decode()
      await wrappedPump(tail)
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  const rari = (g['~rari'] ??= {})
  rari.renderStreamingDocument = renderStreamingDocument
  rari.renderStaticDocument = renderStaticDocument
  rari.injectStreamError = injectStreamError
  rari.pumpFlightStream = pumpFlightStream
})()
