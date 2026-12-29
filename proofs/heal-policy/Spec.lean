module
prelude
public import Trusted.MirSemantics

@[expose] public section

namespace Spec

open Trusted.MirAst Trusted.MirSemantics

def healDisabled : Nat := 18446744073709551615

/-- When a slot may be healed, over unbounded naturals. -/
def MayHeal (isHealthy : Bool) (unhealthySince now healAfter : Nat)
    (anySlotHealthy alreadyAttempted : Bool) : Prop :=
  isHealthy = false ∧ unhealthySince ≠ 0 ∧ healAfter ≠ healDisabled ∧
    (healAfter = 0 ∨ unhealthySince + healAfter ≤ now ∨
      (anySlotHealthy = false ∧ alreadyAttempted = false))

def IsU64 (bits : BitVec 128) : Prop := truncateBits .i64 bits = bits

def u64 (bits : BitVec 128) : Val := .scalar ⟨.i64, false, bits⟩

/-- For every input, `may_heal` returns, and returns `true` exactly when `MayHeal`. -/
def decidesMayHeal (program : Program) : Prop :=
  ∀ (isHealthy : Bool) (unhealthySince now healAfter : BitVec 128)
    (anySlotHealthy alreadyAttempted : Bool),
    IsU64 unhealthySince → IsU64 now → IsU64 healAfter →
    ∃ result : Bool,
      Behavior (entryProgForBody program 0)
        { args := [.bool isHealthy, u64 unhealthySince, u64 now, u64 healAfter,
            .bool anySlotHealthy, .bool alreadyAttempted] }
        (.returned ⟨.bool result, ⟨[]⟩⟩) ∧
      (result = true ↔ MayHeal isHealthy unhealthySince.toNat now.toNat healAfter.toNat
        anySlotHealthy alreadyAttempted)

def specs : Specs := ⟨fun _ _ => True, decidesMayHeal⟩

end Spec

end
