use std::{
    sync::{
        Arc, Barrier,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};

use futures::future::{join, join_all};
use serde_json::Value;
use tokio::{
    runtime::Runtime,
    time::{self, Instant},
};

use super::{
    AdaptivePoolOptions, HEAL_DISABLED, JsRuntimePool, RoundRobinStrategy, adaptive::SlotState,
};
use crate::{error::RariError, server::middleware::request_context::RequestContext};

const OPTIONS: AdaptivePoolOptions = AdaptivePoolOptions {
    retire_after: Duration::from_millis(400),
    check_every: Duration::from_millis(50),
};
const LONG_ENOUGH: Duration = Duration::from_secs(10);

fn pool_of(size: usize, heal_after_ms: u64) -> Arc<JsRuntimePool> {
    let strategy = Arc::new(RoundRobinStrategy);
    let pool = JsRuntimePool::with_strategy_and_limits(size, None, strategy, 10_000, heal_after_ms)
        .unwrap();
    pool.record_setup();
    pool
}

async fn set_up(pool: &JsRuntimePool) {
    pool.broadcast_script("count", "globalThis.setup = (globalThis.setup ?? 0) + 1").await.unwrap();
    pool.broadcast_add_module_to_loader(
        "file:///rari_component/adaptive_page.js",
        "globalThis.page = 'page'; export default 1",
    )
    .await
    .unwrap();
    pool.broadcast_load_and_evaluate_module("adaptive_page").await.unwrap();
}

async fn wait_for_workers(pool: &JsRuntimePool, workers: usize) {
    let deadline = Instant::now() + LONG_ENOUGH;
    while pool.active_workers() != workers {
        assert!(Instant::now() < deadline, "still {} workers", pool.active_workers());
        time::sleep(Duration::from_millis(5)).await;
    }
}

async fn wait_until(is_true: impl Fn() -> bool) {
    let deadline = Instant::now() + LONG_ENOUGH;
    while !is_true() {
        assert!(Instant::now() < deadline, "it never happened");
        time::sleep(Duration::from_millis(1)).await;
    }
}

async fn wait_until_released(pool: &JsRuntimePool, idx: usize) {
    let deadline = Instant::now() + LONG_ENOUGH;
    while pool.runtime_at(idx).is_some() {
        assert!(Instant::now() < deadline, "slot {idx} still has its isolate");
        time::sleep(Duration::from_millis(5)).await;
    }
}

async fn state_of(pool: &JsRuntimePool, idx: usize) -> Value {
    let runtime = pool.runtime_at(idx).unwrap();
    let state = "`${globalThis.setup} ${globalThis.page} ${globalThis.late}`";
    runtime.execute_script("state".into(), state.into()).await.unwrap()
}

#[tokio::test]
async fn starts_full_and_keeps_one_worker_when_quiet() {
    let pool = pool_of(3, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(OPTIONS);
    assert_eq!(pool.active_workers(), 3);

    wait_for_workers(&pool, 1).await;
    wait_until_released(&pool, 1).await;
    wait_until_released(&pool, 2).await;
    assert!(pool.is_healthy(0));
    pool.execute_script("still works".into(), "1".into()).await.unwrap();
}

#[tokio::test]
async fn requests_at_the_same_time_bring_every_worker_back_with_its_state() {
    let pool = pool_of(3, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(OPTIONS);
    wait_for_workers(&pool, 1).await;
    wait_until_released(&pool, 1).await;
    wait_until_released(&pool, 2).await;
    pool.broadcast_script("late", "globalThis.late = 'late'").await.unwrap();

    let mut requests = Vec::new();
    for _ in 0..3 {
        requests.push(pool.pick_runtime_for_streaming().await.unwrap());
    }
    wait_for_workers(&pool, 3).await;

    for idx in 0..3 {
        assert_eq!(state_of(&pool, idx).await, "1 page late", "slot {idx}");
    }
}

#[tokio::test]
async fn keeps_only_as_many_workers_as_were_needed_at_once() {
    let pool = pool_of(4, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(OPTIONS);

    let deadline = Instant::now() + LONG_ENOUGH;
    while pool.active_workers() != 2 {
        assert!(Instant::now() < deadline, "still {} workers", pool.active_workers());
        let first = pool.pick_runtime_for_streaming().await.unwrap();
        let second = pool.pick_runtime_for_streaming().await.unwrap();
        time::sleep(Duration::from_millis(10)).await;
        drop((first, second));
    }
}

#[tokio::test]
async fn a_busy_worker_is_not_retired() {
    let pool = pool_of(2, HEAL_DISABLED);
    set_up(&pool).await;
    let (first, first_load) = pool.pick_runtime_for_streaming().await.unwrap();
    let (second, _second_load) = pool.pick_runtime_for_streaming().await.unwrap();
    assert_eq!((first.idx(), second.idx()), (0, 1));
    drop(first_load);
    second
        .execute_script(
            "open timer".into(),
            "globalThis.timer = setInterval(() => {}, 5); 1".into(),
        )
        .await
        .unwrap();
    pool.adapt_to_demand(OPTIONS);

    wait_for_workers(&pool, 1).await;

    assert!(pool.is_healthy(1), "the slot with a request stays");
    second.execute_script("still works".into(), "1".into()).await.unwrap();
}

#[tokio::test]
async fn work_waiting_for_a_slot_brings_workers_back() {
    let pool = pool_of(3, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(OPTIONS);
    wait_for_workers(&pool, 1).await;
    wait_until_released(&pool, 1).await;
    wait_until_released(&pool, 2).await;

    let slow = "new Promise((resolve) => setTimeout(resolve, 300, 1))";
    let calls = (0..3).map(|_| pool.execute_script("slow".into(), slow.into()));
    let results = join(join_all(calls), async {
        wait_for_workers(&pool, 3).await;
    });
    for result in results.await.0 {
        result.unwrap();
    }
}

#[tokio::test]
async fn a_rebuilt_worker_gets_everything_the_others_have() {
    let pool = pool_of(2, 1);
    set_up(&pool).await;
    let broken = pool.runtime_at(1).unwrap();
    pool.quarantine_if_runtime_matches(1, &broken);
    time::sleep(Duration::from_millis(5)).await;

    pool.probe_and_heal().await;

    assert!(pool.is_healthy(1));
    assert!(!Arc::ptr_eq(&broken, &pool.runtime_at(1).unwrap()));
    assert_eq!(state_of(&pool, 1).await, state_of(&pool, 0).await);
}

#[tokio::test]
async fn an_isolate_joins_after_the_broadcasts_that_are_running() -> Result<(), RariError> {
    let pool = pool_of(2, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(OPTIONS);
    wait_for_workers(&pool, 1).await;
    wait_until_released(&pool, 1).await;

    let joined_early = AtomicUsize::new(0);
    let slow = "globalThis.late = 'late'; new Promise((resolve) => setTimeout(resolve, 1000, 1))";
    let broadcast = async {
        pool.broadcast_script("slow", slow).await?;
        joined_early.store(pool.active_workers() - 1, Ordering::Release);
        Ok::<_, RariError>(())
    };
    let demand = async {
        wait_until(|| pool.journal.get().unwrap().membership.try_write().is_err()).await;
        pool.note_demand(2);
        wait_until(|| pool.journal.get().unwrap().membership.try_read().is_err()).await;
    };
    join(broadcast, demand).await.0?;
    wait_for_workers(&pool, 2).await;

    assert_eq!(joined_early.load(Ordering::Acquire), 0);
    assert_eq!(state_of(&pool, 1).await, "1 page late");
    Ok(())
}

const SLOW_DRAIN: AdaptivePoolOptions = AdaptivePoolOptions {
    retire_after: Duration::from_millis(100),
    check_every: Duration::from_secs(3),
};

/// A pool whose second worker is about to be retired, but still has its isolate.
async fn pool_with_a_draining_worker() -> Arc<JsRuntimePool> {
    let pool = pool_of(2, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(SLOW_DRAIN);
    time::sleep(Duration::from_millis(200)).await;
    pool.retire_workers(pool.adaptive.get().unwrap());
    assert!(pool.is_draining(1));
    pool
}

async fn wait_briefly_for_both(pool: &JsRuntimePool) {
    let deadline = Instant::now() + Duration::from_millis(1_000);
    while pool.active_workers() < 2 {
        assert!(Instant::now() < deadline, "the draining worker is not taken back");
        time::sleep(Duration::from_millis(2)).await;
    }
}

#[tokio::test]
async fn a_draining_worker_is_taken_back_at_once() {
    let pool = pool_with_a_draining_worker().await;
    let before = pool.runtime_at(1).unwrap();

    pool.note_demand(2);
    wait_briefly_for_both(&pool).await;

    assert!(Arc::ptr_eq(&before, &pool.runtime_at(1).unwrap()));
    assert!(!pool.is_draining(1));
}

#[tokio::test]
async fn a_draining_worker_that_missed_a_broadcast_is_replaced() {
    let pool = pool_with_a_draining_worker().await;
    let before = pool.runtime_at(1).unwrap();
    pool.broadcast_script("late", "globalThis.late = 'late'").await.unwrap();

    pool.note_demand(2);
    wait_briefly_for_both(&pool).await;

    assert!(!Arc::ptr_eq(&before, &pool.runtime_at(1).unwrap()));
    assert_eq!(state_of(&pool, 1).await, "1 page late");
}

#[tokio::test]
async fn a_draining_worker_that_missed_an_invalidation_is_replaced() {
    let pool = pool_with_a_draining_worker().await;
    let before = pool.runtime_at(1).unwrap();
    pool.broadcast_transient_script("invalidate", "1").await.unwrap();

    pool.note_demand(2);
    wait_briefly_for_both(&pool).await;

    assert!(!Arc::ptr_eq(&before, &pool.runtime_at(1).unwrap()));
}

#[tokio::test]
async fn work_on_separate_workers_keeps_them_both() {
    let pool = pool_of(2, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(OPTIONS);

    let slow = "new Promise((resolve) => setTimeout(resolve, 30, 1))";
    let until = Instant::now() + Duration::from_millis(1_200);
    while Instant::now() < until {
        let calls = (0..2).map(|_| pool.execute_script("slow".into(), slow.into()));
        for result in join_all(calls).await {
            result.unwrap();
        }
        assert_eq!(pool.active_workers(), 2);
    }
}

#[tokio::test]
async fn a_request_stays_on_its_worker_while_it_drains() {
    let pool = pool_of(2, HEAL_DISABLED);
    set_up(&pool).await;
    let ctx = RequestContext::new("/".to_string());
    let (_first, first_load) = pool.pick_runtime_for_streaming().await.unwrap();
    let (picked, load) = pool.pick_runtime_for_request(&ctx).await.unwrap();
    assert_eq!(picked.idx(), 1);
    drop((first_load, load));
    pool.adapt_to_demand(SLOW_DRAIN);
    time::sleep(Duration::from_millis(200)).await;
    pool.retire_workers(pool.adaptive.get().unwrap());
    assert!(pool.is_draining(1));

    let (again, _load) = pool.pick_runtime_for_request(&ctx).await.unwrap();

    assert_eq!(again.idx(), 1);
}

#[tokio::test]
async fn broadcasts_do_not_count_as_demand() {
    let pool = pool_of(3, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(OPTIONS);

    let deadline = Instant::now() + LONG_ENOUGH;
    while pool.active_workers() != 1 {
        assert!(Instant::now() < deadline, "still {} workers", pool.active_workers());
        pool.broadcast_load_and_evaluate_module("adaptive_page").await.unwrap();
        pool.broadcast_transient_script("invalidate", "1").await.unwrap();
        pool.execute_script("api route".into(), "1".into()).await.unwrap();
        time::sleep(Duration::from_millis(5)).await;
    }
}

async fn pool_with_one_worker(size: usize) -> Arc<JsRuntimePool> {
    let pool = pool_of(size, HEAL_DISABLED);
    set_up(&pool).await;
    pool.adapt_to_demand(OPTIONS);
    wait_for_workers(&pool, 1).await;
    for idx in 1..size {
        wait_until_released(&pool, idx).await;
    }
    pool
}

#[tokio::test]
async fn a_page_and_an_api_request_at_once_need_two_workers() {
    let pool = pool_with_one_worker(2).await;
    let (_page, _load) = pool.pick_runtime_for_streaming().await.unwrap();

    let ctx = Arc::new(RequestContext::new("/api".to_string()));
    let slow = "new Promise((resolve) => setTimeout(resolve, 300, 1))";
    let api = pool.with_request_context(ctx, move |runtime| async move {
        runtime.execute_script("api route".into(), slow.into()).await
    });

    join(async { api.await.unwrap() }, wait_for_workers(&pool, 2)).await;
}

#[tokio::test]
async fn the_parts_of_one_request_need_one_worker() {
    let pool = pool_of(2, HEAL_DISABLED);
    let ctx = Arc::new(RequestContext::new("/".to_string()));
    let (_page, _load) = pool.pick_runtime_for_request(&ctx).await.unwrap();
    let (_again, _again_load) = pool.pick_runtime_for_request(&ctx).await.unwrap();
    let working = Arc::clone(&pool.working);

    let during = pool
        .with_request_context(ctx, move |_| async move { Ok(working.load(Ordering::Acquire)) })
        .await
        .unwrap();

    assert_eq!(during, 1);
}

#[tokio::test]
async fn requests_wait_for_a_new_worker_when_the_only_one_breaks() {
    let pool = pool_with_one_worker(3).await;
    let broken = pool.runtime_at(0).unwrap();
    pool.quarantine_if_runtime_matches(0, &broken);

    let (page, api) =
        join(pool.pick_runtime_for_streaming(), pool.execute_script("api".into(), "1".into()))
            .await;

    assert_ne!(page.unwrap().0.idx(), 0);
    api.unwrap();
}

#[tokio::test]
async fn a_rebuilt_worker_runs_repeated_scripts_in_the_same_order() {
    let pool = pool_of(2, 1);
    for value in [1, 2, 1] {
        pool.broadcast_script("value", &format!("globalThis.setup = {value}")).await.unwrap();
    }
    let broken = pool.runtime_at(1).unwrap();
    pool.quarantine_if_runtime_matches(1, &broken);
    time::sleep(Duration::from_millis(5)).await;

    pool.probe_and_heal().await;

    assert_eq!(state_of(&pool, 1).await, state_of(&pool, 0).await);
}

#[tokio::test]
async fn api_requests_do_not_grow_the_setup() {
    let pool = pool_of(1, HEAL_DISABLED);
    let handler = "file:///rari_component/adaptive_page.js";
    let mut steps = Vec::new();
    for _ in 0..3 {
        pool.broadcast_add_module_to_loader(handler, "export default 1").await.unwrap();
        pool.broadcast_load_and_evaluate_module("adaptive_page").await.unwrap();
        steps.push(pool.journal.get().unwrap().len());
    }
    assert_eq!(steps, [2, 2, 2]);
}

#[tokio::test]
async fn setup_steps_each_get_the_full_timeout() {
    let strategy = Arc::new(RoundRobinStrategy);
    let pool = JsRuntimePool::with_strategy_and_limits(2, None, strategy, 600, 1).unwrap();
    pool.record_setup();
    for name in ["first", "second", "third"] {
        let slow = "new Promise((resolve) => setTimeout(resolve, 300, 1))";
        pool.broadcast_script(name, slow).await.unwrap();
    }
    let broken = pool.runtime_at(1).unwrap();
    pool.quarantine_if_runtime_matches(1, &broken);
    time::sleep(Duration::from_millis(5)).await;

    pool.probe_and_heal().await;

    assert!(pool.is_healthy(1));
}

#[tokio::test]
async fn setup_that_failed_on_one_worker_is_restored_on_it() {
    let pool = pool_of(2, 1);
    let unlucky = pool.runtime_at(1).unwrap();
    unlucky.execute_script("break".into(), "globalThis.broken = true; 1".into()).await.unwrap();
    let register = "if (globalThis.broken) throw new Error('no'); globalThis.page = 'page'";
    pool.broadcast_script("register", register).await.unwrap_err();
    assert!(!pool.is_healthy(1));
    time::sleep(Duration::from_millis(5)).await;

    pool.probe_and_heal().await;

    assert!(pool.is_healthy(1));
    assert_eq!(state_of(&pool, 1).await, "undefined page undefined");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stale_worker_is_never_offered_to_requests() {
    let pool = pool_with_a_draining_worker().await;
    let (_held, _load) = {
        let ctx = RequestContext::new("/".to_string());
        ctx.claim_runtime_slot(1);
        pool.pick_runtime_for_request(&ctx).await.unwrap()
    };
    pool.broadcast_transient_script("invalidate", "1").await.unwrap();

    let done = Arc::new(AtomicUsize::new(0));
    let looks = Arc::new(AtomicUsize::new(0));
    let watcher = {
        let (pool, done, looks) = (Arc::clone(&pool), Arc::clone(&done), Arc::clone(&looks));
        thread::spawn(move || {
            let mut offered = 0;
            while done.load(Ordering::Acquire) == 0 {
                offered += usize::from(pool.is_healthy(1));
                looks.fetch_add(1, Ordering::AcqRel);
            }
            offered
        })
    };
    wait_until(|| looks.load(Ordering::Acquire) > 0).await;
    let looks_before = looks.load(Ordering::Acquire);
    let adaptive = pool.adaptive.get().unwrap();
    for _ in 0..20_000 {
        pool.take_back_draining_workers(adaptive, 2).await;
    }
    assert!(looks.load(Ordering::Acquire) > looks_before, "nobody watched");
    done.store(1, Ordering::Release);

    assert_eq!(watcher.join().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worker_is_not_retired_under_a_returning_request() {
    let pool = pool_with_a_draining_worker().await;
    let isolate = pool.runtime_at(1).unwrap();
    let adaptive = pool.adaptive.get().unwrap();
    let ctx = Arc::new(RequestContext::new("/".to_string()));
    ctx.claim_runtime_slot(1);

    for round in 0..5_000 {
        let start = Arc::new(Barrier::new(2));
        let request = {
            let (pool, ctx, start) = (Arc::clone(&pool), Arc::clone(&ctx), Arc::clone(&start));
            thread::spawn(move || {
                start.wait();
                pool.pick_claimed_slot(&ctx)
            })
        };
        start.wait();
        pool.finish_draining(adaptive, 1);
        let picked = request.join().unwrap();
        assert!(picked.is_none() || pool.runtime_at(1).is_some(), "retired in round {round}");
        drop(picked);
        pool.replace_runtime_at(1, Some(Arc::clone(&isolate)));
        adaptive.set_state(1, SlotState::Draining { since: Instant::now(), broadcasts: 0 });
    }
}

#[tokio::test]
async fn a_worker_whose_setup_failed_stays_out_until_it_succeeds() {
    let strategy = Arc::new(RoundRobinStrategy);
    let pool = JsRuntimePool::with_strategy_and_limits(2, None, strategy, 1_000, 1).unwrap();
    pool.record_setup();
    for idx in 0..2 {
        let runtime = pool.runtime_at(idx).unwrap();
        runtime.execute_script("ready".into(), "globalThis.ready = true; 1".into()).await.unwrap();
    }
    let picky = "if (!globalThis.ready) throw new Error('not now'); globalThis.page = 'page'";
    pool.broadcast_script("picky", picky).await.unwrap();

    let stuck = pool.runtime_at(1).unwrap();
    let busy = "const end = Date.now() + 1500; while (Date.now() < end) {} 1";
    let work = tokio::spawn(async move { stuck.execute_script("busy".into(), busy.into()).await });
    pool.mark_unhealthy(1);
    for _ in 0..3 {
        time::sleep(Duration::from_millis(5)).await;
        pool.probe_and_heal().await;
        assert!(!pool.is_healthy(1), "it has no page");
    }
    work.await.unwrap().ok();
}

#[test]
fn a_request_counts_once_while_its_parts_take_turns() {
    let runtime = Runtime::new().unwrap();
    let _entered = runtime.enter();
    let pool = pool_of(1, HEAL_DISABLED);
    let ctx = Arc::new(RequestContext::new("/".to_string()));
    let start = Arc::new(Barrier::new(2));

    let parts = [(); 2].map(|()| {
        let (pool, ctx, start) = (Arc::clone(&pool), Arc::clone(&ctx), Arc::clone(&start));
        thread::spawn(move || {
            start.wait();
            let mut most = 0;
            for _ in 0..200_000 {
                let _part = pool.begin_work(Some(&ctx));
                most = most.max(pool.working.load(Ordering::Acquire));
            }
            most
        })
    });

    assert_eq!(parts.map(|part| part.join().unwrap()), [1, 1]);
    assert_eq!(pool.working.load(Ordering::Acquire), 0);
}
