use std::{
    future::poll_fn,
    sync::Arc,
    task::{Context, Poll},
    time::{Duration, Instant},
};

use deno_core::{JsRuntime, PollEventLoopOptions, v8};
use serde_json::Value;
use tokio::sync::{mpsc::error::TrySendError, oneshot};

use crate::{
    error::RariError,
    runtime::{
        factory::{
            interface::{ChunkSender, RequestStream},
            utils::{
                constants::{create_graceful_error, is_runtime_restart_needed},
                v8::{classify_event_loop_error, set_stream_id_globals, v8_to_json},
            },
        },
        ops::{RequestContextStore, StreamOpState},
        timer_hints::register_event_loop_waker,
    },
    server::middleware::request_context::RequestContext,
    with_scope,
};

const REQUEST_ID_GLOBAL: &str = "~rari_script_request_id";

pub(super) struct PendingRequestScript {
    promise: v8::Global<v8::Value>,
    request_id: String,
    owns_context: bool,
    stream_sender_id: Option<String>,
    result_tx: Option<oneshot::Sender<Result<Value, RariError>>>,
    start: Instant,
    timeout: Option<Duration>,
}

impl PendingRequestScript {
    pub(super) fn deadline(&self) -> Option<Instant> {
        self.timeout.map(|timeout| self.start + timeout)
    }
}

fn wrap_in_request(script_code: &str) -> String {
    format!(
        "(() => {{ const rari = globalThis['~rari']; \
         const requestId = globalThis['{REQUEST_ID_GLOBAL}']; \
         delete globalThis['{REQUEST_ID_GLOBAL}']; \
         return rari.runInRequest(requestId, () => ({script_code})); }})()"
    )
}

fn register_context(js_runtime: &JsRuntime, request_context: Arc<RequestContext>) -> bool {
    let op_state = js_runtime.op_state();
    let mut borrowed = op_state.borrow_mut();
    if let Some(store) = borrowed.try_borrow_mut::<RequestContextStore>() {
        if store.get(request_context.request_id()).is_some() {
            return false;
        }
        store.insert(request_context);
    } else {
        let mut store = RequestContextStore::default();
        store.insert(request_context);
        borrowed.put(store);
    }
    true
}

fn register_stream_sender(js_runtime: &JsRuntime, stream_id: &str, sender: ChunkSender) -> bool {
    let op_state = js_runtime.op_state();
    let mut borrowed = op_state.borrow_mut();
    let Some(stream_state) = borrowed.try_borrow_mut::<StreamOpState>() else {
        return false;
    };
    stream_state.register_sender(stream_id.to_string(), sender);
    true
}

fn release_stream_sender(
    js_runtime: &JsRuntime,
    stream_id: Option<&str>,
    failure: Option<RariError>,
) {
    let Some(stream_id) = stream_id else {
        return;
    };
    let sender = js_runtime
        .op_state()
        .borrow_mut()
        .try_borrow_mut::<StreamOpState>()
        .and_then(|stream_state| stream_state.take_sender(stream_id));
    let (Some(sender), Some(failure)) = (sender, failure) else {
        return;
    };
    if let Err(TrySendError::Full(failure)) = sender.try_send(Err(failure)) {
        tokio::spawn(async move {
            let _ = sender.send(failure).await;
        });
    }
}

fn unregister_context(js_runtime: &JsRuntime, request_id: &str) {
    let op_state = js_runtime.op_state();
    let mut borrowed = op_state.borrow_mut();
    if let Some(store) = borrowed.try_borrow_mut::<RequestContextStore>() {
        store.remove(request_id);
    }
}

fn set_request_id_global(js_runtime: &mut JsRuntime, request_id: &str) -> Result<(), RariError> {
    with_scope!(js_runtime, |scope| {
        let global = scope.get_current_context().global(scope);
        let key = v8::String::new(scope, REQUEST_ID_GLOBAL)
            .ok_or_else(|| RariError::internal("Failed to create V8 string".to_string()))?;
        let value = v8::String::new(scope, request_id)
            .ok_or_else(|| RariError::internal("Failed to create V8 string".to_string()))?;
        global.set(scope, key.into(), value.into());
        Ok(())
    })
}

pub(super) fn start_request_script(
    js_runtime: &mut JsRuntime,
    script_name: &str,
    script_code: &str,
    request_context: Arc<RequestContext>,
    stream: Option<RequestStream>,
    timeout: Option<Duration>,
    result_tx: oneshot::Sender<Result<Value, RariError>>,
) -> Result<Option<PendingRequestScript>, RariError> {
    let request_id = request_context.request_id().to_string();
    let owns_context = register_context(js_runtime, request_context);
    let stream_id = stream.as_ref().map(|stream| stream.id.clone());
    let stream_sender_id =
        match stream.and_then(|stream| stream.chunk_sender.map(|s| (stream.id, s))) {
            Some((id, sender)) => register_stream_sender(js_runtime, &id, sender).then_some(id),
            None => None,
        };
    let release = |js_runtime: &JsRuntime| {
        if owns_context {
            unregister_context(js_runtime, &request_id);
        }
        release_stream_sender(js_runtime, stream_sender_id.as_deref(), None);
    };

    let globals =
        set_request_id_global(js_runtime, &request_id).and_then(|()| match stream_id.as_deref() {
            Some(stream_id) => set_stream_id_globals(js_runtime, stream_id, Some(&request_id)),
            None => Ok(()),
        });
    if let Err(e) = globals {
        release(js_runtime);
        let _ = result_tx.send(Err(e));
        return Ok(None);
    }

    let started = js_runtime
        .execute_script(script_name.to_string(), wrap_in_request(script_code))
        .map_err(|e| RariError::js_execution(format!("Failed to run '{script_name}': {e}")));

    let value = match started {
        Ok(value) => value,
        Err(e) => {
            release(js_runtime);
            if is_runtime_restart_needed(&e) {
                let _ = result_tx.send(Err(create_graceful_error()));
                return Err(RariError::internal("Runtime restart needed".to_string()));
            }
            let _ = result_tx.send(Err(e));
            return Ok(None);
        }
    };

    let is_promise = with_scope!(js_runtime, |scope| v8::Local::new(scope, &value).is_promise());
    if is_promise {
        return Ok(Some(PendingRequestScript {
            promise: value,
            request_id,
            owns_context,
            stream_sender_id,
            result_tx: Some(result_tx),
            start: Instant::now(),
            timeout,
        }));
    }

    let result = with_scope!(js_runtime, |scope| {
        let local = v8::Local::new(scope, &value);
        v8_to_json(scope, local)
    });
    release(js_runtime);
    let _ = result_tx.send(result);
    Ok(None)
}

enum Settled {
    Fulfilled(Result<Value, RariError>),
    Rejected(String),
}

fn settled_state(js_runtime: &mut JsRuntime, script: &PendingRequestScript) -> Option<Settled> {
    with_scope!(js_runtime, |scope| {
        let local = v8::Local::new(scope, &script.promise);
        let promise = v8::Local::<v8::Promise>::try_from(local).ok()?;
        match promise.state() {
            v8::PromiseState::Pending => None,
            v8::PromiseState::Fulfilled => {
                let value = promise.result(scope);
                Some(Settled::Fulfilled(v8_to_json(scope, value)))
            }
            v8::PromiseState::Rejected => {
                let reason = promise.result(scope);
                let stack = reason.to_object(scope).and_then(|object| {
                    let key = v8::String::new(scope, "stack")?;
                    object.get(scope, key.into()).filter(|stack| stack.is_string())
                });
                Some(Settled::Rejected(stack.unwrap_or(reason).to_rust_string_lossy(scope)))
            }
        }
    })
}

fn is_settled(js_runtime: &mut JsRuntime, script: &PendingRequestScript) -> bool {
    with_scope!(js_runtime, |scope| {
        let local = v8::Local::new(scope, &script.promise);
        v8::Local::<v8::Promise>::try_from(local)
            .map_or(true, |promise| promise.state() != v8::PromiseState::Pending)
    })
}

pub(super) fn check_pending_request_scripts(
    js_runtime: &mut JsRuntime,
    pending: &mut Vec<PendingRequestScript>,
) {
    pending.retain_mut(|script| {
        let outcome = match settled_state(js_runtime, script) {
            Some(Settled::Fulfilled(result)) => result,
            Some(Settled::Rejected(message)) => Err(RariError::js_execution(message)),
            None => match script.timeout {
                Some(timeout) if script.start.elapsed() >= timeout => Err(RariError::timeout(
                    format!("Request script timed out after {} ms", timeout.as_millis()),
                )),
                _ => return true,
            },
        };
        if script.owns_context {
            unregister_context(js_runtime, &script.request_id);
        }
        release_stream_sender(
            js_runtime,
            script.stream_sender_id.as_deref(),
            outcome.as_ref().err().cloned(),
        );
        if let Some(tx) = script.result_tx.take()
            && tx.send(outcome).is_err()
        {
            discard_request_results(js_runtime, &script.request_id);
        }
        false
    });
}

fn discard_request_results(js_runtime: &mut JsRuntime, request_id: &str) {
    let Ok(request_id) = serde_json::to_string(request_id) else {
        return;
    };
    let _ = js_runtime.execute_script(
        "discard_request_results",
        format!("globalThis['~rari']?.discardActionResult?.({request_id})"),
    );
}

pub(super) fn fail_pending_request_scripts(
    js_runtime: &JsRuntime,
    pending: &mut Vec<PendingRequestScript>,
) {
    for mut script in pending.drain(..) {
        if script.owns_context {
            unregister_context(js_runtime, &script.request_id);
        }
        release_stream_sender(
            js_runtime,
            script.stream_sender_id.as_deref(),
            Some(create_graceful_error()),
        );
        if let Some(tx) = script.result_tx.take() {
            let _ = tx.send(Err(create_graceful_error()));
        }
    }
}

pub(super) async fn pump_until_idle_or_settled(
    js_runtime: &mut JsRuntime,
    pending: &[PendingRequestScript],
    context: &str,
) -> Result<bool, RariError> {
    poll_fn(|cx| {
        register_event_loop_waker(&js_runtime.op_state().borrow(), cx.waker());
        poll_pending_or_settled(js_runtime, pending, context, cx)
    })
    .await
}

pub(super) async fn wait_for_event_loop_work(
    js_runtime: &mut JsRuntime,
    pending: &[PendingRequestScript],
    context: &str,
) -> Result<(), RariError> {
    let mut woken = false;
    poll_fn(|cx| {
        register_event_loop_waker(&js_runtime.op_state().borrow(), cx.waker());
        let polled = js_runtime.poll_event_loop(cx, PollEventLoopOptions::default());
        if let Poll::Ready(Err(e)) = polled {
            return Poll::Ready(classify_event_loop_error(&e, context));
        }
        if woken || pending.iter().any(|script| is_settled(js_runtime, script)) {
            return Poll::Ready(Ok(()));
        }
        woken = true;
        Poll::Pending
    })
    .await
}

fn poll_pending_or_settled(
    js_runtime: &mut JsRuntime,
    pending: &[PendingRequestScript],
    context: &str,
    cx: &mut Context<'_>,
) -> Poll<Result<bool, RariError>> {
    match js_runtime.poll_event_loop(cx, PollEventLoopOptions::default()) {
        Poll::Ready(Ok(())) => Poll::Ready(Ok(true)),
        Poll::Ready(Err(e)) => Poll::Ready(classify_event_loop_error(&e, context).map(|()| true)),
        Poll::Pending => {
            if pending.iter().any(|script| is_settled(js_runtime, script)) {
                Poll::Ready(Ok(false))
            } else {
                Poll::Pending
            }
        }
    }
}
