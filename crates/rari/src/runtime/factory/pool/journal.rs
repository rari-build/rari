use std::{future::Future, sync::Arc, time::Duration};

use parking_lot::Mutex;
use tokio::{sync::RwLock as AsyncRwLock, time};

use super::super::{component_ops::load_component_code, interface::JsRuntimeInterface};
use crate::error::RariError;

#[derive(Clone, PartialEq, Eq)]
pub(super) enum SetupStep {
    Script { name: Arc<str>, code: Arc<str> },
    AddModule { specifier: Arc<str>, code: Arc<str> },
    EvaluateModule { specifier: Arc<str> },
    LoadComponent { id: Arc<str>, code: Arc<str> },
}

impl SetupStep {
    /// API routes broadcast their module on every request. A script can do anything, so it is
    /// never skipped.
    fn changes_nothing_after(&self, steps: &[Self]) -> bool {
        let mut earlier = steps.iter().rev();
        match self {
            Self::Script { .. } => false,
            Self::AddModule { specifier, .. } => earlier
                .find(|step| matches!(step, Self::AddModule { specifier: s, .. } if s == specifier))
                .is_some_and(|step| step == self),
            Self::EvaluateModule { .. } => earlier
                .take_while(|step| !matches!(step, Self::AddModule { .. }))
                .any(|step| step == self),
            Self::LoadComponent { id, .. } => earlier
                .find(|step| matches!(step, Self::LoadComponent { id: i, .. } if i == id))
                .is_some_and(|step| step == self),
        }
    }

    async fn apply(&self, runtime: &dyn JsRuntimeInterface) -> Result<(), RariError> {
        match self {
            Self::Script { name, code } => {
                runtime.execute_script(name.to_string(), code.to_string()).await.map(|_| ())
            }
            Self::AddModule { specifier, code } => {
                runtime.add_module_to_loader(specifier, code.to_string()).await
            }
            Self::EvaluateModule { specifier } => {
                let module_id = runtime.load_es_module(specifier).await?;
                runtime.evaluate_module(module_id).await.map(|_| ())
            }
            Self::LoadComponent { id, code } => load_component_code(runtime, id, code).await,
        }
    }
}

async fn within<T>(limit: Duration, work: impl Future<Output = T>) -> Result<T, RariError> {
    time::timeout(limit, work).await.map_err(|_| {
        RariError::timeout(format!(
            "Setting up a JS runtime timed out after {} ms",
            limit.as_millis()
        ))
    })
}

/// Everything broadcast to the pool, so a fresh isolate can be brought to the same state.
#[derive(Default)]
pub(super) struct SetupJournal {
    steps: Mutex<Vec<SetupStep>>,
    /// Broadcasts hold it for reading. An isolate joins the pool while holding it for writing,
    /// so it can't miss a broadcast that is still running.
    pub(super) membership: AsyncRwLock<()>,
}

impl SetupJournal {
    pub(super) fn record(&self, step: SetupStep) {
        let mut steps = self.steps.lock();
        if !step.changes_nothing_after(&steps) {
            steps.push(step);
        }
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.steps.lock().len()
    }

    fn steps_from(&self, start: usize) -> Vec<SetupStep> {
        self.steps.lock().get(start..).map(<[SetupStep]>::to_vec).unwrap_or_default()
    }

    async fn replay_from(
        &self,
        start: usize,
        runtime: &dyn JsRuntimeInterface,
        step_timeout: Duration,
    ) -> Result<usize, RariError> {
        let steps = self.steps_from(start);
        for step in &steps {
            within(step_timeout, step.apply(runtime)).await??;
        }
        Ok(start + steps.len())
    }

    /// Replays every step on `runtime`, then runs `join` before any other broadcast can start.
    /// Each step gets `step_timeout`, like it had when it was broadcast.
    pub(super) async fn catch_up(
        &self,
        runtime: &dyn JsRuntimeInterface,
        step_timeout: Duration,
        join: impl FnOnce(),
    ) -> Result<(), RariError> {
        let replayed = self.replay_from(0, runtime, step_timeout).await?;
        let _membership = within(step_timeout, self.membership.write()).await?;
        self.replay_from(replayed, runtime, step_timeout).await?;
        join();
        Ok(())
    }
}
