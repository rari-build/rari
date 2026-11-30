// oxlint-disable-next-line typescript/no-floating-promises
;(async () => {
  if (typeof g['~rari']?.loadRscReactVendors === 'function') g['~rari'].loadRscReactVendors()

  const actionResult = g['~rari']?.pendingActionResult
  const refreshElement = g['~rari']?.actionRefreshElement ?? g['~rari']?.capturedElement
  const renderedSearch = g['~rari']?.actionRefreshSearch ?? ''

  try {
    await encodeActionFlightResponse(actionResult, refreshElement, renderedSearch)
    const binaryKey = g['~rari']?.actionFlightBinaryKey
    const bytes = g['~rari']?.lastRscBinary
    if (typeof binaryKey === 'string' && binaryKey !== '' && bytes != null && bytes.length > 0)
      Deno.core.ops.op_rari_put_rsc_binary(binaryKey, bytes)
    return { '~actionFlight': true }
  } finally {
    if (g['~rari']) {
      delete g['~rari'].actionFlightBinaryKey
      delete g['~rari'].isActionRefreshCompose
      delete g['~rari'].actionRefreshElement
      delete g['~rari'].actionRefreshSearch
      delete g['~rari'].pendingActionResult
      delete g['~rari'].capturedElement
    }
  }
})()
