// oxlint-disable typescript/prefer-readonly-parameter-types

declare namespace Deno {
  namespace core {
    namespace ops {
      function op_get_cookies(requestId?: string): string
      function op_get_request_headers(requestId?: string): string
      function op_get_csp_nonce(requestId: string): string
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
    }
  }
}
