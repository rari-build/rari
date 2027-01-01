use std::sync::Arc;

use serde_json::Value;
use tokio::{
    sync::OwnedMutexGuard,
    time::{self, Duration},
};

use super::{super::interface::JsRuntimeInterface, JsRuntimePool, adaptive::WorkLease};
use crate::{error::RariError, server::middleware::request_context::RequestContext};

/// Holds a pool slot lease with request context installed for multi-step work.
///
/// Call [`Self::release`] when finished. If dropped without release, a spawned task
/// clears the context and keeps the slot leased until it is done.
pub struct LeasedRequestRuntime {
    pool: Arc<JsRuntimePool>,
    idx: usize,
    runtime: Arc<dyn JsRuntimeInterface>,
    ctx: Arc<RequestContext>,
    lease: Option<WorkLease<OwnedMutexGuard<()>>>,
    timeout_ms: u64,
}

async fn clear_context_or_quarantine(
    pool: &JsRuntimePool,
    idx: usize,
    runtime: &Arc<dyn JsRuntimeInterface>,
    ctx: Arc<RequestContext>,
    timeout_ms: u64,
) -> Result<(), RariError> {
    let cleanup = time::timeout(
        Duration::from_millis(timeout_ms),
        runtime.clear_request_context_if_matches(ctx),
    )
    .await
    .unwrap_or_else(|_| {
        Err(RariError::timeout(format!("clear_request_context timed out after {timeout_ms} ms")))
    });
    if cleanup.is_err() {
        pool.quarantine_if_runtime_matches(idx, runtime);
    }
    cleanup
}

impl LeasedRequestRuntime {
    pub fn runtime(&self) -> &Arc<dyn JsRuntimeInterface> {
        &self.runtime
    }

    pub fn request_context(&self) -> &Arc<RequestContext> {
        &self.ctx
    }

    pub async fn execute_script(
        &self,
        script_name: String,
        script_code: String,
    ) -> Result<Value, RariError> {
        match time::timeout(
            Duration::from_millis(self.timeout_ms),
            self.runtime.execute_script(script_name, script_code),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => {
                self.pool.mark_unhealthy_if_runtime_matches(self.idx, &self.runtime);
                Err(RariError::timeout(format!(
                    "execute_script timed out after {} ms",
                    self.timeout_ms
                )))
            }
        }
    }

    pub async fn release(mut self) -> Result<(), RariError> {
        let result = clear_context_or_quarantine(
            &self.pool,
            self.idx,
            &self.runtime,
            Arc::clone(&self.ctx),
            self.timeout_ms,
        )
        .await;
        self.lease = None;
        result
    }
}

impl Drop for LeasedRequestRuntime {
    fn drop(&mut self) {
        let Some(lease) = self.lease.take() else {
            return;
        };
        let pool = Arc::clone(&self.pool);
        let idx = self.idx;
        let runtime = Arc::clone(&self.runtime);
        let ctx = Arc::clone(&self.ctx);
        let timeout_ms = self.timeout_ms;
        tokio::spawn(async move {
            let _lease = lease;
            if let Err(error) =
                clear_context_or_quarantine(&pool, idx, &runtime, ctx, timeout_ms).await
            {
                tracing::error!("Failed to clear request context of a dropped lease: {error}");
            }
        });
    }
}

impl JsRuntimePool {
    pub async fn acquire_request_runtime(
        self: &Arc<Self>,
        ctx: Arc<RequestContext>,
    ) -> Result<LeasedRequestRuntime, RariError> {
        self.probe_and_heal().await;
        let handle = self.pick_runtime().await?;
        let idx = handle.idx();
        let runtime = Arc::clone(handle.runtime());
        let lease = self.acquire_owned_slot_lease_for_execute(idx, &runtime, Some(&ctx)).await?;
        self.lease_request_runtime(idx, runtime, ctx, lease).await
    }

    pub async fn acquire_request_runtime_on(
        self: &Arc<Self>,
        idx: usize,
        runtime: Arc<dyn JsRuntimeInterface>,
        ctx: Arc<RequestContext>,
    ) -> Result<LeasedRequestRuntime, RariError> {
        let lease = self.acquire_owned_slot_lease(idx, Some(&ctx)).await?;
        self.lease_request_runtime(idx, runtime, ctx, lease).await
    }

    async fn lease_request_runtime(
        self: &Arc<Self>,
        idx: usize,
        runtime: Arc<dyn JsRuntimeInterface>,
        ctx: Arc<RequestContext>,
        lease: WorkLease<OwnedMutexGuard<()>>,
    ) -> Result<LeasedRequestRuntime, RariError> {
        match time::timeout(
            Duration::from_millis(self.timeout_ms),
            runtime.set_request_context(Arc::clone(&ctx)),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(e),
            Err(_) => {
                self.quarantine_if_runtime_matches(idx, &runtime);
                return Err(RariError::timeout(format!(
                    "set_request_context timed out after {} ms",
                    self.timeout_ms
                )));
            }
        }

        Ok(LeasedRequestRuntime {
            pool: Arc::clone(self),
            idx,
            runtime,
            ctx,
            lease: Some(lease),
            timeout_ms: self.timeout_ms,
        })
    }
}
