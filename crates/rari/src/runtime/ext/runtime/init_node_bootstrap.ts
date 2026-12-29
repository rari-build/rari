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
}

const requestStorage = new AsyncLocalStorage<RariRequestStore>()
rari.requestStorage = requestStorage
rari.currentRequestId = () => requestStorage.getStore()?.requestId ?? ''

const REQUEST_SCOPED_KEYS = [
  'capturedElement',
  'blockingHeadScriptsHtml',
  'useCacheDynamicDepth',
  'pageCacheTags',
  'actionPostUrl',
  'isActionRefreshCompose',
  'actionRefreshElement',
  'actionRefreshSearch',
] as const

for (const key of REQUEST_SCOPED_KEYS) {
  let shared: unknown = Reflect.get(rari, key)
  Object.defineProperty(rari, key, {
    configurable: false,
    enumerable: true,
    get() {
      const state = requestStorage.getStore()?.state
      return state ? state[key] : shared
    },
    set(value: unknown) {
      const state = requestStorage.getStore()?.state
      if (state) state[key] = value
      else shared = value
    },
  })
}

rari.startRenderCache = () => {
  const state = requestStorage.getStore()?.state
  if (state) state.renderCache = new Map<unknown, unknown>()
}
rari.renderCache = () => {
  const cache = requestStorage.getStore()?.state?.renderCache
  return cache instanceof Map ? cache : undefined
}

rari.runInRequest = (requestId: string, run: () => unknown) =>
  requestStorage.run({ requestId, state: {} }, run)
