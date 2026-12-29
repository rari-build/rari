module
prelude
public import Trusted.MirSemantics
public import Anneal.MirWp.Scalars
import Anneal.MirWp.Reflection

public section

namespace Scalars

open Trusted.MirAst Trusted.MirSemantics
open Anneal.MirWp

/-! Unsigned integers as natural numbers. -/

@[expose] def bits (w : IntWidth) (n : Nat) : ScalarVal := ⟨w, false, BitVec.ofNat 128 n⟩

theorem toNat_bits {w : IntWidth} {n : Nat} (h : n < intWidthModulus w) :
    (BitVec.ofNat 128 n).toNat = n :=
  Nat.mod_eq_of_lt (Nat.lt_of_lt_of_le h (intWidthModulus_le_pow_128 _))

theorem lt_bits {w : IntWidth} {n : Nat} (h : n < intWidthModulus w) :
    (BitVec.ofNat 128 n).toNat < intWidthModulus w := by rw [toNat_bits h]; exact h

theorem truncate_bits {w : IntWidth} {n : Nat} (h : n < intWidthModulus w) :
    truncateBits w (BitVec.ofNat 128 n) = BitVec.ofNat 128 n :=
  truncateBits_of_toNat_lt (lt_bits h)

theorem valid_int {w : IntWidth} {n : Nat} (h : n < intWidthModulus w) :
    checkVal (.scalar (bits w n)) (.int w false) = true :=
  checkVal_int_iff.mpr ⟨_, rfl, truncate_bits h⟩

theorem of_valid_int {w : IntWidth} {v : Val} (h : checkVal v (.int w false) = true) :
    ∃ n, n < intWidthModulus w ∧ v = .scalar (bits w n) := by
  let ⟨b, e, hb⟩ := checkVal_int_iff.mp h
  have hNat := congrArg BitVec.toNat hb
  rw [toNat_truncateBits] at hNat
  have hlt : b.toNat < intWidthModulus w := by
    rw [← hNat]; exact Nat.mod_lt _ (intWidth_modulus_pos _)
  refine ⟨b.toNat, hlt, ?_⟩
  rw [e]
  unfold bits
  rw [show BitVec.ofNat 128 b.toNat = b from bitVec_eq_of_toNat_eq (toNat_bits hlt)]

end Scalars

end
