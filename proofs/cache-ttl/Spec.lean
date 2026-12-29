module
prelude
public import Trusted.MirSemantics

@[expose] public section

namespace Spec

open Trusted.MirAst Trusted.MirSemantics

def u32Max : Nat := 4294967295

def u32 (n : Nat) : Val := .scalar ⟨.i32, false, BitVec.ofNat 128 n⟩

/-- For every TTL, `ttl_ms_to_secs` returns a number of seconds that is never 0, never
shorter than the TTL, and less than a second longer, except that 0 ms becomes 1 s. -/
def roundsUp (program : Program) : Prop :=
  ∀ ms : Nat, ms ≤ u32Max →
    ∃ secs : Nat,
      Behavior (entryProgForBody program 0) { args := [u32 ms] } (.returned ⟨u32 secs, ⟨[]⟩⟩) ∧
      0 < secs ∧ secs ≤ u32Max ∧ ms ≤ secs * 1000 ∧ (ms ≠ 0 → secs * 1000 < ms + 1000) ∧
      (ms = 0 → secs = 1)

def specs : Specs := ⟨fun _ _ => True, roundsUp⟩

end Spec

end
