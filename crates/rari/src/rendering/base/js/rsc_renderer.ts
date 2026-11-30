interface RscPayload {
  readonly text: string
  readonly binary?: Uint8Array
}

const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

async function renderToRscPayload(element: unknown): Promise<RscPayload> {
  const ReactServerRenderer = g['~reactServerRenderer']

  if (
    ReactServerRenderer == null ||
    typeof ReactServerRenderer.renderToReadableStream !== 'function'
  )
    throw new Error('[rari] React Server renderer not loaded')

  const bundlerConfig = g['~rari']?.clientReferenceManifest ?? {}
  const formState = g['~rari']?.actionFormState ?? undefined

  const stream = await ReactServerRenderer.renderToReadableStream(element, bundlerConfig, {
    formState,
    onError(error: unknown) {
      console.error('[rari] RSC render error:', error)
    },
  })

  const fullBuffer = await readStreamToUint8Array(stream)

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
