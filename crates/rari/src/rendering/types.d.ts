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

interface ServerActionCall {
  readonly mode: 'form' | 'reply' | 'reply-multipart'
  readonly actionId: string
  readonly contentType: string
}
