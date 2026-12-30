## Highlights

- **Fix: one visitor's data could be shown to another.** Upgrade `@rari/use-cache` and `rari` together. In 0.15.0 to 0.18.4 it could happen when:
  - a `'use cache'` or `'use cache: remote'` function read `cookies()` or `headers()`. The first visitor's result was stored and served to everyone.
  - a `'use cache: private'` function read `headers()`. Visitors who sent no cookies shared one result.
  - a cached function received a class instance or JSX. Different values could count as the same argument, so a call could return the result of an earlier one.
- **Fix: old data could come back after a revalidation.** A function that read its data just before `revalidateTag`, but finished after it, could store the old value and keep serving it. Those results are now thrown away.
- **Works in more places:** arrow functions, methods and functions inside other functions can now be cached, and the outer variables they use are part of the cache key. When a call can't be cached, the server logs a warning that says why.
- **Old values are refreshed in the background:** after `revalidate` passes, the next call gets the old value right away while rari computes a new one. After `expire`, callers wait for a new value.
- **Bring your own store:** `'use cache: remote'` can use a handler you write, as well as Redis and redb. See [Custom cache handlers](https://rari.build/docs/getting-started/deploying#custom-cache-handlers).
- **redb works with several rendering workers:** before, only the first worker could open the file.

The new [Caching guide](https://rari.build/docs/getting-started/caching) covers the directives, lifetimes and tags. The functions that control caching can now be imported from `rari/cache`.

## Breaking Changes

- **`cookies()` and `headers()` throw inside shared caches:** this applies to `'use cache'` and `'use cache: remote'`. Read them outside and pass in only the value you need, or use `'use cache: private'`.
- **Private results last for one request:** `'use cache: private'` no longer keeps anything on the server between requests, so the function runs again on each one. To reuse work between requests, move the part that isn't personal into a `'use cache'` function.
- **Directives that were ignored now count:** `'use cache'` on a nested function, arrow function or method used to do nothing, and now caches it. The build now fails if the function isn't `async` or uses `this`, or if the kind is misspelled, such as `'use cache: remtoe'`.
- **Old values can be served after `revalidate`:** a result used to be recomputed before it was returned, after 15 minutes by default. Now calls get the old value, however old it is, until a refresh in the background succeeds. To set a limit, use `expire`, for example `cacheLife({ revalidate: 60, expire: 3600 })`.
