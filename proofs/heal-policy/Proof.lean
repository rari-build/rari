module
prelude
public import Expected
import Anneal.MirSymExec
import Init.Data.List.Lemmas
import Init.Omega
import Init.RCases

namespace Proof

open Trusted.MirAst Trusted.MirSemantics
open Anneal.MirWp Anneal.MirSymExec Anneal.MirTotal

/-! Every path through the captured body, found by symbolic execution. -/

noncomputable def isHealthy : SymBool := .var 0
noncomputable def since : SymScalar := .var 1 .i64 false
noncomputable def now : SymScalar := .var 2 .i64 false
noncomputable def healAfter : SymScalar := .var 3 .i64 false
noncomputable def anySlotHealthy : SymBool := .var 4
noncomputable def alreadyAttempted : SymBool := .var 5

noncomputable def arguments : List SymVal :=
  [.bool isHealthy, .scalar since, .scalar now, .scalar healAfter,
    .bool anySlotHealthy, .bool alreadyAttempted]

noncomputable def literal (n : Nat) : SymScalar := .lit ⟨.i64, false, BitVec.ofNat 128 n⟩
noncomputable def and (a b : SymBool) : SymBool := .bin .bitAnd a b

noncomputable def neverUnhealthy : SymBool := .cmp .eq since (literal 0)
noncomputable def disabled : SymBool := .cmp .eq healAfter (literal Spec.healDisabled)
noncomputable def clockAdvanced : SymBool := .cmp .gt now since
noncomputable def served (elapsed : SymScalar) : SymBool := .cmp .ge elapsed healAfter

noncomputable def unhealthy : SymBool := and (.not isHealthy) (.not neverUnhealthy)
noncomputable def healing : SymBool := and unhealthy (.not disabled)
noncomputable def advanced : SymBool := and healing clockAdvanced
noncomputable def stalled : SymBool := and healing (.not clockAdvanced)
noncomputable def elapsed : SymScalar := .binOp .sub now since

noncomputable def paths : List (SymBool × SymVal) :=
  [ (and (and advanced (.not (served elapsed))) (.not anySlotHealthy), .bool (.not alreadyAttempted)),
    (and (and advanced (.not (served elapsed))) anySlotHealthy, .conc (.bool false)),
    (and (and stalled (.not (served (literal 0)))) (.not anySlotHealthy), .bool (.not alreadyAttempted)),
    (and advanced (served elapsed), .conc (.bool true)),
    (and (and stalled (.not (served (literal 0)))) anySlotHealthy, .conc (.bool false)),
    (and stalled (served (literal 0)), .conc (.bool true)),
    (and unhealthy disabled, .conc (.bool false)),
    (and (.not isHealthy) neverUnhealthy, .conc (.bool false)),
    (isHealthy, .conc (.bool false)) ]

set_option smartUnfolding false in
theorem body_paths :
    symRunPaths Captured.body_0 100 (.lit true) (symEntry Captured.body_0 arguments) =
      some paths := rfl

/-! What symbolic conditions mean for concrete arguments. -/

theorem modulus_i64 : intWidthModulus .i64 = 18446744073709551616 := rfl

theorem lt_of_isU64 {b : BitVec 128} (h : Spec.IsU64 b) : b.toNat < intWidthModulus .i64 := by
  have hNat := congrArg BitVec.toNat h
  rw [toNat_truncateBits] at hNat
  rw [← hNat]
  exact Nat.mod_lt _ (intWidth_modulus_pos _)

theorem eval_var {env : SymEnv} {i : Nat} {b : BitVec 128} (h : env i = Spec.u64 b)
    (hb : Spec.IsU64 b) : (SymScalar.var i .i64 false).eval env = ⟨.i64, false, b⟩ := by
  dsimp only [SymScalar.eval]
  rw [h]
  dsimp only [Spec.u64]
  rw [truncateBitsComp_eq, hb]

theorem eval_literal (env : SymEnv) {n : Nat} (h : n < intWidthModulus .i64) :
    (literal n).eval env = ⟨.i64, false, BitVec.ofNat 128 n⟩ := by
  have hNat : (BitVec.ofNat 128 n).toNat = n :=
    Nat.mod_eq_of_lt (Nat.lt_of_lt_of_le h (intWidthModulus_le_pow_128 _))
  dsimp only [literal, SymScalar.eval]
  rw [truncateBitsComp_eq, truncateBits_of_toNat_lt (by rw [hNat]; exact h)]

theorem eval_and (env : SymEnv) (a b : SymBool) :
    (and a b).eval env = (a.eval env && b.eval env) := by
  dsimp only [and, SymBool.eval]
  cases a.eval env <;> cases b.eval env <;> rfl

theorem eval_not (env : SymEnv) (a : SymBool) : (SymBool.not a).eval env = !a.eval env := rfl

section Comparisons
variable {env : SymEnv} {l r : SymScalar} {x y : BitVec 128}
  (hl : l.eval env = ⟨.i64, false, x⟩) (hr : r.eval env = ⟨.i64, false, y⟩)
  (hx : x.toNat < intWidthModulus .i64) (hy : y.toNat < intWidthModulus .i64)
include hl hr hx hy

theorem eval_eq : (SymBool.cmp .eq l r).eval env = true ↔ x.toNat = y.toNat := by
  dsimp only [SymBool.eval]
  rw [hl, hr, evalBinOpComp_eq, (evalBinOp_cmp_eq _ _ _ _).1,
    decodeScalar_unsigned_of_lt hx, decodeScalar_unsigned_of_lt hy]
  exact ⟨fun h => Int.ofNat.inj (eq_of_beq h), fun h => by dsimp only; rw [h]; exact beq_self_eq_true _⟩

theorem eval_gt : (SymBool.cmp .gt l r).eval env = true ↔ y.toNat < x.toNat := by
  dsimp only [SymBool.eval]
  rw [hl, hr, evalBinOpComp_eq, (evalBinOp_cmp_eq _ _ _ _).2.2.2.2.1,
    decodeScalar_unsigned_of_lt hx, decodeScalar_unsigned_of_lt hy]
  exact ⟨fun h => Int.ofNat_lt.mp (of_decide_eq_true h), fun h => decide_eq_true (Int.ofNat_lt.mpr h)⟩

theorem eval_ge : (SymBool.cmp .ge l r).eval env = true ↔ y.toNat ≤ x.toNat := by
  dsimp only [SymBool.eval]
  rw [hl, hr, evalBinOpComp_eq, (evalBinOp_cmp_eq _ _ _ _).2.2.2.2.2,
    decodeScalar_unsigned_of_lt hx, decodeScalar_unsigned_of_lt hy]
  exact ⟨fun h => Int.ofNat_le.mp (of_decide_eq_true h), fun h => decide_eq_true (Int.ofNat_le.mpr h)⟩

theorem eval_sub (h : y.toNat < x.toNat) :
    ∃ d : BitVec 128, (SymScalar.binOp .sub l r).eval env = ⟨.i64, false, d⟩ ∧
      d.toNat = x.toNat - y.toNat := by
  dsimp only [SymScalar.eval]
  rw [hl, hr, evalBinOpComp_eq, evalBinOp_sub_unsigned_eq _ hx hy]
  refine ⟨_, rfl, ?_⟩
  rw [modulus_i64] at *
  change ((x.toNat + (18446744073709551616 - y.toNat)) % 18446744073709551616) % 2 ^ 128 = _
  omega

end Comparisons

/-! From paths to the specification. -/

noncomputable def environment (h : Bool) (s n a : BitVec 128) (any tried : Bool) : SymEnv
  | 0 => .bool h
  | 1 => Spec.u64 s
  | 2 => Spec.u64 n
  | 3 => Spec.u64 a
  | 4 => .bool any
  | _ => .bool tried

theorem arguments_eval (h : Bool) {s n a : BitVec 128} (any tried : Bool)
    (hs : Spec.IsU64 s) (hn : Spec.IsU64 n) (ha : Spec.IsU64 a) :
    arguments.map (SymVal.eval (environment h s n a any tried)) =
      [.bool h, Spec.u64 s, Spec.u64 n, Spec.u64 a, .bool any, .bool tried] := by
  dsimp only [arguments, List.map, SymVal.eval, since, now, healAfter]
  rw [eval_var rfl hs, eval_var rfl hn, eval_var rfl ha]
  rfl

theorem path_decides (h : Bool) {s n a : BitVec 128} (any tried : Bool)
    (hs : Spec.IsU64 s) (hn : Spec.IsU64 n) (ha : Spec.IsU64 a) {path : SymBool × SymVal}
    (hMem : path ∈ paths) (hTaken : path.1.eval (environment h s n a any tried) = true) :
    ∃ result : Bool, path.2.eval (environment h s n a any tried) = .bool result ∧
      (result = true ↔ Spec.MayHeal h s.toNat n.toNat a.toNat any tried) := by
  have ls := lt_of_isU64 hs
  have ln := lt_of_isU64 hn
  have la := lt_of_isU64 ha
  let env := environment h s n a any tried
  have vs : since.eval env = _ := eval_var rfl hs
  have vn : now.eval env = _ := eval_var rfl hn
  have va : healAfter.eval env = _ := eval_var rfl ha
  have l0 : 0 < intWidthModulus .i64 := by rw [modulus_i64]; omega
  have lm : Spec.healDisabled < intWidthModulus .i64 := by
    rw [modulus_i64]; unfold Spec.healDisabled; omega
  have e0 : neverUnhealthy.eval env = true ↔ s.toNat = 0 := eval_eq vs (eval_literal env l0) ls l0
  have em : disabled.eval env = true ↔ a.toNat = Spec.healDisabled :=
    eval_eq va (eval_literal env lm) la lm
  have eg : clockAdvanced.eval env = true ↔ s.toNat < n.toNat := eval_gt vn vs ln ls
  have ez : (served (literal 0)).eval env = true ↔ a.toNat ≤ 0 :=
    eval_ge (eval_literal env l0) va l0 la
  have ed : s.toNat < n.toNat →
      ((served elapsed).eval env = true ↔ a.toNat ≤ n.toNat - s.toNat) := fun hlt => by
    let ⟨d, hd, hNat⟩ := eval_sub vn vs ln ls hlt
    have ld : d.toNat < intWidthModulus .i64 := by omega
    rw [← hNat]
    exact eval_ge hd va ld la
  have eh : isHealthy.eval env = h := rfl
  have ea : anySlotHealthy.eval env = any := rfl
  have et : alreadyAttempted.eval env = tried := rfl
  change path.1.eval env = true at hTaken
  change ∃ result : Bool, path.2.eval env = .bool result ∧ _
  unfold Spec.MayHeal
  simp only [paths, List.mem_cons, List.not_mem_nil, or_false] at hMem
  rcases hMem with hp | hp | hp | hp | hp | hp | hp | hp | hp <;> subst hp <;>
    refine ⟨_, rfl, ?_⟩ <;>
    simp only [advanced, stalled, healing, unhealthy, eval_and, eval_not, eh, ea, et,
      Bool.and_eq_true, Bool.not_eq_true', ← Bool.not_eq_true, e0, em, eg, ez] at hTaken ⊢ <;>
    first
    | (have hd := ed (by omega); rw [hd] at hTaken; cases h <;> cases any <;> cases tried <;> simp_all <;> omega)
    | (cases h <;> cases any <;> cases tried <;> simp_all <;> omega)

theorem executes (h : Bool) {s n a : BitVec 128} (any tried : Bool)
    (hs : Spec.IsU64 s) (hn : Spec.IsU64 n) (ha : Spec.IsU64 a) :
    ∃ result : Bool,
      Executes Captured.body_0
        (mkState 0 0 (initLocalsLoop Captured.body_0
          [.bool h, Spec.u64 s, Spec.u64 n, Spec.u64 a, .bool any, .bool tried] 0
          Captured.body_0.locals))
        (.bool result) ∧
      (result = true ↔ Spec.MayHeal h s.toNat n.toNat a.toNat any tried) := by
  let ⟨path, hMem, hTaken, hRun⟩ :=
    symRunPaths_sound rfl body_paths (environment h s n a any tried) rfl
  let ⟨result, hResult, hIff⟩ := path_decides h any tried hs hn ha hMem hTaken
  rw [symEntry_toState, arguments_eval h any tried hs hn ha, hResult] at hRun
  exact ⟨result, hRun, hIff⟩

theorem valid_arguments {args : List Val} (valid : ValidEntryArgs Captured.body_0 args) :
    ∃ (h : Bool) (s n a : BitVec 128) (any tried : Bool),
      Spec.IsU64 s ∧ Spec.IsU64 n ∧ Spec.IsU64 a ∧
      args = [.bool h, Spec.u64 s, Spec.u64 n, Spec.u64 a, .bool any, .bool tried] := by
  have hMatch : checkArgsMatch args
      [.bool, .int .i64 false, .int .i64 false, .int .i64 false, .bool, .bool] = true := valid
  let ⟨_, _, h1, c1, m1⟩ := checkArgsMatch_cons_iff.mp hMatch
  let ⟨_, _, h2, c2, m2⟩ := checkArgsMatch_cons_iff.mp m1
  let ⟨_, _, h3, c3, m3⟩ := checkArgsMatch_cons_iff.mp m2
  let ⟨_, _, h4, c4, m4⟩ := checkArgsMatch_cons_iff.mp m3
  let ⟨_, _, h5, c5, m5⟩ := checkArgsMatch_cons_iff.mp m4
  let ⟨_, _, h6, c6, m6⟩ := checkArgsMatch_cons_iff.mp m5
  let ⟨h, e1⟩ := checkVal_bool_iff.mp c1
  let ⟨s, e2, hs⟩ := checkVal_int_iff.mp c2
  let ⟨n, e3, hn⟩ := checkVal_int_iff.mp c3
  let ⟨a, e4, ha⟩ := checkVal_int_iff.mp c4
  let ⟨any, e5⟩ := checkVal_bool_iff.mp c5
  let ⟨tried, e6⟩ := checkVal_bool_iff.mp c6
  refine ⟨h, s, n, a, any, tried, hs, hn, ha, ?_⟩
  rw [h1, h2, h3, h4, h5, h6, checkArgsMatch_nil_iff.mp m6, e1, e2, e3, e4, e5, e6]
  rfl

theorem u64_valid {b : BitVec 128} (h : Spec.IsU64 b) :
    checkVal (Spec.u64 b) (.int .i64 false) = true := checkVal_int_iff.mpr ⟨b, rfl, h⟩

theorem decides : Spec.decidesMayHeal Captured.program := by
  intro h s n a any tried hs hn ha
  let ⟨result, hRun, hIff⟩ := executes h any tried hs hn ha
  refine ⟨result, behavior_of_returns rfl rfl ?_ (executes_returns hRun), hIff⟩
  change checkArgsMatch _
    [.bool, .int .i64 false, .int .i64 false, .int .i64 false, .bool, .bool] = true
  exact checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, checkVal_bool_iff.mpr ⟨h, rfl⟩,
    checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, u64_valid hs,
    checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, u64_valid hn,
    checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, u64_valid ha,
    checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, checkVal_bool_iff.mpr ⟨any, rfl⟩,
    checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, checkVal_bool_iff.mpr ⟨tried, rfl⟩, rfl⟩⟩⟩⟩⟩⟩

public theorem verify : Expected.claim := by
  refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, ?_, decides⟩
  intro id body found
  cases id with
  | zero =>
    injection found with same
    subst same
    refine bodyVerified_of_safe rfl rfl (fun args valid _ => ?_)
    let ⟨h, s, n, a, any, tried, hs, hn, ha, hArgs⟩ := valid_arguments valid
    let ⟨_, hRun, _⟩ := executes h any tried hs hn ha
    rw [hArgs]
    exact executes_safe hRun
  | succ _ => cases found

end Proof
