use std::{
    future::Future,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

use component_ops::{build_invalidate_script, invalidate_script_name, load_component_code};
use futures::future::join_all;
use tokio::time;

use super::{
    super::{component_ops, interface::JsRuntimeInterface},
    JsRuntimePool,
    journal::SetupStep,
};
use crate::error::RariError;

type DynRuntime = Arc<dyn JsRuntimeInterface>;

pub(super) struct BroadcastOutcome {
    succeeded: usize,
    /// Slots where the operation itself failed.
    failed: Vec<usize>,
    result: Result<(), RariError>,
}

fn default_slot_error(idx: usize, err: &RariError) -> String {
    format!("runtime[{idx}]: {err}")
}

fn default_aggregate_error(label: &str, total: usize, errors: &[String]) -> RariError {
    RariError::js_runtime(format!(
        "{label} on {} of {total} runtimes: {}",
        errors.len(),
        errors.join("; ")
    ))
}

impl JsRuntimePool {
    pub(super) async fn record_broadcast(
        &self,
        step: SetupStep,
        broadcast: impl Future<Output = BroadcastOutcome>,
    ) -> Result<(), RariError> {
        self.probe_and_heal().await;
        let Some(journal) = self.journal.get() else {
            return broadcast.await.result;
        };
        let _membership = journal.membership.read().await;
        let outcome = broadcast.await;
        if outcome.succeeded > 0 {
            journal.record(step);
            for idx in outcome.failed {
                self.mark_needs_rebuild(idx);
            }
        }
        outcome.result
    }

    async fn broadcast_to_healthy<F, Fut, T, FormatError, MakeAggregateError>(
        &self,
        format_error: FormatError,
        make_aggregate_error: MakeAggregateError,
        op: F,
    ) -> BroadcastOutcome
    where
        F: Fn(usize, DynRuntime) -> Fut,
        Fut: Future<Output = Result<T, RariError>>,
        FormatError: Fn(usize, &RariError) -> String,
        MakeAggregateError: FnOnce(usize, &[String]) -> RariError,
    {
        let healthy_snapshot: Vec<bool> = {
            let mut broadcasts = self.broadcasts.lock();
            *broadcasts += 1;
            self.healthy.iter().map(|h| h.load(Ordering::Acquire)).collect()
        };
        let timeout_ms = self.timeout_ms;

        let mut slot_futs = Vec::new();
        for (idx, healthy) in healthy_snapshot.iter().enumerate() {
            if !healthy {
                continue;
            }
            let Some(runtime) = self.runtime_at(idx) else {
                continue;
            };
            let pool = self;
            let expected = Arc::clone(&runtime);
            let fut = op(idx, runtime);
            slot_futs.push(async move {
                let _lease = match pool.acquire_slot_lease_for_broadcast(idx, &expected).await {
                    Ok(guard) => guard,
                    Err(e) => return Err((idx, e, false)),
                };
                match time::timeout(Duration::from_millis(timeout_ms), fut).await {
                    Ok(Ok(_)) => Ok(()),
                    Ok(Err(e)) => {
                        pool.mark_unhealthy_if_runtime_matches(idx, &expected);
                        Err((idx, e, true))
                    }
                    Err(_) => {
                        pool.mark_unhealthy_if_runtime_matches(idx, &expected);
                        let error = RariError::timeout(format!("timed out after {timeout_ms} ms"));
                        Err((idx, error, true))
                    }
                }
            });
        }

        let executed = slot_futs.len();
        if executed == 0 {
            return BroadcastOutcome {
                succeeded: 0,
                failed: Vec::new(),
                result: Err(RariError::js_runtime(
                    "No healthy JS runtime available in pool".to_string(),
                )),
            };
        }

        let mut errors: Vec<String> = Vec::new();
        let mut failed = Vec::new();
        for result in join_all(slot_futs).await {
            match result {
                Ok(()) => {}
                Err((idx, e, ran)) => {
                    errors.push(format_error(idx, &e));
                    if ran {
                        failed.push(idx);
                    }
                }
            }
        }

        BroadcastOutcome {
            succeeded: executed - errors.len(),
            failed,
            result: if errors.is_empty() {
                Ok(())
            } else {
                Err(make_aggregate_error(executed, &errors))
            },
        }
    }

    pub async fn invalidate_component_all(&self, component_id: &str) -> Result<(), RariError> {
        let script = build_invalidate_script(component_id);
        let script_name = invalidate_script_name(component_id);
        let component_id_msg = component_id.to_string();
        self.probe_and_heal().await;
        self.broadcast_to_healthy(
            default_slot_error,
            |total, errors: &[String]| {
                default_aggregate_error(
                    &format!("Failed to invalidate component {component_id_msg}"),
                    total,
                    errors,
                )
            },
            |_idx, runtime: DynRuntime| {
                let script_name_local = script_name.clone();
                let script_local = script.clone();
                async move { runtime.execute_script(script_name_local, script_local).await }
            },
        )
        .await
        .result
    }

    pub async fn load_component_code_all(
        &self,
        component_id: &str,
        code: &str,
    ) -> Result<(), RariError> {
        let component_id_msg = component_id.to_string();
        let component_id_op = component_id.to_string();
        let code = code.to_string();
        let step = SetupStep::LoadComponent { id: component_id.into(), code: code.as_str().into() };
        let broadcast = self.broadcast_to_healthy(
            default_slot_error,
            |total, errors: &[String]| {
                default_aggregate_error(
                    &format!("Failed to load component code for {component_id_msg}"),
                    total,
                    errors,
                )
            },
            |_idx, runtime: DynRuntime| {
                let component_id_local = component_id_op.clone();
                let code_local = code.clone();
                async move {
                    load_component_code(runtime.as_ref(), &component_id_local, &code_local).await
                }
            },
        );
        self.record_broadcast(step, broadcast).await
    }

    /// Like [`Self::broadcast_script`], for a script that new isolates don't need.
    pub async fn broadcast_transient_script(
        &self,
        script_name: &str,
        script_code: &str,
    ) -> Result<(), RariError> {
        let name = script_name.to_string();
        let code = script_code.to_string();
        self.probe_and_heal().await;
        self.broadcast_to_healthy(
            default_slot_error,
            |total, errors: &[String]| {
                default_aggregate_error(
                    &format!("Failed to broadcast script {script_name}"),
                    total,
                    errors,
                )
            },
            |_idx, runtime: DynRuntime| runtime.execute_script(name.clone(), code.clone()),
        )
        .await
        .result
    }

    pub async fn broadcast_script(
        &self,
        script_name: &str,
        script_code: &str,
    ) -> Result<(), RariError> {
        let script_name_msg = script_name.to_string();
        let script_name_op = script_name.to_string();
        let script_code = script_code.to_string();
        let step =
            SetupStep::Script { name: script_name.into(), code: script_code.as_str().into() };
        let broadcast = self.broadcast_to_healthy(
            default_slot_error,
            |total, errors: &[String]| {
                default_aggregate_error(
                    &format!("Failed to broadcast script {script_name_msg}"),
                    total,
                    errors,
                )
            },
            |_idx, runtime: DynRuntime| {
                let name_local = script_name_op.clone();
                let code_local = script_code.clone();
                async move { runtime.execute_script(name_local, code_local).await }
            },
        );
        self.record_broadcast(step, broadcast).await
    }

    pub async fn broadcast_add_module_to_loader(
        &self,
        specifier: &str,
        code: &str,
    ) -> Result<(), RariError> {
        let specifier = specifier.to_string();
        let code = code.to_string();
        let step = SetupStep::AddModule {
            specifier: specifier.as_str().into(),
            code: code.as_str().into(),
        };
        let broadcast = self.broadcast_to_healthy(
            default_slot_error,
            |total, errors: &[String]| {
                default_aggregate_error("Failed to broadcast add_module_to_loader", total, errors)
            },
            |_idx, runtime: DynRuntime| {
                let specifier_local = specifier.clone();
                let code_local = code.clone();
                async move { runtime.add_module_to_loader(&specifier_local, code_local).await }
            },
        );
        self.record_broadcast(step, broadcast).await
    }

    pub async fn broadcast_load_and_evaluate_module(
        &self,
        specifier: &str,
    ) -> Result<(), RariError> {
        let specifier = specifier.to_string();
        let step = SetupStep::EvaluateModule { specifier: specifier.as_str().into() };
        let broadcast = self.broadcast_to_healthy(
            |_idx, err: &RariError| err.to_string(),
            |total, errors: &[String]| {
                RariError::js_runtime(format!(
                    "Failed to broadcast load+evaluate module {specifier} on {} of {total} runtimes: {}",
                    errors.len(),
                    errors.join("; ")
                ))
            },
            |idx, runtime: DynRuntime| {
                let specifier_local = specifier.clone();
                async move {
                    let module_id = runtime.load_es_module(&specifier_local).await.map_err(|e| {
                        RariError::js_execution(format!("runtime[{idx}].load_es_module: {e}"))
                    })?;
                    runtime.evaluate_module(module_id).await.map_err(|e| {
                        RariError::js_execution(format!("runtime[{idx}].evaluate_module: {e}"))
                    })
                }
            },
        );
        self.record_broadcast(step, broadcast).await
    }

    pub async fn broadcast_clear_module_loader_caches(
        &self,
        component_id: &str,
    ) -> Result<(), RariError> {
        let component_id_msg = component_id.to_string();
        let component_id_op = component_id.to_string();
        self.probe_and_heal().await;
        self.broadcast_to_healthy(
            default_slot_error,
            |total, errors: &[String]| {
                default_aggregate_error(
                    &format!(
                        "Failed to broadcast clear_module_loader_caches for {component_id_msg}"
                    ),
                    total,
                    errors,
                )
            },
            |_idx, runtime: DynRuntime| {
                let component_id_local = component_id_op.clone();
                async move { runtime.clear_module_loader_caches(&component_id_local).await }
            },
        )
        .await
        .result
    }
}
