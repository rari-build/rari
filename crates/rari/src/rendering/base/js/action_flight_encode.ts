async function encodeActionFlight(binaryKey: string): Promise<{ '~actionFlight': true }> {
  if (typeof g['~rari']?.loadRscReactVendors === 'function') g['~rari'].loadRscReactVendors()

  const actionResult = g['~rari']?.pendingActionResult
  const refreshElement = g['~rari']?.actionRefreshElement ?? g['~rari']?.capturedElement
  const renderedSearch = g['~rari']?.actionRefreshSearch ?? ''

  try {
    const bytes = await encodeActionFlightResponse(actionResult, refreshElement, renderedSearch)
    if (binaryKey !== '' && bytes.length > 0) Deno.core.ops.op_rari_put_rsc_binary(binaryKey, bytes)
    return { '~actionFlight': true }
  } finally {
    if (g['~rari']) {
      g['~rari'].isActionRefreshCompose = undefined
      g['~rari'].actionRefreshElement = undefined
      g['~rari'].actionRefreshSearch = undefined
      delete g['~rari'].pendingActionResult
      g['~rari'].capturedElement = undefined
    }
  }
}

;(g['~rari'] ??= {}).encodeActionFlight = encodeActionFlight
