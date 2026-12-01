#![expect(
    clippy::unnecessary_wraps,
    reason = "V8 utility functions return Result for API consistency with error-handling variants"
)]

use std::{panic, time::Duration};

use deno_core::{
    JsRuntime, PollEventLoopOptions,
    error::{CoreError, CoreErrorKind},
    serde_v8, v8,
};
use serde_json::Value;
use tokio::time;

use crate::error::RariError;

#[macro_export]
macro_rules! with_scope {
    ($runtime:expr, |$scope:ident| $body:expr) => {{
        use deno_core::v8;
        let context = $runtime.main_context();
        v8::scope_with_context!($scope, $runtime.v8_isolate(), context);
        $body
    }};
}

pub fn get_module_namespace_as_json(
    runtime: &mut JsRuntime,
    module_id: deno_core::ModuleId,
) -> Result<Value, RariError> {
    match runtime.get_module_namespace(module_id) {
        Ok(namespace) => {
            let context = runtime.main_context();
            v8::scope_with_context!(scope, runtime.v8_isolate(), context);
            let local_namespace = v8::Local::new(scope, namespace);
            let local_value: v8::Local<v8::Value> = local_namespace.into();
            v8_to_json(scope, local_value)
        }
        Err(e) => Err(RariError::js_execution(format!("Failed to get module namespace: {e}"))),
    }
}

pub async fn run_event_loop_with_error_handling(
    runtime: &mut JsRuntime,
    context: &str,
) -> Result<(), RariError> {
    match runtime.run_event_loop(PollEventLoopOptions::default()).await {
        Ok(()) => Ok(()),
        Err(e) => classify_event_loop_error(&e, context),
    }
}

pub fn classify_event_loop_error(error: &CoreError, context: &str) -> Result<(), RariError> {
    let error_str = error.to_string();

    if error_str.contains("Illegal invocation") && error_str.contains("dispatchEvent") {
        return Ok(());
    }

    if error_str.contains("assertion") || error_str.contains("panicked") {
        Err(RariError::js_runtime(format!("Critical runtime error in {context}: {error_str}")))
    } else {
        Err(RariError::js_execution(format!("Event loop error in {context}: {error_str}")))
    }
}

fn extract_promise_metadata<'s>(
    scope: &v8::PinScope<'s, '_>,
    value: v8::Local<'s, v8::Value>,
) -> Option<Value> {
    if !is_promise(value) {
        return None;
    }

    let mut metadata = serde_json::Map::new();
    metadata.insert("type".to_string(), serde_json::Value::String("Promise".to_string()));

    if let Ok(obj) = v8::Local::<v8::Object>::try_from(value)
        && let Some(promise_key) = v8::String::new(scope, "promiseId")
        && let Some(promise_val) = obj.get(scope, promise_key.into())
        && let Some(promise_str) = promise_val.to_string(scope)
    {
        let promise_id = promise_str.to_rust_string_lossy(scope.as_ref());
        metadata.insert("promiseId".to_string(), serde_json::Value::String(promise_id));
    }

    metadata.insert(
        "message".to_string(),
        serde_json::Value::String(
            "Promise object cannot be fully serialized, use metadata instead".to_string(),
        ),
    );

    Some(serde_json::Value::Object(metadata))
}

fn deserialize_composition_result<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    value: v8::Local<'s, v8::Value>,
) -> Result<Value, RariError> {
    if is_promise(value)
        && let Some(metadata) = extract_promise_metadata(scope, value)
    {
        return Ok(metadata);
    }

    match panic::catch_unwind(panic::AssertUnwindSafe(|| serde_v8::from_v8(scope, value))) {
        Ok(Ok(json_value)) => Ok(json_value),
        Ok(Err(err)) => {
            let v8_type_str = value.type_of(scope).to_rust_string_lossy(scope.as_ref());
            let err_str = err.to_string();
            tracing::error!("Serialization error for V8 type '{}': {}", v8_type_str, err);

            if (err_str.contains("Promise") || err_str.contains("promise"))
                && let Some(metadata) = extract_promise_metadata(scope, value)
            {
                return Ok(metadata);
            }

            extract_composition_result_manually(scope, value, &err)
        }
        Err(_panic) => {
            let v8_type_str = value.type_of(scope).to_rust_string_lossy(scope.as_ref());
            tracing::error!(
                "V8 serialization panicked for type '{}', attempting manual extraction",
                v8_type_str
            );

            if let Some(metadata) = extract_promise_metadata(scope, value) {
                return Ok(metadata);
            }

            extract_composition_result_manually_from_panic(scope, value)
        }
    }
}

fn extract_composition_result_manually<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    value: v8::Local<'s, v8::Value>,
    original_error: &serde_v8::Error,
) -> Result<Value, RariError> {
    let try_json_stringify =
        |scope: &mut v8::PinScope, value: v8::Local<v8::Value>| -> Option<Value> {
            let context = scope.get_current_context();
            let global = context.global(scope);
            let json_key = v8::String::new(scope, "JSON")?;
            let json_obj = global.get(scope, json_key.into())?.to_object(scope)?;
            let stringify_key = v8::String::new(scope, "stringify")?;
            let stringify_value = json_obj.get(scope, stringify_key.into())?;
            let stringify_fn = stringify_value.to_object(scope)?.cast::<v8::Function>();

            let args = [value];
            let result = stringify_fn.call(scope, json_obj.into(), &args)?;
            let json_string = result.to_string(scope)?.to_rust_string_lossy(scope.as_ref());

            serde_json::from_str(&json_string).ok()
        };

    if let Some(json_value) = try_json_stringify(scope, value) {
        return Ok(json_value);
    }

    let v8_type_str = value.type_of(scope).to_rust_string_lossy(scope.as_ref());
    let detailed_err_msg = format!(
        "Failed to convert V8 value of type '{}' to JSON: {}. V8 value details: {}",
        v8_type_str,
        original_error,
        value
            .to_detail_string(scope)
            .map(|s| s.to_rust_string_lossy(scope.as_ref()))
            .unwrap_or_else(|| "<unable to get detailed string for V8 value>".to_string())
    );

    tracing::error!("Serialization error: {}", detailed_err_msg);
    Err(RariError::js_execution(detailed_err_msg))
}

fn extract_composition_result_manually_from_panic<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    value: v8::Local<'s, v8::Value>,
) -> Result<Value, RariError> {
    let try_json_stringify =
        |scope: &mut v8::PinScope, value: v8::Local<v8::Value>| -> Option<Value> {
            let context = scope.get_current_context();
            let global = context.global(scope);
            let json_key = v8::String::new(scope, "JSON")?;
            let json_obj = global.get(scope, json_key.into())?.to_object(scope)?;
            let stringify_key = v8::String::new(scope, "stringify")?;
            let stringify_value = json_obj.get(scope, stringify_key.into())?;
            let stringify_fn = stringify_value.to_object(scope)?.cast::<v8::Function>();

            let args = [value];
            let result = stringify_fn.call(scope, json_obj.into(), &args)?;
            let json_string = result.to_string(scope)?.to_rust_string_lossy(scope.as_ref());

            serde_json::from_str(&json_string).ok()
        };

    if let Some(json_value) = try_json_stringify(scope, value) {
        return Ok(json_value);
    }

    let v8_type_str = value.type_of(scope).to_rust_string_lossy(scope.as_ref());
    let fallback_msg = format!(
        "V8 serialization panicked for type '{}', using fallback. V8 value details: {}",
        v8_type_str,
        value
            .to_detail_string(scope)
            .map(|s| s.to_rust_string_lossy(scope.as_ref()))
            .unwrap_or_else(|| "<unable to get detailed string for V8 value>".to_string())
    );

    let mut error_obj = serde_json::Map::new();
    error_obj.insert(
        "error".to_string(),
        serde_json::Value::String("V8 value could not be serialized".to_string()),
    );
    error_obj.insert("type".to_string(), serde_json::Value::String(v8_type_str));
    error_obj.insert("details".to_string(), serde_json::Value::String(fallback_msg));
    Ok(serde_json::Value::Object(error_obj))
}

pub fn v8_to_json<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    value: v8::Local<'s, v8::Value>,
) -> Result<Value, RariError> {
    deserialize_composition_result(scope, value)
}

pub fn set_string_globals(
    runtime: &mut JsRuntime,
    entries: &[(&str, &str)],
) -> Result<(), RariError> {
    let context = runtime.main_context();
    v8::scope_with_context!(scope, runtime.v8_isolate(), context);
    let global = scope.get_current_context().global(scope);
    for (key, value) in entries {
        let key = v8::String::new(scope, key)
            .ok_or_else(|| RariError::internal("Failed to create V8 string".to_string()))?;
        let value = v8::String::new(scope, value)
            .ok_or_else(|| RariError::internal("Failed to create V8 string".to_string()))?;
        global.set(scope, key.into(), value.into());
    }
    Ok(())
}

pub fn delete_global(runtime: &mut JsRuntime, key: &str) {
    let context = runtime.main_context();
    v8::scope_with_context!(scope, runtime.v8_isolate(), context);
    let global = scope.get_current_context().global(scope);
    if let Some(key) = v8::String::new(scope, key) {
        global.delete(scope, key.into());
    }
}

pub const STREAM_ID_GLOBAL: &str = "~rari_stream_id";
pub const STREAM_REQUEST_ID_GLOBAL: &str = "~rari_stream_request_id";

pub fn set_stream_id_globals(
    runtime: &mut JsRuntime,
    stream_id: &str,
    request_id: Option<&str>,
) -> Result<(), RariError> {
    set_string_globals(
        runtime,
        &[
            (STREAM_ID_GLOBAL, stream_id),
            (STREAM_REQUEST_ID_GLOBAL, request_id.unwrap_or(stream_id)),
        ],
    )
}

const STREAM_SLOT_GLOBAL: &str = "~rari_stream_slot";

const CLEANUP_STREAM_SLOT_SCRIPT: &str = r"(function() {
    const slotKey = globalThis['~rari_stream_slot'];
    delete globalThis['~rari_stream_slot'];
    if (globalThis['~rari_concurrent']) delete globalThis['~rari_concurrent'][slotKey];
    delete globalThis[slotKey];
})()";

pub fn cleanup_stream_slot(runtime: &mut JsRuntime, slot_key: &str) {
    if set_string_globals(runtime, &[(STREAM_SLOT_GLOBAL, slot_key)]).is_ok() {
        let _ = runtime.execute_script(
            "cleanup_stream_slot".to_string(),
            CLEANUP_STREAM_SLOT_SCRIPT.to_string(),
        );
    }
}

const SETUP_STREAM_SLOT_SCRIPT: &str = r"(function() {
    const slotKey = globalThis['~rari_stream_slot'];
    const streamId = globalThis['~rari_stream_slot_stream'];
    delete globalThis['~rari_stream_slot'];
    delete globalThis['~rari_stream_slot_stream'];
    if (!globalThis['~rari_concurrent']) globalThis['~rari_concurrent'] = {};
    const val = globalThis[slotKey];
    const settle = function(ok, error) {
        Deno.core.ops.op_stream_promise_settled(streamId, ok, error);
    };
    if (val && typeof val.then === 'function') {
        globalThis['~rari_concurrent'][slotKey] = { done: false, result: null, error: null };
        val.then(function(r) {
            globalThis['~rari_concurrent'][slotKey] = { done: true, result: r, error: null };
            settle(true, '');
        }).catch(function(e) {
            globalThis['~rari_concurrent'][slotKey] = { done: true, result: null, error: String(e) };
            settle(false, String(e));
        });
    } else {
        globalThis['~rari_concurrent'][slotKey] = { done: true, result: val, error: null };
        settle(true, '');
    }
})()";

pub fn setup_stream_slot(
    runtime: &mut JsRuntime,
    slot_key: &str,
    stream_id: &str,
) -> Result<(), RariError> {
    set_string_globals(
        runtime,
        &[(STREAM_SLOT_GLOBAL, slot_key), ("~rari_stream_slot_stream", stream_id)],
    )?;
    runtime
        .execute_script("setup_stream_slot".to_string(), SETUP_STREAM_SLOT_SCRIPT.to_string())
        .map(|_| ())
        .map_err(|e| {
            RariError::internal(format!("Failed to setup streaming concurrent tracking: {e}"))
        })
}

pub fn is_promise(value: v8::Local<v8::Value>) -> bool {
    value.is_promise()
}

const IDLE_RECHECK_INTERVAL: Duration = Duration::from_millis(10);

pub async fn run_event_loop_until_settled(
    runtime: &mut JsRuntime,
    script_name: &str,
    settled: v8::Global<v8::Value>,
    timeout_ms: u64,
) -> Result<(), RariError> {
    let context = format!("promise resolution for '{script_name}'");
    let mut resolution = runtime.resolve(settled);
    let wait = async {
        loop {
            match runtime
                .with_event_loop_promise(&mut resolution, PollEventLoopOptions::default())
                .await
            {
                Ok(_) => return Ok(()),
                Err(e) if matches!(*e.0, CoreErrorKind::PendingPromiseResolution) => {
                    time::sleep(IDLE_RECHECK_INTERVAL).await;
                }
                Err(e) => classify_event_loop_error(&e, &context)?,
            }
        }
    };

    time::timeout(Duration::from_millis(timeout_ms), wait).await.map_err(|_| {
        RariError::js_execution(format!(
            "Promise resolution timeout ({timeout_ms}ms) for '{script_name}'"
        ))
    })?
}
