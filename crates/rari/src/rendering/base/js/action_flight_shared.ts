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

  return readChunksToUint8Array(source)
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

const PENDING_ACTION_RESULT_TTL_MS = 300_000

function stashRpcActionResult(result: unknown): Record<string, unknown> {
  const rari = (g['~rari'] ??= {})
  const pending = (rari.pendingActionResults ??= new Map<string, { result: unknown; at: number }>())
  const now = Date.now()
  for (const [requestId, entry] of pending)
    if (now - entry.at > PENDING_ACTION_RESULT_TTL_MS) pending.delete(requestId)
  pending.set(rari.currentRequestId?.() ?? '', { result, at: now })

  const metadata: Record<string, unknown> = { '~actionFlightPending': true }
  const { redirect } = actionResultMetadata(result)
  if (redirect !== undefined) metadata.redirect = redirect
  return metadata
}
