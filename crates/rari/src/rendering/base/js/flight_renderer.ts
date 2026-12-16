interface FlightPayload {
  readonly text: string
  readonly binary?: Uint8Array
}

const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

async function renderToFlightPayload(element: unknown): Promise<FlightPayload> {
  const bundlerConfig = g['~rari']?.clientReferenceManifest ?? {}

  const notFoundErrors: unknown[] = []
  const source = rariRenderFlightChunks(element, bundlerConfig, {
    onError(error: unknown) {
      if (rariIsNotFoundError(error)) notFoundErrors.push(error)
      else console.error('[rari] RSC render error:', error)
    },
  })

  const fullBuffer = await readChunksToUint8Array(source)
  if (notFoundErrors.length > 0) throw rariCreateNotFoundError()

  try {
    return { text: exactUtf8.decode(fullBuffer) }
  } catch {
    return { text: new TextDecoder().decode(fullBuffer), binary: fullBuffer }
  }
}

async function renderToFlight(element: unknown): Promise<string> {
  return (await renderToFlightPayload(element)).text
}

g.renderToFlight = renderToFlight
g.renderToFlightPayload = renderToFlightPayload
