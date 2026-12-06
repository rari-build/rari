// oxlint-disable typescript/prefer-readonly-parameter-types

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
      function op_rari_take_action_body(requestId: string): Uint8Array<ArrayBuffer>
      function op_rari_take_action_call(requestId: string): string
      function op_rari_record_revalidation(
        requestId: string,
        kind: 'tag' | 'path',
        value: string,
      ): void
      function op_get_cookies(requestId?: string): string
      function op_get_request_headers(requestId?: string): string
      function op_set_cookie(
        options: Readonly<{
          name: string
          value: string
          path?: string
          domain?: string
          expires?: string
          maxAge?: number
          httpOnly?: boolean
          secure?: boolean
          sameSite?: 'strict' | 'lax' | 'none'
          priority?: 'low' | 'medium' | 'high'
          partitioned?: boolean
          requestId?: string
        }>,
      ): void
      function op_delete_cookie(name: string, requestId?: string): void
      function op_cache_get(key: string, requestId?: string): any
      function op_cache_set(key: string, value: any, requestId?: string): void
      function op_fetch_with_cache(
        url: string,
        options: string,
        requestId?: string,
      ): Promise<{
        ok: boolean
        error?: string
        body?: string
        status: number
        statusText?: string
        headers?: Record<string, string>
        cached: boolean
        tags: string[]
      }>
      function op_bootstrap_no_color(): boolean
      function op_rari_has_node_modules_dir(): boolean
    }
  }
}
