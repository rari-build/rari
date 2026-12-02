import type { CookieOptions, ResponseCookies } from './types'

class ResponseCookiesImpl implements ResponseCookies {
  private readonly cookies: Map<string, { name: string; value: string; options?: CookieOptions }>

  constructor() {
    this.cookies = new Map()
  }

  get(name: string) {
    const cookie = this.cookies.get(name)
    if (!cookie) return undefined

    return { name: cookie.name, value: cookie.value, path: cookie.options?.path }
  }

  getAll() {
    return Array.from(this.cookies.values(), cookie => ({
      name: cookie.name,
      value: cookie.value,
      path: cookie.options?.path,
    }))
  }

  set(
    nameOrOptions: string | Readonly<{ name: string; value: string } & CookieOptions>,
    value?: string,
    options?: Readonly<CookieOptions>,
  ): void {
    if (typeof nameOrOptions === 'string') {
      this.cookies.set(nameOrOptions, {
        name: nameOrOptions,
        value: value!,
        options,
      })
    } else {
      const { name, value: val, ...opts } = nameOrOptions
      this.cookies.set(name, {
        name,
        value: val,
        options: opts,
      })
    }
  }

  delete(name: string): void {
    this.cookies.delete(name)
  }

  toSetCookieHeaders(): string[] {
    return Array.from(this.cookies.values(), cookie => formatSetCookieHeader(cookie))
  }
}

function formatSetCookieHeader(cookie: {
  readonly name: string
  readonly value: string
  readonly options?: CookieOptions
}): string {
  let header = `${cookie.name}=${cookie.value}`
  const options = cookie.options
  if (options == null) return header

  if (options.path != null && options.path !== '') header += `; Path=${options.path}`
  if (options.domain != null && options.domain !== '') header += `; Domain=${options.domain}`
  if (options.maxAge != null) header += `; Max-Age=${options.maxAge}`
  if (options.expires) header += `; Expires=${options.expires.toUTCString()}`
  if (options.httpOnly) header += '; HttpOnly'
  if (options.secure) header += '; Secure'
  const sameSite = options.sameSite === true ? 'strict' : options.sameSite
  if (sameSite != null && sameSite !== false) header += `; SameSite=${sameSite}`
  if (options.priority != null) header += `; Priority=${options.priority}`
  if (options.partitioned === true) header += '; Partitioned'
  return header
}

export class RariResponse extends Response {
  readonly cookies: ResponseCookies

  constructor(body?: BodyInit | null, init?: ResponseInit) {
    super(body, init)
    this.cookies = new ResponseCookiesImpl()
  }

  static next(
    init?: Readonly<{
      readonly request?: {
        readonly headers?: Headers | { readonly [key: string]: string }
      }
    }>,
  ): RariResponse {
    const response = new RariResponse(null, {
      status: 200,
      headers: {
        'x-rari-proxy-continue': 'true',
      },
    })

    if (init?.request?.headers) {
      const headers =
        init.request.headers instanceof Headers
          ? init.request.headers
          : new Headers(init.request.headers)

      headers.forEach((value, key) => {
        response.headers.set(`x-rari-proxy-request-${key}`, value)
      })
    }

    return response
  }

  static redirect(url: string | URL, status?: number): RariResponse {
    const statusCode = status != null && status !== 0 ? status : 307
    return new RariResponse(null, {
      status: statusCode,
      headers: {
        Location: url.toString(),
      },
    })
  }

  static rewrite(destination: string | URL): RariResponse {
    const response = new RariResponse(null, {
      status: 200,
      headers: {
        'x-rari-proxy-rewrite': destination.toString(),
      },
    })
    return response
  }

  static json(data: unknown, init?: ResponseInit): RariResponse {
    const body = JSON.stringify(data)
    const headers = new Headers(init?.headers)
    headers.set('Content-Type', 'application/json')
    return new RariResponse(body, {
      ...init,
      headers,
    })
  }
}
