# Protocol models

`just check-models` runs [TLC](https://github.com/tlaplus/tlaplus) over the models here. It needs Java and
downloads a pinned `tla2tools.jar` into `.build/tla`.

Both models check one property, `NoStaleRead`: once a revalidation finishes, no call that starts later returns a
value with that tag computed from data read before the revalidation. TLC searches every interleaving of each
instance. All instances have two tags.

## In-memory `'use cache'`

`UseCacheInMemory.tla` models two isolates sharing one process's store: cached calls, `revalidateTag`, TTL expiry,
LRU eviction, and the bounded generation and tag tables. `shared` configs keep values in the shared store and
`local` ones in the isolate that computed them.

| Config                     | Instance                                                   |
| -------------------------- | ---------------------------------------------------------- |
| `in-memory-shared`/`local` | one call per isolate, two keys, two revalidations          |
| `in-memory-*-joins`        | three calls, one key, two revalidations                    |
| `in-memory-repeated-calls` | calls that repeat without limit, one key, one revalidation |

## `'use cache: remote'`

`UseCacheRemote.tla` models two processes sharing one Redis: remote calls, `revalidateTag`, expiry, a full tag
record, Redis evicting the record, and revalidations made while a process cannot reach Redis. Other processes
cannot see those until they are delivered, so until then the property covers only the process that made them. All
configs have two revalidations.

| Config                       | Instance                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `remote-two-keys`            | one call per process, two keys, with outages                                  |
| `remote-joins`               | three calls, one key                                                          |
| `remote-nested`              | one call per process that may use a function cached in memory                 |
| `remote-nested-joins`        | two such calls in one process                                                 |
| `remote-outage-joins`        | two calls in one process, one key, with outages                               |
| `remote-outage-nested`       | one call per process that may use a function cached in memory, with an outage |
| `remote-outage-nested-joins` | two such calls in one process, with an outage                                 |

## Limits

The models assume that a database write finishes before `revalidateTag` is called, that each store op or Redis
script is atomic, that Redis does not lose acknowledged writes, and that a process does not exit while a
revalidation waits for Redis. Larger instances are not covered. The delay before another process's in-memory and
page caches notice a remote revalidation is not modeled, nor are the response, layout and static caches.

The models check the design, not the code. `test/unit/runtime/shared-use-cache.test.ts`,
`test/unit/runtime/use-cache-revalidation.test.ts` and `test/e2e/use-cache-instances.spec.ts` run the same races
against the implementation. Update the models when the protocol changes.
