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

function withSkipRefreshMarker(result: unknown): unknown {
  if (result == null || typeof result !== 'object' || Array.isArray(result)) return result

  return {
    ...Object.fromEntries(Object.entries(result)),
    '~rariSkipRefresh': true,
  }
}

function stashRpcActionResult(result: unknown): Record<string, unknown> {
  const rari = (g['~rari'] ??= {})

  rari.pendingActionResult = withSkipRefreshMarker(result)

  const metadata: Record<string, unknown> = { '~actionFlightPending': true }
  if (result != null && typeof result === 'object' && 'redirect' in result) {
    metadata.redirect = (result as { redirect?: unknown }).redirect
  }

  return metadata
}
