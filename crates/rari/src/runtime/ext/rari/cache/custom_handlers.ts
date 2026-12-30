// oxlint-disable typescript/prefer-readonly-parameter-types
;(function initCustomCacheHandlers() {
  interface Entry {
    value: Uint8Array
    tags: string[]
    storedAt: number
  }

  interface Handler {
    get: (key: string) => Promise<unknown>
    set: (key: string, entry: Entry & { expiresAt: number }) => Promise<void>
    delete: (key: string) => Promise<void>
    revalidateTags: (tags: string[], at: number) => Promise<void>
    lastRevalidated: (tags: string[]) => Promise<unknown>
  }

  interface Answer {
    value?: Uint8Array
    tags?: string[]
    at?: number
  }

  type Start = NonNullable<NonNullable<(typeof g)['~rari']>['startCacheHandlers']>

  const METHODS = ['get', 'set', 'delete', 'revalidateTags', 'lastRevalidated'] as const
  const NOTHING = new Uint8Array()

  function describe(error: unknown): string {
    return error instanceof Error ? (error.stack ?? error.message) : String(error)
  }

  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
  }

  function assertHandler(name: string, handler: unknown): asserts handler is Handler {
    const missing = METHODS.filter(
      method => !isRecord(handler) || typeof handler[method] !== 'function',
    )
    if (missing.length > 0)
      throw new TypeError(`cache.handlers.${name}: the default export has no ${missing.join(', ')}`)
  }

  function isEntry(entry: unknown): entry is Entry {
    return (
      isRecord(entry) &&
      entry.value instanceof Uint8Array &&
      Array.isArray(entry.tags) &&
      typeof entry.storedAt === 'number'
    )
  }

  async function lastRevalidated(handler: Handler, tags: string[]): Promise<number> {
    const at = await handler.lastRevalidated(tags)
    if (typeof at !== 'number' || Number.isNaN(at))
      throw new TypeError('lastRevalidated() must return a time in milliseconds, or 0')
    return at
  }

  async function read(handler: Handler, key: string): Promise<Answer> {
    const entry = await handler.get(key)
    if (entry == null) return {}
    if (!isEntry(entry))
      throw new TypeError('get() must return { value: Uint8Array, tags, storedAt } or undefined')

    const { value, tags, storedAt } = entry
    const isStale = tags.length > 0 && (await lastRevalidated(handler, tags)) >= storedAt
    return isStale ? {} : { value, tags }
  }

  async function run(handler: Handler, call: CacheHandlerCall): Promise<Answer> {
    switch (call.method) {
      case 'get':
        return read(handler, call.key)
      case 'set': {
        const { key, value, tags, storedAt, expiresAt } = call
        await handler.set(key, { value, tags, storedAt, expiresAt })
        return {}
      }
      case 'delete':
        await handler.delete(call.key)
        return {}
      case 'revalidateTags':
        await handler.revalidateTags(call.tags, call.at)
        return {}
      case 'lastRevalidated':
        return { at: await lastRevalidated(handler, call.tags) }
      default:
        throw new Error('unknown cache handler method')
    }
  }

  async function answer(handlers: ReadonlyMap<string, Handler>, call: CacheHandlerCall) {
    const { op_cache_handler_reply: reply } = Deno.core.ops
    try {
      const handler = handlers.get(call.handler)
      if (!handler) throw new Error(`cache.handlers.${call.handler} is not loaded`)
      const { value, tags, at = 0 } = await run(handler, call)
      reply(call.id, { found: value !== undefined, tags, at }, value ?? NOTHING)
    } catch (error) {
      reply(call.id, { error: describe(error) }, NOTHING)
    }
  }

  async function serve(host: number, handlers: ReadonlyMap<string, Handler>) {
    const { op_cache_handler_next: next } = Deno.core.ops
    for (let call = await next(host); call != null; call = await next(host))
      void answer(handlers, call)
  }

  async function load(modules: Readonly<Record<string, string>>) {
    const handlers = new Map<string, Handler>()
    for (const [name, url] of Object.entries(modules)) {
      const module: unknown = await import(url)
      const handler = isRecord(module) ? module.default : undefined
      assertHandler(name, handler)
      handlers.set(name, handler)
    }
    return handlers
  }

  let started: ReturnType<Start> | undefined

  async function start(host: number, modules: Readonly<Record<string, string>>) {
    try {
      void serve(host, await load(modules))
      return { ready: true }
    } catch (error) {
      started = undefined
      return { ready: false, error: describe(error) }
    }
  }

  const rari = (g['~rari'] ??= {})
  rari.startCacheHandlers ??= async (host, modules) => (started ??= start(host, modules))
})()
