use std::{
    cmp::Reverse,
    collections::BinaryHeap,
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError},
    task::Waker,
    thread,
    time::{Duration, Instant},
};

use deno_core::{OpState, op2};

const TIMEOUT_MAX_MS: f64 = 2_147_483_647.0;
const MAX_HINTED_DELAY: Duration = Duration::from_secs(1);
const MAX_PENDING_HINTS: usize = 4096;

#[derive(Default)]
struct State {
    deadlines: BinaryHeap<Reverse<Instant>>,
    waker: Option<Waker>,
    shutdown: bool,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    wake: Condvar,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

pub struct TimerHints {
    shared: Arc<Shared>,
    active: bool,
}

impl TimerHints {
    pub fn new() -> Self {
        let shared = Arc::new(Shared::default());
        let worker = Arc::clone(&shared);
        let spawned =
            thread::Builder::new().name("rari-timer-hints".to_string()).spawn(move || run(&worker));
        let active = match spawned {
            Ok(_) => true,
            Err(e) => {
                tracing::warn!(
                    "Timer hint thread failed to start, timers use tokio precision: {e}"
                );
                false
            }
        };
        Self { shared, active }
    }

    pub fn hint(&self, delay: Duration) {
        if !self.active || delay > MAX_HINTED_DELAY {
            return;
        }
        let mut state = self.shared.lock();
        if state.deadlines.len() >= MAX_PENDING_HINTS {
            return;
        }
        state.deadlines.push(Reverse(Instant::now() + delay));
        drop(state);
        self.shared.wake.notify_one();
    }

    pub fn register_waker(&self, waker: &Waker) {
        let mut state = self.shared.lock();
        if !state.waker.as_ref().is_some_and(|current| current.will_wake(waker)) {
            state.waker = Some(waker.clone());
        }
    }
}

impl Default for TimerHints {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for TimerHints {
    fn drop(&mut self) {
        self.shared.lock().shutdown = true;
        self.shared.wake.notify_one();
    }
}

fn run(shared: &Shared) {
    let mut state = shared.lock();
    loop {
        if state.shutdown {
            return;
        }
        let Some(&Reverse(next)) = state.deadlines.peek() else {
            state = shared.wake.wait(state).unwrap_or_else(PoisonError::into_inner);
            continue;
        };
        let now = Instant::now();
        if now < next {
            state = shared
                .wake
                .wait_timeout(state, wait_step(next - now))
                .unwrap_or_else(PoisonError::into_inner)
                .0;
            continue;
        }
        while state.deadlines.peek().is_some_and(|&Reverse(deadline)| deadline <= now) {
            state.deadlines.pop();
        }
        let waker = state.waker.clone();
        drop(state);
        if let Some(waker) = waker {
            waker.wake();
        }
        state = shared.lock();
    }
}

const PRECISE_WAIT: Duration = Duration::from_millis(2);

fn wait_step(remaining: Duration) -> Duration {
    if remaining <= PRECISE_WAIT { remaining } else { remaining / 2 }
}

fn timer_delay(delay_ms: f64) -> Duration {
    let delay = delay_ms.trunc();
    let delay = if (1.0..=TIMEOUT_MAX_MS).contains(&delay) { delay } else { 1.0 };
    Duration::from_secs_f64(delay / 1000.0)
}

#[op2(fast)]
pub fn op_rari_timer_hint(state: &OpState, delay_ms: f64) {
    if let Some(hints) = state.try_borrow::<TimerHints>() {
        hints.hint(timer_delay(delay_ms));
    }
}

pub fn register_event_loop_waker(state: &OpState, waker: &Waker) {
    if let Some(hints) = state.try_borrow::<TimerHints>() {
        hints.register_waker(waker);
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        task::Wake,
    };

    use super::*;

    struct CountingWaker(AtomicUsize);

    impl Wake for CountingWaker {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn delays_follow_node_timer_clamping() {
        assert_eq!(timer_delay(0.0), Duration::from_millis(1));
        assert_eq!(timer_delay(-5.0), Duration::from_millis(1));
        assert_eq!(timer_delay(f64::NAN), Duration::from_millis(1));
        assert_eq!(timer_delay(2.9), Duration::from_millis(2));
        assert_eq!(timer_delay(1e12), Duration::from_millis(1));
    }

    #[test]
    fn long_waits_shrink_toward_the_deadline() {
        assert_eq!(wait_step(Duration::from_millis(1)), Duration::from_millis(1));
        assert_eq!(wait_step(Duration::from_millis(2)), Duration::from_millis(2));
        assert_eq!(wait_step(Duration::from_millis(40)), Duration::from_millis(20));
    }

    #[test]
    fn long_delays_and_excess_hints_are_left_to_tokio() {
        let hints = TimerHints { shared: Arc::new(Shared::default()), active: true };
        hints.hint(Duration::from_secs(5));
        assert_eq!(hints.shared.lock().deadlines.len(), 0);

        for _ in 0..MAX_PENDING_HINTS + 10 {
            hints.hint(MAX_HINTED_DELAY);
        }
        assert_eq!(hints.shared.lock().deadlines.len(), MAX_PENDING_HINTS);
    }

    #[test]
    fn an_inactive_queue_ignores_hints() {
        let hints = TimerHints { shared: Arc::new(Shared::default()), active: false };
        hints.hint(Duration::from_millis(1));
        assert_eq!(hints.shared.lock().deadlines.len(), 0);
    }

    #[test]
    fn wakes_the_registered_waker_at_the_deadline() {
        let hints = TimerHints::new();
        let counter = Arc::new(CountingWaker(AtomicUsize::new(0)));
        hints.register_waker(&Waker::from(Arc::clone(&counter)));
        let start = Instant::now();
        hints.hint(Duration::from_millis(5));

        while counter.0.load(Ordering::SeqCst) == 0 {
            assert!(start.elapsed() < Duration::from_secs(2), "waker never fired");
            thread::sleep(Duration::from_micros(100));
        }
        assert!(start.elapsed() >= Duration::from_millis(5));
    }
}
