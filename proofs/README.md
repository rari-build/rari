# Proofs

`just check-proofs` checks these with [Anneal](https://github.com/google/anneal), which compiles the shipped Rust
file and has Lean check a proof about the result. It needs x86-64 Linux with `bwrap`, and downloads a toolchain of
about 1 GB. Emulation on Apple silicon is not enough.

| Proof             | Rust                                                   | What holds for every input                                                                        |
| ----------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `heal-policy`     | `crates/rari/src/runtime/factory/pool/heal_policy.rs`  | `may_heal` returns, and is `true` exactly when `MayHeal`                                          |
| `cache-freshness` | `crates/rari/src/runtime/freshness_policy.rs`          | a tag revalidated after an entry's work started is never unchanged, even once it was forgotten    |
| `cache-ttl`       | `crates/rari/src/runtime/ext/rari/cache/ttl_policy.rs` | the seconds are never 0, never shorter than the TTL, and under a second longer (0 ms becomes 1 s) |

`Spec.lean` says what is proven and is the file to review. Lean checks `Proof.lean` and `common/`, so they need no
trust.

## Limits

Anneal is alpha software and has not been audited. It accepts only functions over integers and booleans, in a file
with no dependencies, which is why these files stand alone. The code around them is not covered:

- `heal-policy`: how the pool reads its atomics before calling `may_heal`, and what happens between that call and the
  heal.
- `cache-freshness`: `Record.after` in `Spec.lean` describes by hand how `shared_use_cache.rs` and `redb_cache.rs`
  update their records. When either changes how it counts, lists or forgets tags, change `Record.after` to match.
  Redis (Lua) and the JavaScript fallback have their own copies of the rule, which only tests cover.
- `cache-ttl`: the default TTL, where 0 means that entries never expire, and Redis itself.

When one of these functions changes, its `Proof.lean` must change with it. When its intended behavior changes, change
`Spec.lean` first.
