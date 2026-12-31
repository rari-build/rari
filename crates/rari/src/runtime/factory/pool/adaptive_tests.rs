use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use futures::future::{join, join_all};
use serde_json::Value;
use tokio::time::{self, Instant};

use super::{AdaptivePoolOptions, HEAL_DISABLED, JsRuntimePool, RoundRobinStrategy};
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

    let until = Instant::now() + Duration::from_secs(1);
    while Instant::now() < until {
        let first = pool.pick_runtime_for_streaming().await.unwrap();
        let second = pool.pick_runtime_for_streaming().await.unwrap();
        time::sleep(Duration::from_millis(10)).await;
        drop((first, second));
    }

    assert_eq!(pool.active_workers(), 2);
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
    let slow =
        "new Promise((resolve) => setTimeout(() => { globalThis.late = 'late'; resolve(1) }, 500))";
    let broadcast = async {
        pool.broadcast_script("slow", slow).await?;
        joined_early.store(pool.active_workers() - 1, Ordering::Release);
        Ok::<_, RariError>(())
    };
    let demand = async {
        time::sleep(Duration::from_millis(50)).await;
        pool.note_demand(2);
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

    let until = Instant::now() + Duration::from_millis(1_200);
    while Instant::now() < until {
        pool.broadcast_load_and_evaluate_module("adaptive_page").await.unwrap();
        pool.broadcast_transient_script("invalidate", "1").await.unwrap();
        pool.execute_script("api route".into(), "1".into()).await.unwrap();
        time::sleep(Duration::from_millis(5)).await;
    }

    assert_eq!(pool.active_workers(), 1);
}
