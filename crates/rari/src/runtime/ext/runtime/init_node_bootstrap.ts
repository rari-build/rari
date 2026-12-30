/// <reference types="node" />

import { AsyncLocalStorage } from 'node:async_hooks'
import { core, internals } from 'ext:core/mod.js'

// 99_main.js normally calls core.setBuildInfo during bootstrap. Without it,
// core.build.arch stays "unknown" and node:process bootstrap throws in arch().
const { target } = core.ops.op_snapshot_options()
core.setBuildInfo(target)

// rari filters 99_main.js and uses init_runtime instead. Stash node-defer
// bootstrap args so node:process self-bootstraps on first import.
internals.__nodeBootstrapArgs = {
  usesLocalNodeModulesDir: core.ops.op_rari_has_node_modules_dir(),
  runningOnMainThread: true,
  argv0: undefined,
  nodeDebug: '',
  denoArgs: core.ops.op_bootstrap_args(),
  denoVersion: Deno.version,
}

const rari = (g['~rari'] ??= {})

interface RariRequestStore {
  requestId: string
  streamId?: string
  capturedElement?: unknown
  state?: Record<string, unknown>
  pageState?: Record<string, unknown>
  renderCache?: Map<unknown, unknown>
}

const requestStorage = new AsyncLocalStorage<RariRequestStore>()
rari.requestStorage = requestStorage
rari.currentRequestId = () => requestStorage.getStore()?.requestId ?? ''

const REQUEST_SCOPED_KEYS = [
  'capturedElement',
  'blockingHeadScriptsHtml',
  'useCacheDynamicDepth',
  'pageCacheTags',
  'pageCacheLife',
  'pageExpiresAt',
  'readsRequestData',
  'actionPostUrl',
  'isActionRefreshCompose',
  'actionRefreshElement',
  'actionRefreshSearch',
] as const

/** What rendering a page finds out about it, which even scripts that belong to no request keep apart. */
const PAGE_KEYS: ReadonlySet<string> = new Set([
  'useCacheDynamicDepth',
  'pageCacheTags',
  'pageCacheLife',
  'pageExpiresAt',
  'readsRequestData',
])

function stateFor(key: string): Record<string, unknown> | undefined {
  const store = requestStorage.getStore()
  return store?.state ?? (PAGE_KEYS.has(key) ? store?.pageState : undefined)
}

for (const key of REQUEST_SCOPED_KEYS) {
  let shared: unknown = Reflect.get(rari, key)
  Object.defineProperty(rari, key, {
    configurable: false,
    enumerable: true,
    get() {
      const state = stateFor(key)
      return state ? state[key] : shared
    },
    set(value: unknown) {
      const state = stateFor(key)
      if (state) state[key] = value
      else shared = value
    },
  })
}

rari.pageLife = () => {
  const life = rari.pageCacheLife
  if (!life) return rari.readsRequestData === true ? { stale: 0 } : undefined

  return {
    maxAge: Math.max((rari.pageExpiresAt ?? 0) - Date.now(), 0) / 1000,
    stale: rari.readsRequestData === true ? 0 : (life.stale ?? 0),
  }
}

const renderCaches = new Map<string, Map<unknown, unknown>>()

function renderCacheFor(requestId: string): Map<unknown, unknown> {
  const existing = renderCaches.get(requestId)
  if (existing) return existing

  for (const id of renderCaches.keys())
    if (core.ops.op_rari_is_request_active(id) !== true) renderCaches.delete(id)

  const cache = new Map<unknown, unknown>()
  renderCaches.set(requestId, cache)
  return cache
}

rari.startRenderCache = () => {
  const store = requestStorage.getStore()
  if (store && !store.renderCache && store.requestId !== '') renderCacheFor(store.requestId)
}
rari.renderCache = () => {
  const store = requestStorage.getStore()
  return store?.renderCache ?? renderCaches.get(store?.requestId ?? '')
}
rari.runWithRenderCache = (requestId: string, run: () => unknown) =>
  requestStorage.run(
    {
      requestId: '',
      pageState: {},
      renderCache: requestId === '' ? new Map<unknown, unknown>() : renderCacheFor(requestId),
    },
    run,
  )

rari.runInRequest = (requestId: string, run: () => unknown) =>
  requestStorage.run({ requestId, state: {} }, run)
