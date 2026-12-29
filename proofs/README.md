# Proofs

`just check-proofs` checks these with [Anneal](https://github.com/google/anneal), which compiles the shipped Rust
file and has Lean check a proof about the result. It needs x86-64 Linux with `bwrap`, and downloads a toolchain of
about 1 GB. Emulation on Apple silicon is not enough.

| Proof         | Rust                                                  | What holds for every input                               |
| ------------- | ----------------------------------------------------- | -------------------------------------------------------- |
| `heal-policy` | `crates/rari/src/runtime/factory/pool/heal_policy.rs` | `may_heal` returns, and is `true` exactly when `MayHeal` |

`Spec.lean` says what is proven and is the file to review. Lean checks `Proof.lean`, so it needs no trust.

## Limits

Anneal is alpha software and has not been audited. It accepts only functions over integers and booleans, in a file
with no dependencies, which is why `heal_policy.rs` stands alone. The proof does not cover how the pool reads its
atomics before calling `may_heal`, or what happens between that call and the heal.

When `may_heal` changes, `paths` in `Proof.lean` must change with it. When its intended behavior changes, change
`Spec.lean` first.
