--------------------------- MODULE UseCacheRemote ---------------------------
(***************************************************************************)
(* The "use cache: remote" protocol for processes sharing one Redis.       *)
(*                                                                         *)
(*   record, entries  crates/rari/src/runtime/ext/rari/cache/redis_cache.rs*)
(*   calls            packages/use-cache/src/runtime/cache-wrapper.ts      *)
(*                                                                         *)
(* Every Redis access is one script, so it is one atomic step here. The    *)
(* redb store follows the same protocol inside a single process.           *)
(*                                                                         *)
(* A remote call may call a function cached in its process's memory. That  *)
(* cache checks a copy of the record, which each remote read brings up to  *)
(* date before the call goes on.                                           *)
(*                                                                         *)
(* revalidateTag may finish while its process cannot reach Redis. The tag  *)
(* then waits in the process, which delivers it before it reads anything   *)
(* from Redis again.                                                       *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  None,
  Keys,
  Tags,
  CallsInA,          \* remote cached calls running in process A
  CallsInB,
  MaxRevalidations,
  MaxLosses,         \* times Redis evicts the record
  MaxOutages,        \* revalidations that finish before Redis has them
  NestedCalls        \* remote calls may call a function cached in memory

Processes == {"A", "B"}
Calls == CallsInA \cup CallsInB
ProcessOf(c) == IF c \in CallsInA THEN "A" ELSE "B"
Revalidations == 1..MaxRevalidations
NonEmptyTags == SUBSET Tags \ {{}}

VARIABLES
  record,     \* epoch, count, tag -> count when last revalidated, floor
  entries,    \* [Keys -> entry or None]
  copy,       \* [Processes -> the record as last copied]
  inMemory,   \* [Processes -> the value cached in memory or None]
  pending,    \* [Processes -> [Keys -> in-flight call or None]]
  call,
  started,    \* number of revalidateTag calls begun
  reval,
  staleRead   \* ghost: some call returned a stale value

vars == <<record, entries, copy, inMemory, pending, call, started, reval, staleRead>>

Version(r) == [epoch |-> r.epoch, count |-> r.count]
RevalidatedAt(r, t) == IF r.at[t] = 0 THEN r.floor ELSE r.at[t]
Unchanged(r, tags, since) ==
  /\ since.epoch = r.epoch
  /\ \A t \in tags : RevalidatedAt(r, t) <= since.count
IsCurrent(r, entry) == entry # None /\ Unchanged(r, entry.value.tags, entry.since)

EmptyRecord(epoch) == [epoch |-> epoch, count |-> 0, at |-> [t \in Tags |-> 0], floor |-> 0]
Waiting(p) == {r \in Revalidations : reval[r].pc = "waiting" /\ reval[r].process = p}
CanReachRecord(p) == Waiting(p) = {}
\* What a call in this process must see: other processes cannot know what waits.
FinishedFor(p) == {r \in Revalidations : reval[r].pc = "delivered"} \cup Waiting(p)

Init ==
  /\ record = EmptyRecord(0)
  /\ entries = [k \in Keys |-> None]
  /\ copy = [p \in Processes |-> EmptyRecord(0)]
  /\ inMemory = [p \in Processes |-> None]
  /\ pending = [p \in Processes |-> [k \in Keys |-> None]]
  /\ call = [c \in Calls |-> [pc |-> "idle"]]
  /\ started = 0
  /\ reval = [r \in Revalidations |-> [pc |-> "unstarted"]]
  /\ staleRead = FALSE

(***************************************************************************)
(* `mustSee` and `saw` are ghost state: the revalidations that finished    *)
(* before the call started, and the number that had started when the       *)
(* value's data was read. Whether a call is stale is settled once its      *)
(* value is known, so it is judged there and `mustSee` is dropped. A call  *)
(* that reads the data itself reads after it starts, so it is never stale. *)
(***************************************************************************)
IsStale(value, mustSee) == \E r \in mustSee : reval[r].tag \in value.tags /\ r > value.saw

Advance(c, next) ==
  /\ call' = [call EXCEPT ![c] = next]
  /\ UNCHANGED <<record, entries, copy, inMemory, pending, started, reval, staleRead>>

AdvanceWith(c, next, value, mustSee) ==
  /\ call' = [call EXCEPT ![c] = next]
  /\ staleRead' = (staleRead \/ IsStale(value, mustSee))
  /\ UNCHANGED <<record, entries, copy, inMemory, pending, started, reval>>

Reading(c, k, mustSee) == [pc |-> "read", key |-> k, mustSee |-> mustSee]
Fill(c, k, mustSee) ==
  /\ call' = [call EXCEPT ![c] = Reading(c, k, mustSee)]
  /\ pending' = [pending EXCEPT ![ProcessOf(c)][k] = c]
  /\ UNCHANGED <<record, entries, copy, inMemory, started, reval, staleRead>>
AskVersion(c, k, mustSee, owner) ==
  Advance(c, [pc |-> "version", key |-> k, mustSee |-> mustSee, owner |-> owner])

Start(c, k) ==
  LET owner == pending[ProcessOf(c)][k] IN
  /\ call[c].pc = "idle"
  /\ IF owner = None
     THEN Fill(c, k, FinishedFor(ProcessOf(c)))
     ELSE AskVersion(c, k, FinishedFor(ProcessOf(c)), owner)

ReadVersion(c) ==
  /\ call[c].pc = "version"
  /\ CanReachRecord(ProcessOf(c))
  /\ Advance(c, [call[c] EXCEPT !.pc = "decide"] @@ [version |-> Version(record)])

\* The owner's version is known once its own read has returned.
Decide(c) ==
  LET owner == call[c].owner
      latest == pending[ProcessOf(c)][call[c].key] IN
  /\ call[c].pc = "decide"
  /\ call[owner].pc \notin {"idle", "version", "decide", "read"}
  /\ IF call[owner].since = call[c].version
     THEN Advance(c, [pc |-> "joined", owner |-> owner, mustSee |-> call[c].mustSee,
                      since |-> call[c].version])
     ELSE IF latest \in {None, owner}
     THEN Fill(c, call[c].key, call[c].mustSee)
     ELSE AskVersion(c, call[c].key, call[c].mustSee, latest)

Resolved(key, since, value) ==
  [pc |-> "resolved", key |-> key, since |-> since, value |-> value]

Read(c) ==
  LET entry == entries[call[c].key]
      since == Version(record) IN
  /\ call[c].pc = "read"
  /\ CanReachRecord(ProcessOf(c))
  /\ IF IsCurrent(record, entry)
     THEN AdvanceWith(c, Resolved(call[c].key, since, entry.value), entry.value, call[c].mustSee)
     ELSE Advance(c, [pc |-> IF NestedCalls THEN "sync" ELSE "compute", key |-> call[c].key,
                      since |-> since,
                      mustSee |-> IF NestedCalls THEN call[c].mustSee ELSE {}])

Sync(c) ==
  /\ call[c].pc = "sync"
  /\ copy' = [copy EXCEPT ![ProcessOf(c)] = record]
  /\ call' = [call EXCEPT ![c].pc = "compute"]
  /\ UNCHANGED <<record, entries, inMemory, pending, started, reval, staleRead>>

Computed(c, value) ==
  [pc |-> "write", key |-> call[c].key, since |-> call[c].since, value |-> value]

ReadData(c) ==
  /\ call[c].pc = "compute"
  /\ \E tags \in NonEmptyTags : Advance(c, Computed(c, [tags |-> tags, saw |-> started]))

CallInMemory(c) ==
  LET p == ProcessOf(c) IN
  /\ NestedCalls
  /\ call[c].pc = "compute"
  /\ IF IsCurrent(copy[p], inMemory[p])
     THEN AdvanceWith(c, Computed(c, inMemory[p].value), inMemory[p].value, call[c].mustSee)
     ELSE Advance(c, [pc |-> "innerRead", key |-> call[c].key, since |-> call[c].since,
                      innerSince |-> Version(copy[p])])

InnerRead(c) ==
  /\ call[c].pc = "innerRead"
  /\ \E tags \in NonEmptyTags :
       Advance(c, [call[c] EXCEPT !.pc = "innerWrite"] @@
                  [value |-> [tags |-> tags, saw |-> started]])

InnerWrite(c) ==
  LET p == ProcessOf(c)
      entry == [since |-> call[c].innerSince, value |-> call[c].value] IN
  /\ call[c].pc = "innerWrite"
  /\ inMemory' = IF IsCurrent(copy[p], entry) THEN [inMemory EXCEPT ![p] = entry] ELSE inMemory
  /\ call' = [call EXCEPT ![c] = Computed(c, call[c].value)]
  /\ UNCHANGED <<record, entries, copy, pending, started, reval, staleRead>>

Write(c) ==
  LET entry == [since |-> call[c].since, value |-> call[c].value] IN
  /\ call[c].pc = "write"
  /\ entries' =
       IF IsCurrent(record, entry) THEN [entries EXCEPT ![call[c].key] = entry] ELSE entries
  /\ call' = [call EXCEPT ![c] = Resolved(@.key, @.since, @.value)]
  /\ UNCHANGED <<record, copy, inMemory, pending, started, reval, staleRead>>

Deliver(c) ==
  /\ call[c].pc = "resolved"
  /\ call' = [call EXCEPT ![c] = [pc |-> "done", since |-> @.since, value |-> @.value]]
  /\ pending' = [pending EXCEPT ![ProcessOf(c)][call[c].key] = IF @ = c THEN None ELSE @]
  /\ UNCHANGED <<record, entries, copy, inMemory, started, reval, staleRead>>

DeliverJoined(c) ==
  LET owner == call[c].owner IN
  /\ call[c].pc = "joined"
  /\ call[owner].pc = "done"
  /\ AdvanceWith(c, call[owner], call[owner].value, call[c].mustSee)

(***************************************************************************)
(* revalidateTag, and everything Redis may do on its own.                  *)
(***************************************************************************)
BeginRevalidation(p, t) ==
  /\ started < MaxRevalidations
  /\ started' = started + 1
  /\ reval' = [reval EXCEPT ![started + 1] = [pc |-> "record", tag |-> t, process |-> p,
                                            waited |-> FALSE]]
  /\ UNCHANGED <<record, entries, copy, inMemory, pending, call, staleRead>>

Outages == Cardinality({r \in Revalidations : reval[r].pc # "unstarted" /\ reval[r].waited})
FinishWithoutRedis(r) ==
  /\ reval[r].pc = "record"
  /\ Outages < MaxOutages
  /\ reval' = [reval EXCEPT ![r].pc = "waiting", ![r].waited = TRUE]
  /\ UNCHANGED <<record, entries, copy, inMemory, pending, call, started, staleRead>>

\* The record is bounded. Any revalidation may be the one that finds it full.
RecordRevalidation(r) ==
  LET t == reval[r].tag
      next == record.count + 1 IN
  /\ reval[r].pc \in {"record", "waiting"}
  /\ \/ record' = [record EXCEPT !.count = next, !.at[t] = next]
     \/ record' = [record EXCEPT !.count = next, !.floor = record.count,
                                 !.at = [u \in Tags |-> IF u = t THEN next ELSE 0]]
  /\ reval' = [reval EXCEPT ![r].pc = "delivered"]
  /\ UNCHANGED <<entries, copy, inMemory, pending, call, started, staleRead>>

LoseRecord ==
  /\ record.epoch < MaxLosses
  /\ record' = EmptyRecord(record.epoch + 1)
  /\ UNCHANGED <<entries, copy, inMemory, pending, call, started, reval, staleRead>>

ExpireOrEvict(k) ==
  /\ entries[k] # None
  /\ entries' = [entries EXCEPT ![k] = None]
  /\ UNCHANGED <<record, copy, inMemory, pending, call, started, reval, staleRead>>

Poll(p) ==
  /\ NestedCalls
  /\ copy[p] # record
  /\ copy' = [copy EXCEPT ![p] = record]
  /\ UNCHANGED <<record, entries, inMemory, pending, call, started, reval, staleRead>>

Next ==
  \/ \E c \in Calls :
       \/ \E k \in Keys : Start(c, k)
       \/ ReadVersion(c) \/ Decide(c) \/ Read(c) \/ Sync(c)
       \/ ReadData(c) \/ CallInMemory(c) \/ InnerRead(c) \/ InnerWrite(c)
       \/ Write(c) \/ Deliver(c) \/ DeliverJoined(c)
  \/ \E p \in Processes, t \in Tags : BeginRevalidation(p, t)
  \/ \E r \in Revalidations : FinishWithoutRedis(r) \/ RecordRevalidation(r)
  \/ \E k \in Keys : ExpireOrEvict(k)
  \/ \E p \in Processes : Poll(p)
  \/ LoseRecord

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* Once a revalidation finishes, no remote call that starts later returns  *)
(* a value with that tag computed from data read before the revalidation,  *)
(* including data read by a nested in-memory call. This holds in every     *)
(* process once Redis has the revalidation, and in the process that made   *)
(* it even before then.                                                    *)
(***************************************************************************)
NoStaleRead == ~staleRead

\* A call that has settled, or that reads the data itself, cannot become stale.
\* Once only such calls are left, the rest of the behavior is safe.
MayReadStale(c) ==
  \/ call[c].pc \in {"idle", "version", "decide", "joined", "read", "sync"}
  \/ call[c].pc = "compute" /\ NestedCalls
CanReadStale == staleRead \/ \E c \in Calls : MayReadStale(c)

(***************************************************************************)
(* States that differ only in what no step can observe any more are the    *)
(* same state: an entry, a cached value, a copy of the record or a         *)
(* delivered value that no call can still use, and which process made a    *)
(* revalidation that Redis already has.                                    *)
(***************************************************************************)
CanReadEntry(k) ==
  \E c \in Calls :
    \/ call[c].pc = "idle"
    \/ call[c].pc \in {"version", "decide", "read"} /\ call[c].key = k
CanCompute(p) ==
  \E c \in Calls :
    /\ ProcessOf(c) = p
    /\ call[c].pc \notin {"joined", "write", "resolved", "done"}
CanBeAsked(c) ==
  \E d \in Calls :
    /\ call[d].pc \in {"version", "decide", "joined"}
    /\ call[d].owner = c
View ==
  <<record, started, staleRead, pending, Outages,
    [r \in Revalidations |->
      IF reval[r].pc = "waiting" \/ (reval[r].pc = "record" /\ Outages < MaxOutages)
      THEN reval[r]
      ELSE [f \in DOMAIN reval[r] \ {"process", "waited"} |-> reval[r][f]]],
    [k \in Keys |-> IF CanReadEntry(k) THEN entries[k] ELSE None],
    [p \in Processes |-> IF CanCompute(p) THEN <<copy[p], inMemory[p]>> ELSE <<>>],
    [c \in Calls |->
      IF call[c].pc = "done" /\ ~CanBeAsked(c) THEN [pc |-> "done"] ELSE call[c]]>>

Symmetry ==
  Permutations(Keys) \cup Permutations(Tags) \cup Permutations(CallsInA)
    \cup Permutations(CallsInB)
=============================================================================
