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

// A shared 'use cache' result must not contain values remembered for the current visitor.
export function patchFlightCacheScopeForRari(source: string): string {
  return replaceOnce(
    source,
    REQUEST_CACHE,
    `var JSCompiler_inline_result = globalThis["~rari"]?.sharedReactCache?.();
      JSCompiler_inline_result ??= resolveRequest()?.cache ?? new Map();`,
    'getCacheForType in react-server-dom-webpack',
  )
}
