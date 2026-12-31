use std::{
    sync::{
        Arc, Weak,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use futures::future::join_all;
use parking_lot::Mutex;
use tokio::{
    sync::Notify,
    time::{self, Instant},
};

use super::JsRuntimePool;
use crate::error::RariError;

#[derive(Clone, Copy, PartialEq, Eq)]
enum SlotState {
    Active,
    /// Takes no new work, but may still finish what it was given just before.
    Draining {
        since: Instant,
        broadcasts: usize,
    },
    Retired,
}

#[derive(Clone, Copy, Debug)]
#[non_exhaustive]
pub struct AdaptivePoolOptions {
    /// How long a level of concurrency has to go unused before its worker is retired.
    pub retire_after: Duration,
    /// How often to look for workers to retire. A worker also drains for this long.
    pub check_every: Duration,
}

impl Default for AdaptivePoolOptions {
    fn default() -> Self {
        Self { retire_after: Duration::from_secs(120), check_every: Duration::from_secs(5) }
    }
}

/// Tracks how many workers were needed at once, and which slots have one.
pub(super) struct AdaptiveState {
    options: AdaptivePoolOptions,
    slots: Mutex<Vec<SlotState>>,
    /// `last_needed[n]` is when `n + 1` workers were last needed at the same time.
    last_needed: Mutex<Vec<Instant>>,
    changed: Arc<Notify>,
}

/// Counts one request as working, from before it waits for a slot until it is done.
pub(in crate::runtime::factory) struct WorkGuard {
    working: Arc<AtomicUsize>,
}

impl Drop for WorkGuard {
    fn drop(&mut self) {
        self.working.fetch_sub(1, Ordering::AcqRel);
    }
}

pub(in crate::runtime::factory) struct WorkLease<L> {
    pub(super) _lease: L,
    pub(super) _work: WorkGuard,
}

impl AdaptiveState {
    fn new(size: usize, options: AdaptivePoolOptions) -> Self {
        Self {
            options,
            slots: Mutex::new(vec![SlotState::Active; size]),
            last_needed: Mutex::new(vec![Instant::now(); size]),
            changed: Arc::new(Notify::new()),
        }
    }

    fn note_demand(&self, demand: usize) {
        let now = Instant::now();
        for level in self.last_needed.lock().iter_mut().take(demand) {
            *level = now;
        }
    }

    fn workers_needed(&self) -> usize {
        let last_needed = self.last_needed.lock();
        last_needed
            .iter()
            .rposition(|at| at.elapsed() < self.options.retire_after)
            .map_or(1, |level| level + 1)
    }

    fn set_state(&self, idx: usize, state: SlotState) {
        if let Some(slot) = self.slots.lock().get_mut(idx) {
            *slot = state;
        }
    }

    fn retired_slots(&self) -> Vec<usize> {
        let slots = self.slots.lock();
        slots
            .iter()
            .enumerate()
            .filter(|(_, s)| **s == SlotState::Retired)
            .map(|(i, _)| i)
            .collect()
    }

    fn draining_slots(&self) -> Vec<(usize, Instant, usize)> {
        let slots = self.slots.lock();
        slots
            .iter()
            .enumerate()
            .filter_map(|(idx, slot)| match slot {
                SlotState::Draining { since, broadcasts } => Some((idx, *since, *broadcasts)),
                _ => None,
            })
            .collect()
    }
}

impl JsRuntimePool {
    /// Let the pool retire workers that weren't needed for a while, and bring them back when
    /// requests start to wait. Needs [`Self::record_setup`] from before the first broadcast.
    pub fn adapt_to_demand(self: &Arc<Self>, options: AdaptivePoolOptions) {
        if self.size() < 2 || self.journal.get().is_none() {
            return;
        }
        if self.adaptive.set(AdaptiveState::new(self.size(), options)).is_err() {
            return;
        }
        if let Some(adaptive) = self.adaptive.get() {
            let changed = Arc::clone(&adaptive.changed);
            tokio::spawn(adapt(Arc::downgrade(self), changed, options.check_every));
        }
    }

    /// Workers that currently have an isolate and take new requests.
    pub fn active_workers(&self) -> usize {
        self.healthy_count()
    }

    pub(super) fn note_demand(&self, demand: usize) {
        let Some(adaptive) = self.adaptive.get() else {
            return;
        };
        adaptive.note_demand(demand);
        if demand.min(self.size()) > self.healthy_count() {
            adaptive.changed.notify_one();
        }
    }

    pub(super) fn begin_work(&self) -> WorkGuard {
        let working = self.working.fetch_add(1, Ordering::AcqRel) + 1;
        self.note_demand(working);
        WorkGuard { working: Arc::clone(&self.working) }
    }

    pub(super) fn is_draining(&self, idx: usize) -> bool {
        self.adaptive.get().is_some_and(|adaptive| {
            matches!(adaptive.slots.lock().get(idx), Some(SlotState::Draining { .. }))
        })
    }

    async fn start_workers(&self, adaptive: &AdaptiveState) -> Result<(), RariError> {
        let needed = adaptive.workers_needed().min(self.size());
        self.take_back_draining_workers(adaptive, needed).await;

        let missing = needed.saturating_sub(self.healthy_count());
        if missing == 0 {
            return Ok(());
        }
        let starting = adaptive.retired_slots().into_iter().take(missing);
        let results = join_all(starting.map(|idx| self.start_worker(adaptive, idx))).await;
        results.into_iter().collect()
    }

    async fn take_back_draining_workers(&self, adaptive: &AdaptiveState, needed: usize) {
        let Some(journal) = self.journal.get() else {
            return;
        };
        if needed <= self.healthy_count() || adaptive.draining_slots().is_empty() {
            return;
        }
        let _membership = journal.membership.write().await;
        for (idx, _, broadcasts) in adaptive.draining_slots() {
            if needed <= self.healthy_count() {
                return;
            }
            if self.needs_rebuild(idx) {
                continue;
            }
            self.mark_healthy(idx);
            let missed_a_broadcast = self.broadcasts.load(Ordering::SeqCst) != broadcasts;
            if missed_a_broadcast {
                self.stop_picking(idx);
                if self.is_unused(idx) {
                    self.release_worker(adaptive, idx);
                }
            } else {
                adaptive.set_state(idx, SlotState::Active);
            }
        }
    }

    async fn start_worker(&self, adaptive: &AdaptiveState, idx: usize) -> Result<(), RariError> {
        let Some(journal) = self.journal.get() else {
            return Ok(());
        };
        let started = Instant::now();
        let runtime = (self.runtime_factory)();
        let installed = Arc::clone(&runtime);
        journal
            .catch_up(runtime.as_ref(), Duration::from_millis(self.timeout_ms), || {
                self.replace_runtime_at(idx, Some(installed));
                adaptive.set_state(idx, SlotState::Active);
                self.mark_healthy(idx);
            })
            .await?;
        tracing::info!(idx, elapsed = ?started.elapsed(), "Started a JS worker");
        Ok(())
    }

    pub(super) fn retire_workers(&self, adaptive: &AdaptiveState) {
        for (idx, since, _) in adaptive.draining_slots() {
            if since.elapsed() >= adaptive.options.check_every {
                self.finish_draining(adaptive, idx);
            }
        }

        let unneeded = self.healthy_count().saturating_sub(adaptive.workers_needed());
        let candidates = self.all_healthy_indices().into_iter().rev();
        for idx in candidates.filter(|&idx| self.is_unused(idx)).take(unneeded) {
            let broadcasts = self.broadcasts.load(Ordering::SeqCst);
            adaptive.set_state(idx, SlotState::Draining { since: Instant::now(), broadcasts });
            self.stop_picking(idx);
        }
    }

    fn finish_draining(&self, adaptive: &AdaptiveState, idx: usize) {
        if self.is_healthy(idx) {
            adaptive.set_state(idx, SlotState::Active);
            return;
        }
        if self.is_unused(idx) {
            self.release_worker(adaptive, idx);
        }
    }

    fn release_worker(&self, adaptive: &AdaptiveState, idx: usize) {
        self.replace_runtime_at(idx, None);
        self.stop_picking(idx);
        self.clear_needs_rebuild(idx);
        adaptive.set_state(idx, SlotState::Retired);
        tracing::info!(idx, workers = self.healthy_count(), "Retired an unused JS worker");
    }

    fn is_unused(&self, idx: usize) -> bool {
        self.stream_load_at(idx) == 0
            && self.slot_leases.get(idx).is_some_and(|lease| lease.try_lock().is_ok())
            && self.runtime_at(idx).is_some_and(|runtime| runtime.is_idle())
    }
}

async fn adapt(pool: Weak<JsRuntimePool>, changed: Arc<Notify>, check_every: Duration) {
    while let Some(pool) = pool.upgrade() {
        let Some(adaptive) = pool.adaptive.get() else {
            return;
        };
        pool.retire_workers(adaptive);
        let started = pool.start_workers(adaptive).await;
        drop(pool);

        if let Err(error) = started {
            tracing::error!("Failed to start a JS worker: {error}");
            time::sleep(check_every).await;
        } else {
            let _ = time::timeout(check_every, changed.notified()).await;
        }
    }
}
