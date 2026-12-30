const STALE_TIME_HEADER = 'x-rari-stale-time'
const MAX_ENTRIES = 50

interface StoredResponse {
  readonly body: Promise<ArrayBuffer | null>
  readonly headers: Headers
  readonly status: number
  readonly url: string
  readonly expiresAt: number
  readonly revalidationMark: number
}

export interface NavigationResponse {
  readonly response: Response
  readonly url: string
  /** The revalidation mark when the response was requested. */
  readonly revalidationMark: number
}

async function readBody(response: Response): Promise<ArrayBuffer | null> {
  try {
    return await response.arrayBuffer()
  } catch {
    return null
  }
}

/** Keeps navigation responses for as long as the server says a browser may reuse them. */
export class ReusableResponses {
  private readonly entries = new Map<string, StoredResponse>()

  remember(key: string, response: Response, revalidationMark: number): void {
    const staleSeconds = Number(response.headers.get(STALE_TIME_HEADER) ?? 0)
    if (!response.ok || Number.isNaN(staleSeconds) || staleSeconds <= 0) return

    this.entries.delete(key)
    this.entries.set(key, {
      body: readBody(response.clone()),
      headers: new Headers(response.headers),
      status: response.status,
      url: response.url,
      expiresAt: Date.now() + staleSeconds * 1000,
      revalidationMark,
    })
    const oldest = this.entries.keys().next().value
    if (this.entries.size > MAX_ENTRIES && oldest !== undefined) this.entries.delete(oldest)
  }

  async findOrFetch(
    currentKey: () => string,
    currentMark: () => number,
    fetchResponse: () => Promise<Response>,
  ): Promise<NavigationResponse> {
    const wantedKey = currentKey()
    const reused = await this.find(wantedKey, currentMark)
    const key = currentKey()
    if (reused && key === wantedKey) return reused

    const revalidationMark = currentMark()
    const response = await fetchResponse()
    this.remember(key, response, revalidationMark)
    return { response, url: response.url, revalidationMark }
  }

  async find(key: string, currentMark: () => number): Promise<NavigationResponse | undefined> {
    const stored = this.entries.get(key)
    if (!stored) return undefined

    const isUsable = () =>
      Date.now() < stored.expiresAt && stored.revalidationMark === currentMark()
    const body = isUsable() ? await stored.body : null
    if (body === null || !isUsable()) {
      if (this.entries.get(key) === stored) this.entries.delete(key)
      return undefined
    }
    const { headers, status, url, revalidationMark } = stored
    return { response: new Response(body, { headers, status }), url, revalidationMark }
  }
}
