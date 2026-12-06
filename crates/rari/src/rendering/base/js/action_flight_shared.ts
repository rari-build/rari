async function readStreamToLastRscBinary(source: Readonly<RariChunkSource>): Promise<Uint8Array> {
  const rari = (g['~rari'] ??= {})
  const bytes = await readChunksToUint8Array(source)
  rari.lastRscBinary = bytes
  return bytes
}

async function encodeActionFlightResponse(
  actionResult: unknown,
  refreshElement?: unknown,
  renderedSearch?: string,
): Promise<Uint8Array> {
  const bundlerConfig = g['~rari']?.clientReferenceManifest ?? {}
  const refreshPayload =
    refreshElement != null && refreshElement !== ''
      ? refreshElement instanceof Promise
        ? refreshElement
        : Promise.resolve(refreshElement)
      : ''
  const payload = {
    a: actionResult instanceof Promise ? actionResult : Promise.resolve(actionResult),
    f: refreshPayload,
    q: renderedSearch ?? '',
    i: false,
  }

  const source = rariRenderFlightChunks(payload, bundlerConfig, {
    onError(error: unknown) {
      console.error('[rari] Action flight encode error:', error)
    },
  })

  return readStreamToLastRscBinary(source)
}

function isObjectResult(result: unknown): result is Readonly<Record<string, unknown>> {
  return result != null && typeof result === 'object' && !Array.isArray(result)
}

function actionResultMetadata(result: unknown): Record<string, unknown> {
  const metadata: Record<string, unknown> = {}
  if (!isObjectResult(result)) return metadata

  for (const key of ['redirect', 'success', 'error']) if (key in result) metadata[key] = result[key]

  return metadata
}

function stashRpcActionResult(result: unknown): Record<string, unknown> {
  const rari = (g['~rari'] ??= {})
  rari.pendingActionResult = result

  const metadata: Record<string, unknown> = { '~actionFlightPending': true }
  const { redirect } = actionResultMetadata(result)
  if (redirect !== undefined) metadata.redirect = redirect
  return metadata
}
