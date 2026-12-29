module
prelude
public import Expected
import Scalars
import Anneal.MirWp
import Init.ByCases
import Init.Omega

namespace Proof

open Trusted.MirAst Trusted.MirSemantics
open Anneal.MirWp
open Scalars

theorem modulus_i32 : intWidthModulus .i32 = 4294967296 := rfl

/-! What the body's arithmetic does to numbers that fit. -/

section Arithmetic
variable {x y : Nat} (hx : x < intWidthModulus .i32) (hy : y < intWidthModulus .i32)
include hx hy

theorem op_eq : evalBinOp .eq (Spec.u32 x) (Spec.u32 y) = .ok (.bool (decide (x = y))) := by
  dsimp only [Spec.u32]
  rw [(evalBinOp_cmp_eq _ _ _ _).1, decodeScalar_unsigned_of_lt (lt_bits hx),
    decodeScalar_unsigned_of_lt (lt_bits hy), toNat_bits hx, toNat_bits hy]
  apply congrArg (fun b => Except.ok (Val.bool b))
  by_cases h : x = y
  · rw [h, decide_eq_true rfl]; exact beq_self_eq_true _
  · rw [decide_eq_false h]
    exact beq_eq_false_iff_ne.mpr (fun e => h (Int.ofNat.inj e))

theorem op_sub (h : y ≤ x) : evalBinOp .sub (Spec.u32 x) (Spec.u32 y) = .ok (Spec.u32 (x - y)) := by
  dsimp only [Spec.u32]
  rw [evalBinOp_sub_unsigned_eq _ (lt_bits hx) (lt_bits hy), toNat_bits hx, toNat_bits hy,
    show Nat.mod (x + (intWidthModulus .i32 - y)) (intWidthModulus .i32) = x - y from by
      rw [modulus_i32] at *
      change (x + (4294967296 - y)) % 4294967296 = x - y
      omega]

theorem op_add (h : x + y < intWidthModulus .i32) :
    evalBinOp .add (Spec.u32 x) (Spec.u32 y) = .ok (Spec.u32 (x + y)) := by
  dsimp only [Spec.u32]
  rw [evalBinOp_add_unsigned_eq _ (lt_bits hx) (lt_bits hy), toNat_bits hx, toNat_bits hy,
    show Nat.mod (x + y) (intWidthModulus .i32) = x + y from Nat.mod_eq_of_lt h]

end Arithmetic

theorem op_div {x : Nat} (hx : x < intWidthModulus .i32) :
    evalBinOp .div (Spec.u32 x) (Spec.u32 1000) = .ok (Spec.u32 (x / 1000)) := by
  have hq : x / 1000 < intWidthModulus .i32 := by rw [modulus_i32] at *; omega
  have hy : 1000 < intWidthModulus .i32 := by rw [modulus_i32]; omega
  have hTrunc : truncateBits .i32 (bvOfInt 128 (Int.ofNat (x / 1000))) =
      BitVec.ofNat 128 (x / 1000) := by
    rw [show bvOfInt 128 (Int.ofNat (x / 1000)) = BitVec.ofNat 128 (x / 1000) from by
      apply bitVec_eq_of_toNat_eq
      rw [toNat_bits hq]
      change (x / 1000) % 2 ^ 128 % 2 ^ 128 = x / 1000
      rw [modulus_i32] at hq
      omega]
    exact truncate_bits hq
  dsimp only [Spec.u32, evalBinOp, evalArithOp]
  rw [decodeScalar_unsigned_of_lt (lt_bits hx), decodeScalar_unsigned_of_lt (lt_bits hy),
    toNat_bits hx, toNat_bits hy]
  dsimp only [truncateScalar]
  rw [show intTdiv (Int.ofNat x) (Int.ofNat 1000) = Int.ofNat (x / 1000) from rfl, hTrunc]
  simp [BinOp.isShift, BinOp.isUnchecked, BinOp.isOverflowing, IntWidth.beq]

/-! One assignment. -/

theorem step_assign {body : Body} {bb : BasicBlock} {b i d : Nat} {ls ls₁ ls₂ : List LocalSlot}
    {ty : MirTy} {rv : Rvalue} {v : Val} {old : Option Val}
    (hBlock : Trusted.MirSemantics.getElem? body.basicBlocks b = some bb)
    (hStmt : Trusted.MirSemantics.getElem? bb.statements i = some (.assign ⟨d, []⟩ rv))
    (hTy : Trusted.MirSemantics.getElem? body.locals d = some ty)
    (hRv : evalRvalue body.locals ls entryMemory ty rv = .ok (v, ls₁, entryMemory))
    (hVal : checkVal v ty = true)
    (hOld : Trusted.MirSemantics.getElem? ls₁ d = some (.immediate old))
    (hSet : setElem? ls₁ d (.immediate (some v)) = some ls₂) :
    evalStep (bodyProg body) 0 (mkState b i ls) = .step (mkState b (i + 1) ls₂) := by
  have hWrite : writePlace ls₁ entryMemory d ty v = .ok (ls₂, entryMemory) := by
    unfold writePlace
    rw [hVal, ite_bool_false (rfl : (!true) = false), hOld]
    dsimp only
    rw [hSet]
  have hRun : evalStatement body ⟨0, b, i, ls, none, none, none⟩ entryMemory ⟨[]⟩
      (.assign ⟨d, []⟩ rv) = .step (mkState b (i + 1) ls₂) := by
    unfold evalStatement
    dsimp only
    rw [ite_bool_false (by rfl), hTy]; dsimp only; rw [hRv]; dsimp only; rw [hWrite]; rfl
  unfold evalStep
  dsimp only [mkState]
  rw [show activeFrameBody (bodyProg body) ⟨0, b, i, ls, none, none, none⟩ = some body from rfl]
  dsimp only
  rw [hBlock]; dsimp only
  rw [hStmt]; dsimp only
  exact congrArg (attachCallers []) hRun

theorem rvalue_binary {tys : List MirTy} {ls ls₁ ls₂ : List LocalSlot} {ty : MirTy} {op : BinOp}
    {l r : Operand} {x y v : Val}
    (hl : evalPrimitiveOperand tys ls entryMemory l = .ok (x, ls₁, entryMemory))
    (hr : evalPrimitiveOperand tys ls₁ entryMemory r = .ok (y, ls₂, entryMemory))
    (hOp : evalBinOp op x y = .ok v) :
    evalRvalue tys ls entryMemory ty (.binaryOp op l r) = .ok (v, ls₂, entryMemory) := by
  unfold evalRvalue
  dsimp only
  rw [hl]; dsimp only
  rw [hr]; dsimp only
  rw [hOp]

/-! The whole body. -/

def seconds (ms : Nat) : Nat := if ms = 0 then 1 else (ms - 1) / 1000 + 1

theorem u32_valid {n : Nat} (h : n < intWidthModulus .i32) :
    checkVal (Spec.u32 n) (.int .i32 false) = true := valid_int h

theorem executes {ms : Nat} (h : ms < intWidthModulus .i32) :
    Executes Captured.body_0
      (mkState 0 0 (initLocalsLoop Captured.body_0 [Spec.u32 ms] 0 Captured.body_0.locals))
      (Spec.u32 (seconds ms)) := by
  have h0 : 0 < intWidthModulus .i32 := by rw [modulus_i32]; omega
  have h1 : 1 < intWidthModulus .i32 := by rw [modulus_i32]; omega
  refine .next rfl (.next rfl (.next rfl ?_))
  refine .next (step_assign rfl rfl rfl rfl (u32_valid h) rfl rfl) ?_
  by_cases hz : ms = 0
  · have hEq := (op_eq h h0).trans (congrArg (fun b => Except.ok (Val.bool b)) (decide_eq_true hz))
    refine .next (step_assign rfl rfl rfl (rvalue_binary rfl rfl hEq) rfl rfl rfl) ?_
    rw [show seconds ms = 1 by simp [seconds, hz]]
    exact .next rfl (.next rfl (.next rfl (.next rfl (.next rfl (.next rfl (.ret rfl))))))
  · have hp : ms - 1 < intWidthModulus .i32 := by omega
    have hq : (ms - 1) / 1000 < intWidthModulus .i32 := by rw [modulus_i32] at *; omega
    have hs : (ms - 1) / 1000 + 1 < intWidthModulus .i32 := by rw [modulus_i32] at *; omega
    have hEq := (op_eq h h0).trans (congrArg (fun b => Except.ok (Val.bool b)) (decide_eq_false hz))
    refine .next (step_assign rfl rfl rfl (rvalue_binary rfl rfl hEq) rfl rfl rfl) ?_
    rw [show seconds ms = (ms - 1) / 1000 + 1 by simp [seconds, hz]]
    refine .next rfl (.next rfl (.next rfl (.next rfl (.next rfl
      (.next rfl (.next rfl (.next rfl ?_)))))))
    refine .next (step_assign rfl rfl rfl rfl (u32_valid h) rfl rfl) ?_
    refine .next (step_assign rfl rfl rfl
      (rvalue_binary rfl rfl (op_sub h h1 (Nat.pos_of_ne_zero hz))) (u32_valid hp) rfl rfl) ?_
    refine .next rfl (.next rfl (.next rfl ?_))
    refine .next (step_assign rfl rfl rfl
      (rvalue_binary rfl rfl (op_div hp)) (u32_valid hq) rfl rfl) ?_
    refine .next rfl ?_
    refine .next (step_assign rfl rfl rfl
      (rvalue_binary rfl rfl (op_add hq h1 hs)) (u32_valid hs) rfl rfl) ?_
    exact .next rfl (.next rfl (.ret rfl))

theorem rounds_up : Spec.roundsUp Captured.program := by
  intro ms hMax
  unfold Spec.u32Max at *
  have h : ms < intWidthModulus .i32 := by rw [modulus_i32]; omega
  refine ⟨seconds ms, behavior_of_returns rfl rfl ?_ (executes_returns (executes h)), ?_⟩
  · change checkArgsMatch _ [.int .i32 false] = true
    exact checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, u32_valid h, rfl⟩
  · unfold seconds
    split <;> omega

public theorem verify : Expected.claim := by
  refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, ?_, rounds_up⟩
  intro id body found
  cases id with
  | zero =>
    injection found with same
    subst same
    refine bodyVerified_of_safe rfl rfl (fun args valid _ => ?_)
    have hMatch : checkArgsMatch args [.int .i32 false] = true := valid
    let ⟨_, _, h1, c1, m1⟩ := checkArgsMatch_cons_iff.mp hMatch
    let ⟨ms, h, e⟩ := of_valid_int c1
    rw [h1, checkArgsMatch_nil_iff.mp m1, e]
    exact executes_safe (executes h)
  | succ _ => cases found

end Proof
