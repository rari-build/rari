import { replaceOnce } from './replace-once.ts'

export const REACT_SERVER_CACHE = 'rari-react-server-cache'

const CLIENT_CACHE = `exports.cache = function (fn) {
  return function () {
    return fn.apply(null, arguments);
  };
};`

const REQUEST_CACHE = `var JSCompiler_inline_result = (JSCompiler_inline_result =
        resolveRequest())
        ? JSCompiler_inline_result.cache
        : new Map();`

// Server and client components share one React instance, and React's client build never
// remembers anything in cache(). The server implementation passes through outside a render.
export function patchReactCacheForRari(source: string): string {
  return replaceOnce(
    source,
    CLIENT_CACHE,
    `exports.cache = require("${REACT_SERVER_CACHE}").cache;`,
    'the client cache() passthrough in react',
  )
}

const OWN_CACHE = 'this.cache = new Map();'
const INSTALL_DISPATCHER = 'ReactSharedInternalsServer.A = DefaultAsyncDispatcher;'

// A shared 'use cache' result must not contain values remembered for the current visitor.
// The root layout runs before the Flight render starts, so both use the render's cache.
export function patchFlightCacheScopeForRari(source: string): string {
  const scoped = replaceOnce(
    source,
    REQUEST_CACHE,
    `var JSCompiler_inline_result = globalThis["~rari"]?.sharedReactCache?.();
      JSCompiler_inline_result ??= resolveRequest()?.cache ?? globalThis["~rari"]?.renderCache?.() ?? new Map();`,
    'getCacheForType in react-server-dom-webpack',
  )
  const shared = replaceOnce(
    scoped,
    OWN_CACHE,
    'this.cache = globalThis["~rari"]?.renderCache?.() ?? new Map();',
    'the request cache in react-server-dom-webpack',
  )
  return `${replaceOnce(shared, INSTALL_DISPATCHER, INSTALL_DISPATCHER, 'the cache dispatcher')}\n${INSTALL_DISPATCHER}\n`
}
