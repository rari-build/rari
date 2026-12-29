module
prelude
public import Trusted.MirSemantics

@[expose] public section

namespace Spec

open Trusted.MirAst Trusted.MirSemantics

/-- What a store remembers, as far as one tag is concerned. -/
structure Record where
  revalidations : Nat
  listedAt : Option Nat
  forgottenAt : Nat

/-- Everything that changes a record. `forgetTags` empties a full tag list. -/
inductive Event where
  | revalidateTag
  | revalidateOtherTag
  | revalidateEveryTag
  | forgetTags

def Record.after (record : Record) : Event → Record
  | .revalidateTag =>
    ⟨record.revalidations + 1, some (record.revalidations + 1), record.forgottenAt⟩
  | .revalidateOtherTag => ⟨record.revalidations + 1, record.listedAt, record.forgottenAt⟩
  | .revalidateEveryTag => ⟨record.revalidations + 1, none, record.revalidations + 1⟩
  | .forgetTags => ⟨record.revalidations, none, record.revalidations⟩

def Record.afterAll : Record → List Event → Record
  | record, [] => record
  | record, event :: events => (record.after event).afterAll events

def empty : Record := ⟨0, none, 0⟩

/-- Some event revalidated the tag. -/
def Revalidated : List Event → Prop
  | [] => False
  | .revalidateTag :: _ => True
  | .revalidateEveryTag :: _ => True
  | _ :: events => Revalidated events

/-- Some event emptied the tag list, so the store may reject more than it must. -/
def Forgot : List Event → Prop
  | [] => False
  | .forgetTags :: _ => True
  | _ :: events => Forgot events

def u64Max : Nat := 18446744073709551615

def u64 (n : Nat) : Val := .scalar ⟨.i64, false, BitVec.ofNat 128 n⟩

/-- An entry's work started after `earlier`, and it is read after `later`. For every
such history, `is_tag_unchanged` returns `false` if the tag was revalidated in between,
and `true` if it was not and no tags were forgotten. `unlisted` is whatever the caller
passes as `listed_at` for a tag that is not listed. -/
def rejectsRevalidated (program : Program) : Prop :=
  ∀ (earlier later : List Event) (unlisted : Nat),
    let start := empty.afterAll earlier
    let record := start.afterAll later
    record.revalidations ≤ u64Max → unlisted ≤ u64Max →
    ∃ result : Bool,
      Behavior (entryProgForBody program 0)
        { args := [.bool record.listedAt.isSome, u64 (record.listedAt.getD unlisted),
            u64 record.forgottenAt, u64 start.revalidations] }
        (.returned ⟨.bool result, ⟨[]⟩⟩) ∧
      (Revalidated later → result = false) ∧
      (¬ Revalidated later → ¬ Forgot later → result = true)

def specs : Specs := ⟨fun _ _ => True, rejectsRevalidated⟩

end Spec

end
