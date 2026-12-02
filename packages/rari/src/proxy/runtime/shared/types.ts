import type { ProxyResult } from '@/proxy/http/types'

export interface SimpleRequest {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
}

export interface SerializedProxyResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string | readonly string[]>>
  readonly body?: string
}

export type SimpleProxyResult = Omit<ProxyResult, 'response'> & {
  readonly response?: SerializedProxyResponse
}

export interface ResponseLike {
  readonly status?: number
  readonly headers?: {
    readonly get?: (name: string) => string | null
    readonly getSetCookie?: () => string[]
    readonly forEach?: (callback: (value: string, key: string) => void) => void
  }
  readonly cookies?: {
    readonly toSetCookieHeaders?: () => string[]
  }
  readonly text?: () => Promise<string>
  readonly body?: any
}
