interface RscPayload {
  readonly text: string
  readonly binary?: Uint8Array
}

const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

async function renderToRscPayload(element: unknown): Promise<RscPayload> {
  const bundlerConfig = g['~rari']?.clientReferenceManifest ?? {}

  const source = rariRenderFlightChunks(element, bundlerConfig, {
    onError(error: unknown) {
      console.error('[rari] RSC render error:', error)
    },
  })

  const fullBuffer = await readChunksToUint8Array(source)

  const rari = (g['~rari'] ??= {})
  rari.lastRscBinary = fullBuffer

  try {
    return { text: exactUtf8.decode(fullBuffer) }
  } catch {
    return { text: new TextDecoder().decode(fullBuffer), binary: fullBuffer }
  }
}

async function renderToRsc(element: unknown): Promise<string> {
  return (await renderToRscPayload(element)).text
}

g.renderToRsc = renderToRsc
g.renderToRscPayload = renderToRscPayload
