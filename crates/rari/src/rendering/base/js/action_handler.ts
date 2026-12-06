interface FlightServerActions {
  decodeAction: (
    body: FormData,
    serverManifest: Readonly<{
      readonly [key: string]: Readonly<{
        readonly id: string
        readonly name?: string
        readonly chunks: readonly string[]
      }>
    }>,
  ) => Promise<(() => Promise<unknown>) | null>
  decodeFormState: (
    actionResult: unknown,
    body: FormData,
    serverManifest: Readonly<{
      readonly [key: string]: Readonly<{
        readonly id: string
        readonly name?: string
        readonly chunks: readonly string[]
      }>
    }>,
  ) => Promise<unknown>
  decodeReply: (
    body: string | FormData,
    serverManifest: Readonly<{
      readonly [key: string]: Readonly<{
        readonly id: string
        readonly name?: string
        readonly chunks: readonly string[]
      }>
    }>,
  ) => Promise<unknown>
}

type ServerManifest = Record<string, { id: string; name?: string; chunks: string[] }>

function takeActionBody(): Uint8Array<ArrayBuffer> {
  return Deno.core.ops.op_rari_take_action_body(g['~rari']?.currentRequestId?.() ?? '')
}

async function actionBodyFormData(
  contentType: string,
  body: Uint8Array<ArrayBuffer>,
): Promise<FormData> {
  const request = new Request('http://rari.invalid', {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body,
  })
  return request.formData()
}

async function handleFormActionMode(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  flightServer: FlightServerActions,
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  serverManifest: ServerManifest,
  contentType: string,
): Promise<Record<string, unknown>> {
  const formData = await actionBodyFormData(contentType, takeActionBody())

  const runFormAction = await flightServer.decodeAction(formData, serverManifest)
  if (!runFormAction) throw new TypeError('Failed to decode server action from form data')

  const actionResult = await runFormAction()
  const formState = await flightServer.decodeFormState(actionResult, formData, serverManifest)

  const metadata = actionResultMetadata(actionResult)
  if (formState != null) {
    const rari = (g['~rari'] ??= {})
    rari.actionFormState = formState
    metadata['~rariFormState'] = formState
  }

  return metadata
}

async function handleReplyActionMode(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  flightServer: FlightServerActions,
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  serverManifest: ServerManifest,
  call: Readonly<ServerActionCall>,
): Promise<Record<string, unknown>> {
  try {
    const body = takeActionBody()
    const decoded =
      call.mode === 'reply-multipart'
        ? await flightServer.decodeReply(
            await actionBodyFormData(call.contentType, body),
            serverManifest,
          )
        : await flightServer.decodeReply(new TextDecoder().decode(body), serverManifest)

    const args: readonly unknown[] = Array.isArray(decoded) ? decoded : [decoded]
    const actionFn = resolveActionFn(call.actionId, serverManifest)
    return stashRpcActionResult(await actionFn(...args))
  } catch (error: unknown) {
    const rejected = Promise.reject(error instanceof Error ? error : new Error(String(error)))
    rejected.catch(() => {})
    return stashRpcActionResult(rejected)
  }
}

function takeActionCall(): ServerActionCall {
  const json = Deno.core.ops.op_rari_take_action_call(g['~rari']?.currentRequestId?.() ?? '')
  if (json === '') throw new Error('Server action call missing from the request')
  return JSON.parse(json) as ServerActionCall // oxlint-disable-line typescript/no-unsafe-type-assertion
}

async function runServerAction(): Promise<Record<string, unknown>> {
  try {
    const call = takeActionCall()
    const rari = g['~rari']
    if (rari) {
      delete rari.pendingActionResult
      rari.isActionRefreshCompose = undefined
      rari.actionRefreshElement = undefined
      rari.actionRefreshSearch = undefined
    }
    if (typeof g['~rari']?.loadRscReactVendors === 'function') g['~rari'].loadRscReactVendors()

    const flightServer = g['~reactServerRenderer'] as FlightServerActions | undefined // oxlint-disable-line typescript/no-unsafe-type-assertion
    if (
      flightServer == null ||
      typeof flightServer.decodeAction !== 'function' ||
      typeof flightServer.decodeReply !== 'function' ||
      typeof flightServer.decodeFormState !== 'function'
    ) {
      throw new TypeError('Flight server action helpers not loaded')
    }

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const serverManifest = (g['~rari']?.serverManifest ?? {}) as ServerManifest

    if (call.mode === 'form')
      return await handleFormActionMode(flightServer, serverManifest, call.contentType)
    return await handleReplyActionMode(flightServer, serverManifest, call)
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    throw new Error(`Server action error: ${errorMessage}`, { cause: error })
  }
}

;(g['~rari'] ??= {}).runServerAction = runServerAction
