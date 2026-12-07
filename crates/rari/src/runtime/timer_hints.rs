#[cfg(not(windows))]
use std::sync::Condvar;
use std::{
    cmp::Reverse,
    collections::BinaryHeap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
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
    wake: Wakeup,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn notify(&self) {
        self.wake.notify();
    }

    fn wait<'a>(
        &'a self,
        state: MutexGuard<'a, State>,
        timeout: Option<Duration>,
    ) -> MutexGuard<'a, State> {
        self.wake.wait(&self.state, state, timeout)
    }
}

#[cfg(not(windows))]
#[derive(Default)]
struct Wakeup(Condvar);

#[cfg(not(windows))]
impl Wakeup {
    fn notify(&self) {
        self.0.notify_one();
    }

    fn wait<'a>(
        &self,
        _mutex: &'a Mutex<State>,
        state: MutexGuard<'a, State>,
        timeout: Option<Duration>,
    ) -> MutexGuard<'a, State> {
        match timeout {
            None => self.0.wait(state).unwrap_or_else(PoisonError::into_inner),
            Some(timeout) => {
                self.0.wait_timeout(state, timeout).unwrap_or_else(PoisonError::into_inner).0
            }
        }
    }
}

#[cfg(windows)]
use windows_wakeup::Wakeup;

#[cfg(windows)]
mod windows_wakeup {
    use std::{
        io, ptr,
        sync::{Condvar, Mutex, MutexGuard, PoisonError},
        thread,
        time::Duration,
    };

    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE, WAIT_FAILED},
        System::Threading::{
            CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, CreateEventW, CreateWaitableTimerExW, INFINITE,
            SetEvent, SetWaitableTimer, TIMER_ALL_ACCESS, WaitForMultipleObjects,
            WaitForSingleObject,
        },
    };

    use super::State;

    struct Handles {
        event: HANDLE,
        timer: HANDLE,
    }

    unsafe impl Send for Handles {}
    unsafe impl Sync for Handles {}

    impl Drop for Handles {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.event);
                CloseHandle(self.timer);
            }
        }
    }

    impl Handles {
        fn new() -> Option<Self> {
            let event = unsafe { CreateEventW(ptr::null(), 0, 0, ptr::null()) };
            if event.is_null() {
                return None;
            }
            let create_timer = |flags| unsafe {
                CreateWaitableTimerExW(ptr::null(), ptr::null(), flags, TIMER_ALL_ACCESS)
            };
            let mut timer = create_timer(CREATE_WAITABLE_TIMER_HIGH_RESOLUTION);
            if timer.is_null() {
                timer = create_timer(0);
            }
            if timer.is_null() {
                unsafe { CloseHandle(event) };
                return None;
            }
            Some(Self { event, timer })
        }

        fn wait(&self, timeout: Option<Duration>) -> bool {
            let result = match timeout {
                None => unsafe { WaitForSingleObject(self.event, INFINITE) },
                Some(timeout) => {
                    let ticks = (timeout.as_nanos() / 100).max(1);
                    let due_time = -i64::try_from(ticks).unwrap_or(i64::MAX);
                    let armed = unsafe {
                        SetWaitableTimer(self.timer, &raw const due_time, 0, None, ptr::null(), 0)
                    };
                    if armed == 0 {
                        let millis =
                            timeout.as_micros().div_ceil(1000).clamp(1, u128::from(INFINITE - 1));
                        let millis = u32::try_from(millis).unwrap_or(INFINITE - 1);
                        return unsafe { WaitForSingleObject(self.event, millis) } != WAIT_FAILED;
                    }
                    let handles = [self.event, self.timer];
                    unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) }
                }
            };
            result != WAIT_FAILED
        }
    }

    pub struct Wakeup {
        condvar: Condvar,
        handles: Option<Handles>,
    }

    impl Default for Wakeup {
        fn default() -> Self {
            let handles = Handles::new();
            if handles.is_none() {
                tracing::warn!(
                    "Timer hint thread could not create a waitable timer, timers use condvar precision: {}",
                    io::Error::last_os_error()
                );
            }
            Self { condvar: Condvar::new(), handles }
        }
    }

    impl Wakeup {
        pub fn notify(&self) {
            match &self.handles {
                Some(handles) => {
                    unsafe { SetEvent(handles.event) };
                }
                None => self.condvar.notify_one(),
            }
        }

        pub fn wait<'a>(
            &self,
            mutex: &'a Mutex<State>,
            state: MutexGuard<'a, State>,
            timeout: Option<Duration>,
        ) -> MutexGuard<'a, State> {
            let Some(handles) = &self.handles else {
                return match timeout {
                    None => self.condvar.wait(state).unwrap_or_else(PoisonError::into_inner),
                    Some(timeout) => {
                        self.condvar
                            .wait_timeout(state, timeout)
                            .unwrap_or_else(PoisonError::into_inner)
                            .0
                    }
                };
            };
            drop(state);
            if !handles.wait(timeout) {
                thread::sleep(timeout.unwrap_or(Duration::from_millis(1)));
            }
            mutex.lock().unwrap_or_else(PoisonError::into_inner)
        }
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
        self.shared.notify();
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
        self.shared.notify();
    }
}

#[cfg(target_vendor = "apple")]
fn request_precise_wakeups() {
    const COMPUTATION: Duration = Duration::from_micros(50);
    const CONSTRAINT: Duration = Duration::from_micros(100);

    use mach2::{
        kern_return::KERN_SUCCESS,
        mach_time::{mach_timebase_info, mach_timebase_info as Timebase},
        thread_policy::{
            THREAD_TIME_CONSTRAINT_POLICY, THREAD_TIME_CONSTRAINT_POLICY_COUNT, thread_policy_set,
            thread_time_constraint_policy,
        },
    };

    let mut timebase = Timebase { numer: 0, denom: 0 };
    if unsafe { mach_timebase_info(&raw mut timebase) } != KERN_SUCCESS || timebase.numer == 0 {
        return;
    }
    let to_ticks = |duration: Duration| {
        let ticks = duration.as_nanos() * u128::from(timebase.denom) / u128::from(timebase.numer);
        u32::try_from(ticks).unwrap_or(u32::MAX)
    };
    let mut policy = thread_time_constraint_policy {
        period: 0,
        computation: to_ticks(COMPUTATION),
        constraint: to_ticks(CONSTRAINT),
        preemptible: 1,
    };
    let result = unsafe {
        thread_policy_set(
            libc::pthread_mach_thread_np(libc::pthread_self()),
            THREAD_TIME_CONSTRAINT_POLICY,
            (&raw mut policy).cast(),
            THREAD_TIME_CONSTRAINT_POLICY_COUNT,
        )
    };
    if result != KERN_SUCCESS {
        tracing::debug!("Timer hint thread kept default scheduling: kern_return {result}");
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn request_precise_wakeups() {
    use std::io;

    if unsafe { libc::prctl(libc::PR_SET_TIMERSLACK, libc::c_ulong::from(1_u8)) } != 0 {
        tracing::debug!(
            "Timer hint thread kept default timer slack: {}",
            io::Error::last_os_error()
        );
    }
}

#[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
fn request_precise_wakeups() {}

fn run(shared: &Shared) {
    request_precise_wakeups();
    let mut state = shared.lock();
    loop {
        if state.shutdown {
            return;
        }
        let Some(&Reverse(next)) = state.deadlines.peek() else {
            state = shared.wait(state, None);
            continue;
        };
        let now = Instant::now();
        if now < next {
            state = shared.wait(state, Some(wait_step(next - now)));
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
        let delay = Duration::from_millis(5);
        let mut fastest = Duration::MAX;

        for round in 1..=5 {
            let start = Instant::now();
            hints.hint(delay);
            while counter.0.load(Ordering::SeqCst) < round {
                assert!(start.elapsed() < Duration::from_secs(2), "waker never fired");
                thread::yield_now();
            }
            let elapsed = start.elapsed();
            assert!(elapsed >= delay, "woke early after {elapsed:?}");
            fastest = fastest.min(elapsed);
        }
        assert!(fastest < delay * 2, "fastest wake took {fastest:?} for a {delay:?} hint");
    }
}
