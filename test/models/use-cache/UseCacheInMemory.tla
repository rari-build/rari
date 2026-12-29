-------------------------- MODULE UseCacheInMemory ------------------------
(***************************************************************************)
(* The "use cache" protocol for the in-memory store.                       *)
(*                                                                         *)
(*   shared store   crates/rari/src/runtime/shared_use_cache.rs            *)
(*   storage        packages/use-cache/src/runtime/storage/shared-memory.ts*)
(*   calls          packages/use-cache/src/runtime/cache-wrapper.ts        *)
(*   revalidation   packages/use-cache/src/runtime/invalidation/           *)
(*                  cache-tag-registry.ts                                  *)
(*                                                                         *)
(* Every shared store op takes the store lock once, so each op is one      *)
(* atomic step here and isolates interleave between ops.                   *)
(*                                                                         *)
(* A database write happens before the revalidation that announces it, so  *)
(* the data a call reads reflects every revalidation started by then.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  None,
  Keys,
  Tags,
  CallsInA,         \* cached function calls running in isolate A
  CallsInB,
  MaxRevalidations,
  RepeatCalls,      \* calls start over once delivered, instead of running once
  LocalValues       \* values stay in the isolate that computed them

Isolates == {"A", "B"}
Calls == CallsInA \cup CallsInB
IsolateOf(c) == IF c \in CallsInA THEN "A" ELSE "B"
Places == IF LocalValues THEN Isolates ELSE {"shared"}
PlaceOf(c) == IF LocalValues THEN IsolateOf(c) ELSE "shared"
Revalidations == 1..MaxRevalidations

VARIABLES
  entries,        \* [Places -> [Keys -> entry or None]]
  keyTags,        \* tags registered for each key
  generations,    \* per-key generation, never reused
  revalidations,  \* number of recorded tag revalidations
  revalidatedAt,  \* tag -> count when it was last revalidated, 0 if untracked
  forgottenAt,    \* lower bound for tags whose record was dropped
  pending,        \* [Isolates -> [Keys -> in-flight call or None]]
  call,           \* state of each cached function call
  started,        \* number of revalidateTag calls begun
  reval,          \* state of each revalidateTag call
  staleRead       \* ghost: some call returned a stale value

store == <<entries, keyTags, generations>>
record == <<revalidations, revalidatedAt, forgottenAt>>
vars == <<store, record, pending, call, started, reval, staleRead>>

Idle == [pc |-> "idle"]
Finished == {r \in Revalidations : reval[r].pc = "finished"}

Init ==
  /\ entries = [p \in Places |-> [k \in Keys |-> None]]
  /\ keyTags = [k \in Keys |-> {}]
  /\ generations = [k \in Keys |-> 0]
  /\ revalidations = 0
  /\ revalidatedAt = [t \in Tags |-> 0]
  /\ forgottenAt = 0
  /\ pending = [i \in Isolates |-> [k \in Keys |-> None]]
  /\ call = [c \in Calls |-> Idle]
  /\ started = 0
  /\ reval = [r \in Revalidations |-> [pc |-> "unstarted"]]
  /\ staleRead = FALSE

RevalidatedAt(t) == IF revalidatedAt[t] = 0 THEN forgottenAt ELSE revalidatedAt[t]
TagsUnchanged(tags, since) == \A t \in tags : RevalidatedAt(t) <= since

(***************************************************************************)
(* Cached function calls. `mustSee` and `saw` are ghost state: the         *)
(* revalidations that finished before the call started, and the number     *)
(* that had started when the value's data was read. A call that computes   *)
(* its own value reads after it starts, so its own `mustSee` always holds  *)
(* and is dropped on a miss.                                               *)
(***************************************************************************)
CanJoin(c, k) ==
  LET owner == pending[IsolateOf(c)][k] IN
  /\ owner # None
  /\ call[owner].since = revalidations

Join(c, k) ==
  /\ call[c].pc = "idle"
  /\ CanJoin(c, k)
  /\ call' = [call EXCEPT ![c] =
       [pc |-> "joined", owner |-> pending[IsolateOf(c)][k], mustSee |-> Finished]]
  /\ UNCHANGED <<store, record, pending, started, reval, staleRead>>

Start(c, k) ==
  /\ call[c].pc = "idle"
  /\ ~CanJoin(c, k)
  /\ call' = [call EXCEPT ![c] =
       [pc |-> "generation", key |-> k, since |-> revalidations, mustSee |-> Finished]]
  /\ pending' = [pending EXCEPT ![IsolateOf(c)][k] = c]
  /\ UNCHANGED <<store, record, started, reval, staleRead>>

\* A call resolves before its result is delivered, so others can still join it.
Resolved(c, value) ==
  [pc |-> "resolved", key |-> call[c].key, since |-> call[c].since,
   mustSee |-> call[c].mustSee, value |-> value]

Missed(c) ==
  [pc |-> "compute", key |-> call[c].key, since |-> call[c].since,
   mustSee |-> {}, generation |-> call[c].generation]

\* Advances one call without touching anything shared.
Advance(c, next) ==
  /\ call' = [call EXCEPT ![c] = next]
  /\ UNCHANGED <<store, record, pending, started, reval, staleRead>>

ReadGeneration(c) ==
  /\ call[c].pc = "generation"
  /\ Advance(c,
       [pc |-> "get", key |-> call[c].key, since |-> call[c].since,
        mustSee |-> call[c].mustSee, generation |-> generations[call[c].key]])

Get(c) ==
  LET entry == entries[PlaceOf(c)][call[c].key] IN
  /\ call[c].pc = "get"
  /\ Advance(c,
       IF entry # None /\ entry.generation = call[c].generation
       THEN [pc |-> "check", key |-> call[c].key, since |-> call[c].since,
             mustSee |-> call[c].mustSee, generation |-> call[c].generation, entry |-> entry]
       ELSE Missed(c))

CheckHit(c) ==
  LET entry == call[c].entry IN
  /\ call[c].pc = "check"
  /\ Advance(c,
       IF TagsUnchanged(entry.tags, entry.since)
       THEN Resolved(c, [tags |-> entry.tags, saw |-> entry.saw])
       ELSE Missed(c))

\* The tags are only known once the function has run.
ReadData(c) ==
  /\ call[c].pc = "compute"
  /\ \E tags \in SUBSET Tags \ {{}} :
       Advance(c,
         [pc |-> "writeGeneration", key |-> call[c].key, since |-> call[c].since,
          mustSee |-> {}, generation |-> call[c].generation,
          value |-> [tags |-> tags, saw |-> started]])

WriteGeneration(c) ==
  /\ call[c].pc = "writeGeneration"
  /\ Advance(c,
       IF generations[call[c].key] = call[c].generation
       THEN [call[c] EXCEPT !.pc = "writeCheck"]
       ELSE Resolved(c, call[c].value))

WriteCheck(c) ==
  /\ call[c].pc = "writeCheck"
  /\ Advance(c,
       IF TagsUnchanged(call[c].value.tags, call[c].since)
       THEN [call[c] EXCEPT !.pc = "set"]
       ELSE Resolved(c, call[c].value))

Set(c) ==
  /\ call[c].pc = "set"
  /\ entries' = [entries EXCEPT ![PlaceOf(c)][call[c].key] =
       [generation |-> call[c].generation, since |-> call[c].since,
        tags |-> call[c].value.tags, saw |-> call[c].value.saw]]
  /\ call' = [call EXCEPT ![c].pc = "register"]
  /\ UNCHANGED <<keyTags, generations, record, pending, started, reval, staleRead>>

Register(c) ==
  /\ call[c].pc = "register"
  /\ keyTags' = [keyTags EXCEPT ![call[c].key] = call[c].value.tags]
  /\ call' = [call EXCEPT ![c] = Resolved(c, call[c].value)]
  /\ UNCHANGED <<entries, generations, record, pending, started, reval, staleRead>>

IsStale(value, mustSee) ==
  \E r \in mustSee : reval[r].tag \in value.tags /\ r > value.saw

\* The owner and everyone who joined it receive the value together.
Deliver(c) ==
  LET receivers == {c} \cup {d \in Calls : call[d].pc = "joined" /\ call[d].owner = c} IN
  /\ call[c].pc = "resolved"
  /\ call' = [d \in Calls |->
       IF d \notin receivers THEN call[d] ELSE IF RepeatCalls THEN Idle ELSE [pc |-> "done"]]
  /\ staleRead' = (staleRead \/ \E d \in receivers : IsStale(call[c].value, call[d].mustSee))
  /\ pending' = [pending EXCEPT ![IsolateOf(c)][call[c].key] = IF @ = c THEN None ELSE @]
  /\ UNCHANGED <<store, record, started, reval>>

\* JavaScript runs a call's storage work without interruption from its isolate.
InStorage(c) ==
  call[c].pc \in {"generation", "get", "check", "writeCheck", "set", "register"}
HasIsolate(c) ==
  \A d \in Calls \ {c} : IsolateOf(d) = IsolateOf(c) => ~InStorage(d)

(***************************************************************************)
(* revalidateTag: record the tag, list its keys, delete them one by one.   *)
(***************************************************************************)
BeginRevalidation(t) ==
  /\ started < MaxRevalidations
  /\ started' = started + 1
  /\ reval' = [reval EXCEPT ![started + 1] = [pc |-> "record", tag |-> t]]
  /\ UNCHANGED <<store, record, pending, call, staleRead>>

\* The record is bounded. Any revalidation may be the one that finds it full.
RecordRevalidation(r) ==
  /\ reval[r].pc = "record"
  /\ revalidations' = revalidations + 1
  /\ \/ /\ revalidatedAt' = [revalidatedAt EXCEPT ![reval[r].tag] = revalidations + 1]
        /\ UNCHANGED forgottenAt
     \/ /\ revalidatedAt' = [t \in Tags |-> IF t = reval[r].tag THEN revalidations + 1 ELSE 0]
        /\ forgottenAt' = revalidations
  /\ reval' = [reval EXCEPT ![r].pc = "list"]
  /\ UNCHANGED <<store, pending, call, started, staleRead>>

ListKeys(r) ==
  LET keys == {k \in Keys : reval[r].tag \in keyTags[k]} IN
  /\ reval[r].pc = "list"
  /\ reval' = [reval EXCEPT ![r] =
       IF keys = {} THEN [pc |-> "finished", tag |-> @.tag]
       ELSE [pc |-> "delete", tag |-> @.tag, keys |-> keys]]
  /\ UNCHANGED <<store, record, pending, call, started, staleRead>>

\* Clearing the bounded generation table starts a new epoch, which gives every
\* key a generation it never had before, as bumping all of them does here.
DeleteKey(r) ==
  /\ reval[r].pc = "delete"
  /\ \E k \in reval[r].keys :
       /\ entries' = IF LocalValues THEN entries ELSE [entries EXCEPT !["shared"][k] = None]
       /\ keyTags' = [keyTags EXCEPT ![k] = {}]
       /\ \E bumped \in {{k}, Keys} :
            generations' = [j \in Keys |-> generations[j] + IF j \in bumped THEN 1 ELSE 0]
       /\ reval' = [reval EXCEPT ![r] =
            IF @.keys = {k} THEN [pc |-> "finished", tag |-> @.tag]
            ELSE [@ EXCEPT !.keys = @ \ {k}]]
  /\ UNCHANGED <<record, pending, call, started, staleRead>>

(***************************************************************************)
(* TTL expiry and LRU eviction both drop an entry and keep its tags. The   *)
(* cleanup of a rejected entry on read is the same step.                   *)
(***************************************************************************)
ExpireOrEvict(p, k) ==
  /\ entries[p][k] # None
  /\ entries' = [entries EXCEPT ![p][k] = None]
  /\ UNCHANGED <<keyTags, generations, record, pending, call, started, reval, staleRead>>

Next ==
  \/ \E c \in Calls :
       /\ HasIsolate(c)
       /\ \/ \E k \in Keys : Join(c, k) \/ Start(c, k)
          \/ ReadGeneration(c) \/ Get(c) \/ CheckHit(c)
          \/ ReadData(c) \/ WriteGeneration(c) \/ WriteCheck(c) \/ Set(c) \/ Register(c)
          \/ Deliver(c)
  \/ \E t \in Tags : BeginRevalidation(t)
  \/ \E r \in Revalidations : RecordRevalidation(r) \/ ListKeys(r) \/ DeleteKey(r)
  \/ \E p \in Places, k \in Keys : ExpireOrEvict(p, k)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* Once a revalidation finishes, no call that starts later returns a value *)
(* with that tag computed from data read before the revalidation.          *)
(***************************************************************************)
NoStaleRead == ~staleRead

\* A call that computes its own value cannot return a stale one. Once only such
\* calls are left, and none can be joined, the rest of the behavior is safe.
CanReadStale ==
  \/ staleRead
  \/ \E c \in Calls :
       \/ call[c].pc \in {"idle", "joined", "generation", "get", "check"}
       \/ call[c].pc = "resolved" /\ call[c].mustSee # {}

(***************************************************************************)
(* States that differ only in what no step can observe any more are the    *)
(* same state: an entry that no call can still read, and registered tags   *)
(* that no revalidation can still list.                                    *)
(***************************************************************************)
CanRead(p, k) ==
  \E c \in Calls :
    /\ PlaceOf(c) = p
    /\ \/ call[c].pc = "idle"
       \/ call[c].pc \in {"generation", "get"} /\ call[c].key = k
MayListKeys ==
  started < MaxRevalidations \/ \E r \in Revalidations : reval[r].pc \in {"record", "list"}
View ==
  <<[p \in Places |-> [k \in Keys |-> IF CanRead(p, k) THEN entries[p][k] ELSE None]],
    IF MayListKeys THEN keyTags ELSE <<>>,
    generations, record, pending, call, started, reval, staleRead>>

Symmetry ==
  Permutations(Keys) \cup Permutations(Tags) \cup Permutations(CallsInA)
    \cup Permutations(CallsInB)
=============================================================================
