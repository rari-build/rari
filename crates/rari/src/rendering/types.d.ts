interface ActionValidationConfig {
  readonly maxDepth: number
  readonly maxStringLength: number
  readonly maxArrayLength: number
  readonly maxObjectKeys: number
  readonly maxTotalElements: number
}

interface ActionArgsValidationApi {
  productionValidationConfig: () => ActionValidationConfig
  developmentValidationConfig: () => ActionValidationConfig
  validateActionArgsWithConfig: (
    args: readonly unknown[],
    config: ActionValidationConfig,
  ) => unknown[]
  validateFormDataWithConfig: (formData: FormData, config: ActionValidationConfig) => void
  isDangerousActionProperty: (key: string) => boolean
}

declare function productionValidationConfig(): ActionValidationConfig
declare function developmentValidationConfig(): ActionValidationConfig
declare function validateActionArgsWithConfig(
  args: readonly unknown[],
  config: ActionValidationConfig,
): unknown[]
declare function validateFormDataWithConfig(
  formData: FormData,
  config: ActionValidationConfig,
): void
declare function validateActionArgs(args: readonly unknown[]): unknown[]
declare function validateFormData(formData: FormData): void
declare function resolveActionFn(
  id: string,
  manifest: Readonly<{
    readonly [key: string]: Readonly<{
      readonly id: string
      readonly chunks: readonly string[]
      readonly name?: string
    }>
  }>,
): (...args: readonly unknown[]) => unknown
declare function stashRpcActionResult(result: unknown): Record<string, unknown>

declare namespace Deno {
  namespace core {
    namespace ops {
      function op_sanitize_html(html: string, componentId: string): string
      function op_fizz_chunk_try(streamId: string, text: string): number
      function op_fizz_chunk(streamId: string, text: string): Promise<void>
      function op_fizz_done(streamId: string): void
      function op_stream_promise_settled(streamId: string, ok: boolean, error: string): void
      function op_internal_log(message: string): void
      function op_get_csp_nonce(requestId: string): string
      function op_rari_put_rsc_binary(key: string, bytes: Uint8Array): void
      function op_rari_put_static_html(requestId: string, bytes: Uint8Array): void
      function op_rari_take_route_data(requestId: string): string | null
    }
  }
}
