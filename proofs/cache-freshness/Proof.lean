module
prelude
public import Expected
import Scalars
import Anneal.MirSymExec
import Init.Data.List.Lemmas
import Init.Omega
import Init.RCases

namespace Proof

open Trusted.MirAst Trusted.MirSemantics
open Anneal.MirWp Anneal.MirSymExec Anneal.MirTotal
open Scalars

/-! Every path through the captured body, found by symbolic execution. -/

noncomputable def isListed : SymBool := .var 0
noncomputable def listedAt : SymScalar := .var 1 .i64 false
noncomputable def forgottenAt : SymScalar := .var 2 .i64 false
noncomputable def since : SymScalar := .var 3 .i64 false

noncomputable def arguments : List SymVal :=
  [.bool isListed, .scalar listedAt, .scalar forgottenAt, .scalar since]

noncomputable def paths : List (SymBool × SymVal) :=
  [ (isListed, .bool (.cmp .le listedAt since)),
    (.not isListed, .bool (.cmp .le forgottenAt since)) ]

set_option smartUnfolding false in
theorem body_paths :
    symRunPaths Captured.body_0 100 (.lit true) (symEntry Captured.body_0 arguments) =
      some paths := rfl

/-! What the body returns for concrete arguments. -/

theorem modulus_i64 : intWidthModulus .i64 = 18446744073709551616 := rfl

theorem eval_var {env : SymEnv} {i n : Nat} (h : env i = Spec.u64 n)
    (hn : n < intWidthModulus .i64) : (SymScalar.var i .i64 false).eval env = bits .i64 n := by
  dsimp only [SymScalar.eval]
  rw [h]
  dsimp only [Spec.u64, bits]
  rw [truncateBitsComp_eq, truncate_bits hn]

theorem eval_le {env : SymEnv} {l r : SymScalar} {x y : Nat}
    (hl : l.eval env = bits .i64 x) (hr : r.eval env = bits .i64 y)
    (hx : x < intWidthModulus .i64) (hy : y < intWidthModulus .i64) :
    (SymBool.cmp .le l r).eval env = decide (x ≤ y) := by
  dsimp only [SymBool.eval]
  rw [hl, hr]
  dsimp only [bits]
  rw [evalBinOpComp_eq, (evalBinOp_cmp_eq _ _ _ _).2.2.2.1,
    decodeScalar_unsigned_of_lt (lt_bits hx), decodeScalar_unsigned_of_lt (lt_bits hy),
    toNat_bits hx, toNat_bits hy]
  dsimp only
  exact decide_eq_decide.mpr Int.ofNat_le

noncomputable def environment (listed : Bool) (at_ forgotten since : Nat) : SymEnv
  | 0 => .bool listed
  | 1 => Spec.u64 at_
  | 2 => Spec.u64 forgotten
  | _ => Spec.u64 since

theorem executes (listed : Bool) {at_ forgotten since : Nat}
    (ha : at_ < intWidthModulus .i64) (hf : forgotten < intWidthModulus .i64)
    (hs : since < intWidthModulus .i64) :
    Executes Captured.body_0
      (mkState 0 0 (initLocalsLoop Captured.body_0
        [.bool listed, Spec.u64 at_, Spec.u64 forgotten, Spec.u64 since] 0
        Captured.body_0.locals))
      (.bool (decide ((if listed then at_ else forgotten) ≤ since))) := by
  let env := environment listed at_ forgotten since
  have va : listedAt.eval env = _ := eval_var rfl ha
  have vf : forgottenAt.eval env = _ := eval_var rfl hf
  have vs : Proof.since.eval env = _ := eval_var rfl hs
  let ⟨path, hMem, hTaken, hRun⟩ := symRunPaths_sound rfl body_paths env rfl
  have hArgs : arguments.map (SymVal.eval env) =
      [.bool listed, Spec.u64 at_, Spec.u64 forgotten, Spec.u64 since] := by
    dsimp only [arguments, List.map, SymVal.eval]
    rw [va, vf, vs]
    rfl
  rw [symEntry_toState, hArgs] at hRun
  simp only [paths, List.mem_cons, List.not_mem_nil, or_false] at hMem
  rcases hMem with hp | hp <;> subst hp <;> dsimp only [SymVal.eval] at hRun
  · have hl : listed = true := hTaken
    rw [eval_le va vs ha hs] at hRun
    subst hl
    exact hRun
  · have hl : listed = false := by
      cases listed
      · rfl
      · cases hTaken
    rw [eval_le vf vs hf hs] at hRun
    subst hl
    exact hRun

/-! Histories. -/

open Spec

/-- Nothing in a record is newer than the number of revalidations. -/
def Bounded (r : Record) : Prop :=
  r.forgottenAt ≤ r.revalidations ∧ ∀ n, r.listedAt = some n → n ≤ r.revalidations

theorem bounded_after {r : Record} (h : Bounded r) (e : Event) : Bounded (r.after e) := by
  let ⟨hf, hl⟩ := h
  cases e <;> refine ⟨?_, fun n hn => ?_⟩ <;> dsimp only [Record.after] at * <;>
    first
    | omega
    | (have := hl n hn; omega)
    | (injection hn with hn; omega)
    | cases hn

theorem bounded_afterAll : ∀ (events : List Event) {r : Record}, Bounded r →
    Bounded (r.afterAll events)
  | [], _, h => h
  | e :: es, _, h => bounded_afterAll es (bounded_after h e)

/-- The number of the revalidation that a store holds against the tag. -/
def heldAt (r : Record) (unlisted : Nat) : Nat :=
  if r.listedAt.isSome then r.listedAt.getD unlisted else r.forgottenAt

theorem count_grows : ∀ (events : List Event) (r : Record),
    r.revalidations ≤ (r.afterAll events).revalidations
  | [], _ => Nat.le_refl _
  | e :: es, r => Nat.le_trans (by cases e <;> dsimp only [Record.after] <;> omega)
      (count_grows es (r.after e))

theorem held_after {r : Record} (h : Bounded r) (u : Nat) (e : Event) :
    heldAt r u ≤ heldAt (r.after e) u := by
  let ⟨hf, hl⟩ := h
  have hHeld : heldAt r u ≤ r.revalidations := by
    unfold heldAt
    cases hr : r.listedAt with
    | none => exact hf
    | some n => exact hl n hr
  cases e with
  | revalidateOtherTag => exact Nat.le_refl _
  | revalidateTag => exact Nat.le_succ_of_le hHeld
  | revalidateEveryTag => exact Nat.le_succ_of_le hHeld
  | forgetTags => exact hHeld

theorem held_grows : ∀ (events : List Event) {r : Record}, Bounded r → ∀ u : Nat,
    heldAt r u ≤ heldAt (r.afterAll events) u
  | [], _, _, _ => Nat.le_refl _
  | e :: es, _, h, u => Nat.le_trans (held_after h u e) (held_grows es (bounded_after h e) u)

theorem revalidated_is_held : ∀ (events : List Event) {r : Record}, Bounded r → ∀ u : Nat,
    Revalidated events → r.revalidations < heldAt (r.afterAll events) u
  | [], _, _, _, h => h.elim
  | .revalidateTag :: es, _, h, u, _ => held_grows es (bounded_after h .revalidateTag) u
  | .revalidateEveryTag :: es, _, h, u, _ => held_grows es (bounded_after h .revalidateEveryTag) u
  | .revalidateOtherTag :: es, r, h, u, hr =>
    Nat.lt_of_le_of_lt (Nat.le_succ r.revalidations)
      (revalidated_is_held es (bounded_after h .revalidateOtherTag) u hr)
  | .forgetTags :: es, _, h, u, hr => revalidated_is_held es (bounded_after h .forgetTags) u hr

theorem untouched : ∀ (events : List Event) (r : Record) (u : Nat),
    ¬ Revalidated events → ¬ Forgot events → heldAt (r.afterAll events) u = heldAt r u
  | [], _, _, _, _ => rfl
  | .revalidateTag :: _, _, _, h, _ => (h trivial).elim
  | .revalidateEveryTag :: _, _, _, h, _ => (h trivial).elim
  | .forgetTags :: _, _, _, _, h => (h trivial).elim
  | .revalidateOtherTag :: es, r, u, hr, hf => untouched es (r.after .revalidateOtherTag) u hr hf

theorem held_bounded {r : Record} (h : Bounded r) (u : Nat) : heldAt r u ≤ r.revalidations := by
  unfold heldAt
  cases hr : r.listedAt with
  | none => exact h.1
  | some n => exact h.2 n hr

/-! From histories to the captured body. -/

theorem valid_arguments {args : List Val} (valid : ValidEntryArgs Captured.body_0 args) :
    ∃ (listed : Bool) (at_ forgotten since : Nat),
      at_ < intWidthModulus .i64 ∧ forgotten < intWidthModulus .i64 ∧
      since < intWidthModulus .i64 ∧
      args = [.bool listed, Spec.u64 at_, Spec.u64 forgotten, Spec.u64 since] := by
  have hMatch : checkArgsMatch args
      [.bool, .int .i64 false, .int .i64 false, .int .i64 false] = true := valid
  let ⟨_, _, h1, c1, m1⟩ := checkArgsMatch_cons_iff.mp hMatch
  let ⟨_, _, h2, c2, m2⟩ := checkArgsMatch_cons_iff.mp m1
  let ⟨_, _, h3, c3, m3⟩ := checkArgsMatch_cons_iff.mp m2
  let ⟨_, _, h4, c4, m4⟩ := checkArgsMatch_cons_iff.mp m3
  let ⟨listed, e1⟩ := checkVal_bool_iff.mp c1
  let ⟨at_, ha, e2⟩ := of_valid_int c2
  let ⟨forgotten, hf, e3⟩ := of_valid_int c3
  let ⟨since, hs, e4⟩ := of_valid_int c4
  refine ⟨listed, at_, forgotten, since, ha, hf, hs, ?_⟩
  rw [h1, h2, h3, h4, checkArgsMatch_nil_iff.mp m4, e1, e2, e3, e4]
  rfl

theorem rejects : Spec.rejectsRevalidated Captured.program := by
  intro earlier later unlisted start record hCount hUnlisted
  have hStart : Bounded start := bounded_afterAll earlier ⟨Nat.le_refl _, fun _ h => by cases h⟩
  have hRecord : Bounded record := bounded_afterAll later hStart
  have hGrows : start.revalidations ≤ record.revalidations := count_grows later start
  unfold u64Max at hCount hUnlisted
  have ha : record.listedAt.getD unlisted < intWidthModulus .i64 := by
    rw [modulus_i64]
    cases hr : record.listedAt with
    | none => change unlisted < _; omega
    | some n => have := hRecord.2 n hr; change n < _; omega
  have hf : record.forgottenAt < intWidthModulus .i64 := by
    rw [modulus_i64]; have := hRecord.1; omega
  have hs : start.revalidations < intWidthModulus .i64 := by rw [modulus_i64]; omega
  have hRun := executes record.listedAt.isSome ha hf hs
  refine ⟨_, behavior_of_returns rfl rfl ?_ (executes_returns hRun), fun h => ?_, fun h h' => ?_⟩
  · change checkArgsMatch _ [.bool, .int .i64 false, .int .i64 false, .int .i64 false] = true
    exact checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, checkVal_bool_iff.mpr ⟨_, rfl⟩,
      checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, valid_int ha,
      checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, valid_int hf,
      checkArgsMatch_cons_iff.mpr ⟨_, _, rfl, valid_int hs, rfl⟩⟩⟩⟩
  · exact decide_eq_false (Nat.not_le_of_gt (revalidated_is_held later hStart unlisted h))
  · refine decide_eq_true ?_
    change heldAt record unlisted ≤ start.revalidations
    rw [show heldAt record unlisted = heldAt start unlisted from untouched later start _ h h']
    exact held_bounded hStart unlisted

public theorem verify : Expected.claim := by
  refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, ?_, rejects⟩
  intro id body found
  cases id with
  | zero =>
    injection found with same
    subst same
    refine bodyVerified_of_safe rfl rfl (fun args valid _ => ?_)
    let ⟨listed, _, _, _, ha, hf, hs, hArgs⟩ := valid_arguments valid
    rw [hArgs]
    exact executes_safe (executes listed ha hf hs)
  | succ _ => cases found

end Proof
