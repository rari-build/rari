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
