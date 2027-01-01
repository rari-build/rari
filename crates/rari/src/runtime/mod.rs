use std::{env, future::Future, sync::Arc};

use rustc_hash::FxHashMap;
use serde_json::Value;
use tokio::sync::mpsc::{Sender, UnboundedReceiver};

use crate::error::RariError;

pub mod ext;
pub mod factory;
mod freshness_policy;
pub mod module_loader;
pub mod ops;
pub mod shared_use_cache;
pub mod timer_hints;
pub mod transpile;

use factory::{JsRuntimePool, PooledRuntime};

use crate::server::{
    document::metadata,
    middleware::request_context::{PageLife, RequestContext},
    routing::types::ParamValue,
};

pub const DEFAULT_JS_POOL_SIZE: usize = 1;

#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct CollectedMetadata {
    pub metadata: Value,
    pub cacheable: bool,
    pub is_dynamic: bool,
    pub cache_tags: Vec<String>,
    pub page_life: Option<PageLife>,
}

pub fn merge_metadata_list(items: &[Value]) -> Value {
    let mut merged = serde_json::json!({});
    for item in items {
        merged = metadata::merge_metadata(&merged, item);
    }
    metadata::finalize_metadata(&mut merged);
    merged
}

const COLLECT_METADATA_SCRIPT: &str = "globalThis['~rari'].metadataCollector.collectDetailed(\
    __rariArgs.layoutPaths, __rariArgs.pagePath, __rariArgs.params, __rariArgs.searchParams)";

fn metadata_args(
    layout_paths: &[String],
    page_path: &str,
    params: &FxHashMap<String, ParamValue>,
    search_params: &FxHashMap<String, Vec<String>>,
) -> Result<String, RariError> {
    serde_json::to_string(&serde_json::json!({
        "layoutPaths": layout_paths,
        "pagePath": page_path,
        "params": params,
        "searchParams": search_params,
    }))
    .map_err(|e| RariError::serialization(e.to_string()))
}

fn parse_collected_metadata(collected: &Value) -> Result<CollectedMetadata, RariError> {
    let metadata_array = collected.get("metadata").and_then(Value::as_array).ok_or_else(|| {
        RariError::serialization("Expected metadata list to be an array".to_string())
    })?;
    let flag = |name: &str| collected.get(name).and_then(Value::as_bool).unwrap_or(false);

    Ok(CollectedMetadata {
        metadata: merge_metadata_list(metadata_array),
        cacheable: flag("cacheable"),
        is_dynamic: flag("dynamic"),
        page_life: PageLife::from_json(collected.get("pageLife")),
        cache_tags: collected
            .get("cacheTags")
            .and_then(Value::as_array)
            .map(|tags| tags.iter().filter_map(|tag| tag.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
    })
}

/// Runs a script that isn't tied to a request in JS with that request's `React.cache`.
pub(crate) fn with_render_cache(request_context: Option<&RequestContext>, script: &str) -> String {
    let request_id = serde_json::to_string(request_context.map_or("", RequestContext::request_id))
        .unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "(globalThis['~rari']?.runWithRenderCache ?? ((_id, run) => run()))({request_id}, () => ({script}))"
    )
}

pub struct JsExecutionRuntime {
    pool: Arc<JsRuntimePool>,
}

impl Default for JsExecutionRuntime {
    fn default() -> Self {
        Self::new(None)
    }
}

fn pool_size_from_env() -> usize {
    env::var("RARI_JS_POOL_SIZE")
        .ok()
        .and_then(|s| s.parse().ok())
        .filter(|&n| n >= 1)
        .unwrap_or(DEFAULT_JS_POOL_SIZE)
}

impl JsExecutionRuntime {
    pub fn new(env_vars: Option<FxHashMap<String, String>>) -> Self {
        Self::with_pool_size(env_vars, pool_size_from_env())
    }

    pub fn with_pool_size(env_vars: Option<FxHashMap<String, String>>, pool_size: usize) -> Self {
        let pool_size = pool_size.max(1);
        #[expect(
            clippy::expect_used,
            reason = "JsRuntimePool::new only fails when size is 0, which is prevented above"
        )]
        let pool = JsRuntimePool::new(pool_size, env_vars)
            .expect("JS runtime pool construction cannot fail for size >= 1");

        Self { pool }
    }

    pub fn pool(&self) -> &Arc<JsRuntimePool> {
        &self.pool
    }

    pub fn pool_size(&self) -> usize {
        self.pool.size()
    }

    pub fn set_setup_mode(&self, on: bool) {
        self.pool.set_setup_mode(on);
    }

    pub fn set_post_rebuild_hook(&self, hook: factory::PostRebuildHook) {
        self.pool.set_post_rebuild_hook(hook);
    }

    pub async fn pick_runtime(&self) -> Result<PooledRuntime, RariError> {
        self.pool.pick_runtime().await
    }

    pub async fn pick_runtime_for_streaming(
        &self,
    ) -> Result<(PooledRuntime, factory::StreamingSlotGuard), RariError> {
        self.pool.pick_runtime_for_streaming().await
    }

    pub async fn pick_runtime_for_request(
        &self,
        request_context: &RequestContext,
    ) -> Result<(PooledRuntime, factory::StreamingSlotGuard), RariError> {
        self.pool.pick_runtime_for_request(request_context).await
    }

    pub fn quarantine_if_runtime_matches(
        &self,
        idx: usize,
        expected: &Arc<dyn factory::JsRuntimeInterface>,
    ) {
        self.pool.quarantine_if_runtime_matches(idx, expected);
    }

    pub async fn execute_script_in_request(
        &self,
        request_context: Arc<RequestContext>,
        script_name: String,
        script_code: String,
        stream: Option<factory::RequestStream>,
    ) -> Result<Value, RariError> {
        self.pool.execute_script_in_request(request_context, script_name, script_code, stream).await
    }

    pub fn stream_load_at(&self, idx: usize) -> usize {
        self.pool.stream_load_at(idx)
    }

    pub async fn execute_script(
        &self,
        script_name: String,
        script_code: String,
    ) -> Result<Value, RariError> {
        self.pool.execute_script(script_name, script_code).await
    }

    pub async fn execute_script_with_args(
        &self,
        script_name: String,
        body: &str,
        args_json: String,
    ) -> Result<Value, RariError> {
        self.pool.execute_script_with_args(script_name, body, args_json).await
    }

    pub async fn execute_script_batch(
        self: &Arc<Self>,
        scripts: Vec<(String, String)>,
    ) -> UnboundedReceiver<(usize, Result<Value, RariError>)> {
        self.pool.execute_script_batch(scripts).await
    }

    pub async fn execute_script_for_streaming(
        &self,
        stream_id: String,
        script_name: String,
        script_code: String,
        chunk_sender: Sender<Result<Vec<u8>, RariError>>,
    ) -> Result<(), RariError> {
        let (handle, _stream_lease) = self.pool.pick_runtime_for_streaming().await?;
        handle.execute_script_for_streaming(stream_id, script_name, script_code, chunk_sender).await
    }

    pub async fn collect_metadata(
        &self,
        layout_paths: Vec<String>,
        page_path: String,
        params: FxHashMap<String, ParamValue>,
        search_params: FxHashMap<String, Vec<String>>,
    ) -> Result<Value, RariError> {
        Ok(self
            .collect_route_metadata(layout_paths, page_path, params, search_params)
            .await?
            .metadata)
    }

    pub async fn collect_route_metadata(
        &self,
        layout_paths: Vec<String>,
        page_path: String,
        params: FxHashMap<String, ParamValue>,
        search_params: FxHashMap<String, Vec<String>>,
    ) -> Result<CollectedMetadata, RariError> {
        let args = metadata_args(&layout_paths, &page_path, &params, &search_params)?;
        let collected = self
            .execute_script_with_args("collect_metadata".to_string(), COLLECT_METADATA_SCRIPT, args)
            .await?;
        parse_collected_metadata(&collected)
    }

    /// Collects metadata as part of a request, so `generateMetadata` can read its cookies and
    /// headers and shares `React.cache` with the page.
    pub async fn collect_request_metadata(
        &self,
        request_context: Arc<RequestContext>,
        layout_paths: Vec<String>,
        page_path: String,
        params: FxHashMap<String, ParamValue>,
        search_params: FxHashMap<String, Vec<String>>,
    ) -> Result<CollectedMetadata, RariError> {
        let args = metadata_args(&layout_paths, &page_path, &params, &search_params)?;
        let args_literal =
            serde_json::to_string(&args).map_err(|e| RariError::serialization(e.to_string()))?;
        let script =
            format!("((__rariArgs) => ({COLLECT_METADATA_SCRIPT}))(JSON.parse({args_literal}))");
        let collected = self
            .execute_script_in_request(
                Arc::clone(&request_context),
                "collect_metadata".to_string(),
                script,
                None,
            )
            .await?;
        let collected = parse_collected_metadata(&collected)?;
        request_context.record_page_life(collected.page_life);
        request_context.record_metadata(collected.is_dynamic, collected.cache_tags.clone());
        Ok(collected)
    }

    pub async fn execute_function(
        &self,
        function_name: &str,
        args: Vec<Value>,
    ) -> Result<Value, RariError> {
        self.pool.execute_function(function_name, args).await
    }

    pub async fn load_and_evaluate_module(&self, specifier: &str) -> Result<(), RariError> {
        self.pool.broadcast_load_and_evaluate_module(specifier).await
    }

    pub async fn broadcast_script(
        &self,
        script_name: &str,
        script_code: &str,
    ) -> Result<(), RariError> {
        self.pool.broadcast_script(script_name, script_code).await
    }

    pub async fn broadcast_transient_script(
        &self,
        script_name: &str,
        script_code: &str,
    ) -> Result<(), RariError> {
        self.pool.broadcast_transient_script(script_name, script_code).await
    }

    pub async fn add_module_to_loader(
        &self,
        specifier: &str,
        code: String,
    ) -> Result<(), RariError> {
        self.pool.broadcast_add_module_to_loader(specifier, &code).await
    }

    pub async fn clear_module_loader_caches(&self, component_id: &str) -> Result<(), RariError> {
        self.pool.broadcast_clear_module_loader_caches(component_id).await
    }

    pub async fn invalidate_component(&self, component_id: &str) -> Result<(), RariError> {
        match self.pool.invalidate_component_all(component_id).await {
            Ok(()) => Ok(()),
            Err(e) => {
                tracing::error!("Failed to invalidate component {}: {}", component_id, e);
                Err(RariError::js_runtime(format!(
                    "Failed to invalidate component {component_id}: {e}"
                )))
            }
        }
    }

    pub async fn load_component_code(
        &self,
        component_id: &str,
        component_code: &str,
    ) -> Result<(), RariError> {
        self.pool.load_component_code_all(component_id, component_code).await
    }

    pub async fn execute_script_with_request_context(
        self: &Arc<Self>,
        request_context: Arc<RequestContext>,
        script_name: String,
        script_code: String,
    ) -> Result<Value, RariError> {
        self.pool
            .with_request_context(request_context, move |runtime| async move {
                runtime.execute_script(script_name, script_code).await
            })
            .await
    }

    pub async fn with_request_context<F, Fut, T>(
        self: &Arc<Self>,
        request_context: Arc<RequestContext>,
        operation: F,
    ) -> Result<T, RariError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<dyn factory::JsRuntimeInterface>) -> Fut + Send + 'static,
        Fut: Future<Output = Result<T, RariError>> + Send + 'static,
    {
        self.pool.with_request_context(request_context, operation).await
    }

    pub async fn acquire_request_runtime(
        self: &Arc<Self>,
        request_context: Arc<RequestContext>,
    ) -> Result<factory::LeasedRequestRuntime, RariError> {
        self.pool.acquire_request_runtime(request_context).await
    }

    pub async fn acquire_request_runtime_on(
        self: &Arc<Self>,
        idx: usize,
        runtime: Arc<dyn factory::JsRuntimeInterface>,
        request_context: Arc<RequestContext>,
    ) -> Result<factory::LeasedRequestRuntime, RariError> {
        self.pool.acquire_request_runtime_on(idx, runtime, request_context).await
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{
        env, fs,
        sync::Arc,
        time::{Duration, Instant},
    };

    use cow_utils::CowUtils;
    use futures::future::try_join_all;
    use rustc_hash::FxHashMap;
    use serde_json::Value;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::mpsc,
        time,
    };
    use uuid::Uuid;

    use super::{JsExecutionRuntime, with_render_cache};
    use crate::{
        error::RariError,
        server::{middleware::request_context::RequestContext, routing::types::ParamValue},
        utils::path_to_file_url,
    };

    const TLS_KEY: &str = include_str!("../../tests/fixtures/tls/key.pem");
    const TLS_CERT: &str = include_str!("../../tests/fixtures/tls/cert.pem");

    async fn observe_file_write(api: &str, file: &str, watch_and_wait: &str) -> serde_json::Value {
        let dir = env::temp_dir().join(format!("rari-watch-{api}-{}", Uuid::new_v4()));
        fs::create_dir_all(dir.join(file).parent().expect("file has a parent"))
            .expect("create watch dirs");
        let file_json = serde_json::to_string(file).expect("serialize file");
        let dir_json = serde_json::to_string(&dir.to_string_lossy()).expect("serialize dir");

        let script = format!(
            r#"(async function() {{
                const dir = {dir_json};
                const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000));
                let ready;
                const watching = new Promise((resolve) => {{ ready = resolve; }});
                const observed = (async () => {{ {watch_and_wait} }})();
                const armed = await Promise.race([watching.then(() => true), observed, timeout]);
                if (armed !== true) return armed;
                Deno.writeTextFileSync(dir + "/" + {file_json}, "hi");
                return await Promise.race([observed, timeout]);
            }})()"#
        );

        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let result = runtime.execute_script(format!("watch_{api}"), script).await;
        let _ = fs::remove_dir_all(&dir);
        result.expect("watch script should run")
    }

    #[tokio::test]
    async fn async_scripts_return_as_soon_as_they_settle() {
        const CALLS: u32 = 20;
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        runtime
            .execute_script(
                "keep_event_loop_busy".into(),
                "(async () => { globalThis.__busy = new MessageChannel(); \
                 globalThis.__busy.port1.onmessage = () => {}; })()"
                    .into(),
            )
            .await
            .expect("setup script should run");

        let start = Instant::now();
        for i in 0..CALLS {
            let value = runtime
                .execute_script(
                    format!("settles_fast_{i}"),
                    format!("(async () => {{ await new Promise((r) => setTimeout(r, 0)); return {i}; }})()"),
                )
                .await
                .expect("async script should run");
            assert_eq!(value.as_u64(), Some(u64::from(i)));
        }
        let per_call = start.elapsed() / CALLS;
        assert!(per_call < Duration::from_millis(5), "each call took {per_call:?}");
    }

    #[tokio::test]
    async fn node_builtins_lex_and_strip_types_with_oxc() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let result = runtime
            .execute_script(
                "node_oxc_ops".into(),
                r"(async () => {
                    const { stripTypeScriptTypes } = await import('node:module');
                    const assert = (await import('node:assert')).default;
                    let message = null;
                    try {
                        assert.ok(typeof 1 === 'string');
                    } catch (error) {
                        message = error.message;
                    }
                    let enumError = null;
                    try {
                        stripTypeScriptTypes('enum A { B }');
                    } catch (error) {
                        enumError = error.code;
                    }
                    return {
                        strip: stripTypeScriptTypes('const x: number = 1;'),
                        transform: stripTypeScriptTypes('enum A { B }', { mode: 'transform' }).includes('A[A['),
                        enumError,
                        message,
                    };
                })()"
                    .into(),
            )
            .await
            .expect("script should run");

        assert_eq!(result["strip"], "const x         = 1;");
        assert_eq!(result["transform"], true);
        assert_eq!(result["enumError"], "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX");
        assert!(
            result["message"]
                .as_str()
                .is_some_and(|m| m.contains("assert.ok(typeof 1 === 'string')")),
            "{result}"
        );
    }

    #[tokio::test]
    async fn request_scoped_render_state_survives_delete() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let result = runtime
            .execute_script(
                "request_scoped_state".into(),
                r"(() => {
                    const rari = globalThis['~rari'];
                    delete rari.capturedElement;
                    rari.capturedElement = 'shared';
                    const inA = rari.runInRequest('a', () => {
                        rari.capturedElement = 'a';
                        return rari.capturedElement;
                    });
                    const inB = rari.runInRequest('b', () => rari.capturedElement ?? null);
                    const shared = rari.capturedElement;
                    rari.capturedElement = undefined;
                    return { inA, inB, shared };
                })()"
                    .into(),
            )
            .await
            .expect("script should run");

        assert_eq!(result, serde_json::json!({ "inA": "a", "inB": null, "shared": "shared" }));
    }

    #[tokio::test]
    async fn set_cookie_accepts_fractional_and_large_max_age() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        for (name, max_age) in [("fraction", "3600.5"), ("large", "4294967296")] {
            let ctx = Arc::new(RequestContext::new(format!("/cookies/{name}")));
            let script = format!(
                "(() => {{ Deno.core.ops.op_set_cookie({{ name: '{name}', value: 'v', maxAge: {max_age}, requestId: globalThis['~rari'].currentRequestId() }}); return true; }})()"
            );
            let result = runtime
                .execute_script_in_request(Arc::clone(&ctx), "set_cookie".into(), script, None)
                .await;
            assert!(result.is_ok(), "{name}: {result:?}");
            let cookie = ctx.pending_cookies.iter().next().map(|entry| entry.value().clone());
            assert!(cookie.is_some(), "{name}: cookie should be recorded");
        }
    }

    #[tokio::test]
    async fn script_args_reach_a_constant_script_and_are_cleared() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let body =
            "(async () => ({ got: __rariArgs, left: globalThis['~rari_script_args'] ?? null }))()";
        let first = runtime
            .execute_script_with_args("args_test".into(), body, r#"{"n":1,"s":"a\"b"}"#.into())
            .await
            .expect("first call");
        let second = runtime
            .execute_script_with_args("args_test".into(), body, "[2]".into())
            .await
            .expect("second call");

        assert_eq!(first, serde_json::json!({ "got": { "n": 1, "s": "a\"b" }, "left": null }));
        assert_eq!(second, serde_json::json!({ "got": [2], "left": null }));

        let failed = runtime
            .execute_script_with_args("args_syntax_error".into(), "(", r#"{"secret":1}"#.into())
            .await;
        assert!(failed.is_err());
        let leftover = runtime
            .execute_script("args_left".into(), "globalThis['~rari_script_args'] ?? null".into())
            .await
            .expect("leftover check");
        assert_eq!(leftover, serde_json::Value::Null);
    }

    #[tokio::test]
    async fn action_state_set_outside_a_request_stays_out_of_it() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let result = runtime
            .execute_script(
                "request_scoped_action_state".into(),
                r"(() => {
                    const rari = globalThis['~rari'];
                    rari.isActionRefreshCompose = true;
                    const inRequest = rari.runInRequest('a', () => {
                        rari.actionPostUrl = '/a';
                        return {
                            refresh: rari.isActionRefreshCompose ?? null,
                            postUrl: rari.actionPostUrl,
                        };
                    });
                    const other = rari.runInRequest('b', () => rari.actionPostUrl ?? null);
                    const shared = rari.isActionRefreshCompose;
                    rari.isActionRefreshCompose = undefined;
                    return { inRequest, other, shared };
                })()"
                    .into(),
            )
            .await
            .expect("script should run");

        assert_eq!(
            result,
            serde_json::json!({
                "inRequest": { "refresh": null, "postUrl": "/a" },
                "other": null,
                "shared": true,
            })
        );
    }

    #[tokio::test]
    async fn never_settling_script_still_times_out() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let error = runtime
            .execute_script("never_settles".into(), "new Promise(() => {})".into())
            .await
            .expect_err("a promise that never settles should time out");
        assert!(
            error.to_string().contains("Promise resolution timeout"),
            "unexpected error: {error}"
        );
    }

    #[tokio::test]
    async fn renders_share_react_cache_within_one_request_only() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let count = "(async () => { const rari = globalThis['~rari']; rari.startRenderCache(); \
             await new Promise((resolve) => setTimeout(resolve, 1)); \
             const cache = rari.renderCache(); \
             cache.set('count', (cache.get('count') ?? 0) + 1); \
             return cache.get('count'); })()";
        let in_request = |ctx: &Arc<RequestContext>| {
            runtime.execute_script_in_request(Arc::clone(ctx), "count".into(), count.into(), None)
        };
        let outside = |ctx: Option<&RequestContext>| {
            runtime.execute_script("count".into(), with_render_cache(ctx, count))
        };
        let ada = Arc::new(RequestContext::new("/".to_string()));
        let bob = Arc::new(RequestContext::new("/".to_string()));

        assert_eq!(in_request(&ada).await.expect("metadata"), 1);
        assert_eq!(in_request(&ada).await.expect("render"), 2);
        assert_eq!(outside(Some(&ada)).await.expect("leased render"), 3);
        assert_eq!(in_request(&bob).await.expect("other request"), 1);
        assert_eq!(outside(None).await.expect("no request"), 1);
        assert_eq!(outside(None).await.expect("no request"), 1);
        assert_eq!(in_request(&ada).await.expect("still active"), 4);
    }

    #[tokio::test]
    async fn an_unhandled_rejection_does_not_make_later_scripts_run_as_its_request() {
        let runtime = Arc::new(JsExecutionRuntime::with_pool_size(None, 1));
        let visitor = |name: &str| {
            let cookies = Some(format!("session={name}"));
            Arc::new(RequestContext::new("/".to_string()).with_cookies(cookies))
        };
        let page = r"(async () => {
            Promise.reject(new Error('nobody handles this'));
            await new Promise((resolve) => setTimeout(resolve, 300));
            return 'done';
        })()";
        let page =
            runtime.execute_script_in_request(visitor("ada"), "page".into(), page.into(), None);
        let route = async {
            time::sleep(Duration::from_millis(100)).await;
            let script = "Deno.core.ops.op_get_cookies(globalThis['~rari'].currentRequestId())";
            runtime
                .with_request_context(visitor("bob"), move |rt| async move {
                    rt.execute_script("route".into(), script.into()).await
                })
                .await
        };
        let (page, cookies) = tokio::join!(page, route);
        assert_eq!(page.expect("page"), "done");
        assert_eq!(cookies.expect("route"), "session=bob");
    }

    #[tokio::test]
    async fn page_lifetimes_of_scripts_running_together_stay_apart() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let script = r"(async () => {
            const rari = globalThis['~rari'];
            const pause = () => new Promise((resolve) => setTimeout(resolve, 1));
            const streaming = rari.runWithRenderCache('a', async () => {
                rari.pageCacheLife = { stale: 60, revalidate: 60, expire: 60 };
                rari.pageExpiresAt = Date.now() + 60_000;
                rari.readsRequestData = true;
                await pause();
                return rari.pageLife().stale;
            });
            const navigation = rari.runWithRenderCache('b', async () => {
                await pause();
                return rari.pageLife() ?? null;
            });
            return [await streaming, await navigation, rari.pageLife() ?? null];
        })()";
        let lives = runtime.execute_script("lives".into(), script.into()).await.expect("script");
        assert_eq!(lives, serde_json::json!([0, null, null]));
    }

    #[tokio::test]
    async fn requests_that_share_a_fetch_all_record_its_tags() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = format!("http://{}/", listener.local_addr().expect("address"));
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let _ = socket.read(&mut [0; 1024]).await;
                    time::sleep(Duration::from_millis(200)).await;
                    let _ = socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok",
                        )
                        .await;
                });
            }
        });
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let script = format!(
            "fetch('{url}', {{ rari: {{ revalidate: 60, tags: ['joined'] }} }}).then(r => r.text())"
        );
        let contexts = [(); 2].map(|()| Arc::new(RequestContext::new("/".to_string())));
        let bodies = try_join_all(contexts.iter().map(|ctx| {
            runtime.execute_script_in_request(Arc::clone(ctx), "fetch".into(), script.clone(), None)
        }))
        .await
        .expect("fetch");
        assert_eq!(bodies, ["ok", "ok"]);
        for ctx in contexts {
            ctx.record_render(false, Vec::new());
            assert_eq!(ctx.render_cache_info().expect("recorded").cache_tags, ["joined"]);
        }
    }

    #[tokio::test]
    async fn collect_route_metadata_reports_whether_metadata_can_be_reused() {
        let dir = env::temp_dir().join(format!("rari-metadata-{}", Uuid::new_v4())).join("app");
        fs::create_dir_all(&dir).expect("create app dir");
        for (name, source) in [
            ("layout.js", "export const metadata = { title: 'Layout' };"),
            ("page-static.js", "export const metadata = { description: 'static' };"),
            ("page-none.js", "export default function Page() { return null; }"),
            (
                "page-dynamic.js",
                "export async function generateMetadata({ params }) { return { title: `Post ${params.id}` }; }",
            ),
        ] {
            fs::write(dir.join(name), source).expect("write module");
        }
        let url = |name: &str| path_to_file_url(&dir.join(name));
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let collect = |page: &str, params: FxHashMap<String, ParamValue>| {
            runtime.collect_route_metadata(
                vec![url("layout.js")],
                url(page),
                params,
                FxHashMap::default(),
            )
        };

        let static_only = collect("page-static.js", FxHashMap::default()).await.expect("static");
        assert!(static_only.cacheable);
        assert_eq!(static_only.metadata["title"], "Layout");
        assert_eq!(static_only.metadata["description"], "static");

        let none = collect("page-none.js", FxHashMap::default()).await.expect("none");
        assert!(none.cacheable);

        let mut params = FxHashMap::default();
        params.insert("id".to_string(), ParamValue::Single("7".to_string()));
        let dynamic = collect("page-dynamic.js", params).await.expect("dynamic");
        assert!(!dynamic.cacheable, "generateMetadata must run per request");
        assert_eq!(dynamic.metadata["title"], "Post 7");

        let missing = collect("page-missing.js", FxHashMap::default()).await.expect("missing");
        assert!(!missing.cacheable, "a module that failed to load must be retried");

        let _ = fs::remove_dir_all(dir.parent().expect("temp root"));
    }

    #[tokio::test]
    async fn installs_url_pattern_for_proxy_matchers() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let matched = runtime
            .execute_script(
                "probe_url_pattern".into(),
                r"(() => {
                    const pattern = new URLPattern({ pathname: '/docs/:page' });
                    return {
                        page: pattern.exec({ pathname: '/docs/intro' })?.pathname.groups.page,
                        other: pattern.test({ pathname: '/blog/intro' }),
                    };
                })()"
                    .into(),
            )
            .await
            .expect("probe script should run");

        assert_eq!(matched["page"], "intro");
        assert_eq!(matched["other"], false);
    }

    #[tokio::test]
    async fn url_pattern_can_be_replaced_by_a_polyfill() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let replaced = runtime
            .execute_script(
                "replace_url_pattern".into(),
                r"(() => {
                    'use strict';
                    class Polyfill {}
                    globalThis.URLPattern = Polyfill;
                    return { replaced: URLPattern === Polyfill };
                })()"
                    .into(),
            )
            .await
            .expect("assignment should not throw");

        assert_eq!(replaced["replaced"], true);
    }

    #[tokio::test]
    async fn installs_navigator_but_not_browser_only_globals() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let globals = runtime
            .execute_script(
                "probe_globals".into(),
                r"({
                    navigator: typeof navigator,
                    isNavigator: navigator instanceof Navigator,
                    userAgentData: typeof navigator.userAgentData?.brands,
                    platform: navigator.platform,
                    cpus: navigator.hardwareConcurrency > 0,
                    self: typeof self,
                    location: typeof location,
                    alert: typeof alert,
                })"
                .into(),
            )
            .await
            .expect("probe script should run");

        assert_eq!(globals["navigator"], "object");
        assert_eq!(globals["isNavigator"], true);
        assert_eq!(globals["userAgentData"], "object");
        assert!(globals["platform"].as_str().is_some_and(|p| !p.is_empty()), "{globals}");
        assert_eq!(globals["cpus"], true);
        for name in ["self", "location", "alert"] {
            assert_eq!(globals[name], "undefined", "{name} should not be a global");
        }
    }

    #[tokio::test]
    async fn cached_fetch_handles_null_body_status_without_refetching() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind test server");
        let addr = listener.local_addr().expect("server address");
        let hits = Arc::new(AtomicUsize::new(0));
        let server_hits = Arc::clone(&hits);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                server_hits.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let _ =
                    socket.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n").await;
            }
        });

        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let result = runtime
            .execute_script(
                "fetch_204".into(),
                format!(
                    r#"(async () => {{
                        const res = await fetch("http://{addr}/empty");
                        return {{
                            status: res.status,
                            body: await res.text(),
                            contentType: res.headers.get("content-type"),
                        }};
                    }})()"#
                ),
            )
            .await
            .expect("fetch script should run");

        assert_eq!(result["status"], 204, "{result}");
        assert_eq!(result["body"], "", "{result}");
        assert!(
            result["contentType"].is_null(),
            "no Content-Type for a bodiless response: {result}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 1, "the request was sent again by the fallback");
    }

    #[tokio::test]
    async fn deno_watch_fs_reports_file_writes() {
        let result = observe_file_write(
            "deno",
            "hello.txt",
            r#"
                const watcher = Deno.watchFs(dir);
                ready();
                try {
                    for await (const event of watcher) {
                        if (event.paths.some((p) => p.endsWith("hello.txt"))) return event.kind;
                    }
                    return "ended";
                } finally {
                    watcher.close();
                }
            "#,
        )
        .await;
        assert!(
            matches!(result.as_str(), Some("create" | "modify")),
            "unexpected watchFs result: {result}"
        );
    }

    #[tokio::test]
    async fn closing_nested_watch_keeps_recursive_coverage() {
        let result = observe_file_write(
            "nested",
            "child/grandchild/deep.txt",
            r#"
                const outer = Deno.watchFs(dir);
                Deno.watchFs(dir + "/child", { recursive: false }).close();
                ready();
                try {
                    for await (const event of outer) {
                        if (event.paths.some((p) => p.endsWith("deep.txt"))) return event.kind;
                    }
                    return "ended";
                } finally {
                    outer.close();
                }
            "#,
        )
        .await;
        assert!(
            matches!(result.as_str(), Some("create" | "modify")),
            "recursive watch lost coverage after nested close: {result}"
        );
    }

    #[tokio::test]
    async fn node_fs_watch_reports_file_writes() {
        let result = observe_file_write(
            "node",
            "hello.txt",
            r#"
                const { watch } = await import("node:fs");
                return await new Promise((resolve, reject) => {
                    const watcher = watch(dir, (eventType, filename) => {
                        if (filename === "hello.txt") {
                            watcher.close();
                            resolve(eventType);
                        }
                    });
                    watcher.on("error", reject);
                    ready();
                });
            "#,
        )
        .await;
        assert!(
            matches!(result.as_str(), Some("rename" | "change")),
            "unexpected fs.watch result: {result}"
        );
    }

    #[tokio::test]
    async fn overlapping_streams_on_one_isolate_finish_near_max_delay() {
        let runtime = Arc::new(JsExecutionRuntime::with_pool_size(None, 1));
        let delay_ms = 200u64;
        let stream_count = 4usize;

        let start = Instant::now();
        let mut join_handles = Vec::with_capacity(stream_count);

        for i in 0..stream_count {
            let runtime = Arc::clone(&runtime);
            let stream_id = format!("overlap-{i}");
            let (tx, mut rx) = mpsc::channel::<Result<Vec<u8>, RariError>>(8);
            let script = format!(
                r#"(async function() {{
                    await new Promise((resolve) => setTimeout(resolve, {delay_ms}));
                    await Deno.core.ops.op_fizz_chunk("{stream_id}", "chunk-{i}");
                    Deno.core.ops.op_fizz_done("{stream_id}");
                }})()"#
            );

            join_handles.push(tokio::spawn(async move {
                let exec = runtime.execute_script_for_streaming(
                    stream_id.clone(),
                    format!("overlap_stream_{i}"),
                    script,
                    tx,
                );
                let drain = async {
                    let mut got = Vec::new();
                    while let Some(chunk) = rx.recv().await {
                        got.push(chunk);
                    }
                    got
                };
                let (exec_result, chunks) = tokio::join!(exec, drain);
                (exec_result, chunks)
            }));
        }

        let mut successes = 0usize;
        for handle in join_handles {
            let (exec_result, chunks) = handle.await.expect("join");
            exec_result.expect("stream execute");
            assert!(
                chunks.iter().any(|c| c.as_ref().is_ok_and(|b| !b.is_empty())),
                "expected at least one chunk"
            );
            successes += 1;
        }

        let elapsed = start.elapsed();
        assert_eq!(successes, stream_count);
        // Serial would be ~800ms; overlapped should be near 200ms (+ runtime overhead).
        assert!(
            elapsed < Duration::from_millis(delay_ms * stream_count as u64 / 2 + 400),
            "expected overlapped streams, elapsed={elapsed:?}"
        );
        assert!(
            elapsed >= Duration::from_millis(delay_ms.saturating_sub(50)),
            "elapsed unexpectedly fast: {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn pool_size_two_broadcast_reaches_every_slot() {
        let runtime = Arc::new(JsExecutionRuntime::with_pool_size(None, 2));
        assert_eq!(runtime.pool_size(), 2);

        runtime
            .broadcast_script("pool_init_marker", "globalThis.__rariPoolMarker = 0")
            .await
            .expect("broadcast init");
        runtime
            .broadcast_script(
                "pool_inc_marker",
                "globalThis.__rariPoolMarker = (globalThis.__rariPoolMarker || 0) + 1",
            )
            .await
            .expect("broadcast increment");

        let first = runtime.pick_runtime().await.expect("pick 0");
        let second = runtime.pick_runtime().await.expect("pick 1");
        assert_ne!(first.idx(), second.idx(), "round-robin should yield distinct slots");

        let v0 = first
            .execute_script("read_marker".into(), "globalThis.__rariPoolMarker".into())
            .await
            .expect("read slot 0");
        let v1 = second
            .execute_script("read_marker".into(), "globalThis.__rariPoolMarker".into())
            .await
            .expect("read slot 1");

        assert_eq!(v0.as_i64(), Some(1));
        assert_eq!(v1.as_i64(), Some(1));
    }

    async fn received_after_release(release_chunks: &str) -> Value {
        let script = r#"(async () => {
            const net = await import("node:net");
            const SIZE = 8 * 1024 * 1024;
            const ORIGINAL = 0x41;
            const REUSED = 0x42;
            const received = { bytes: 0, foreign: 0 };
            let accepted;
            const peer = new Promise((resolve) => (accepted = resolve));
            const server = net.createServer({ pauseOnConnect: true }, accepted);
            await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
            const socket = net.connect(server.address().port, "127.0.0.1");
            await new Promise((resolve) => socket.once("connect", resolve));
            const errors = [];
            socket.on("error", (e) => errors.push(e.code ?? e.message));

            const send = async (options, release, count) => {
                const stores = Array.from({ length: count }, () => new ArrayBuffer(SIZE, options));
                const chunks = stores.map((store) => new Uint8Array(store).fill(ORIGINAL));
                socket.cork();
                for (const chunk of chunks) socket.write(chunk);
                socket.uncork();
                stores.forEach(release);
                return Array.from({ length: 4 }, () => new Uint8Array(SIZE).fill(REUSED));
            };
            const reused = await (RELEASE_CHUNKS)(send);

            const other = await peer;
            const done = new Promise((resolve) => other.on("close", resolve));
            other.on("error", (e) => errors.push(e.code ?? e.message));
            other.on("data", (data) => {
                received.bytes += data.length;
                for (const byte of data) if (byte !== ORIGINAL) received.foreign++;
            });
            other.resume();
            socket.end();
            await done;
            server.close();
            return { ...received, errors, reused: reused.length };
        })()"#
            .cow_replace("RELEASE_CHUNKS", release_chunks)
            .into_owned();
        JsExecutionRuntime::with_pool_size(None, 1)
            .execute_script("socket_write".into(), script)
            .await
            .expect("socket script should run")
    }

    fn all_original(chunks: u64) -> Value {
        serde_json::json!({
            "bytes": chunks * 8 * 1024 * 1024, "foreign": 0, "errors": [], "reused": 4,
        })
    }

    #[tokio::test]
    async fn a_socket_write_survives_its_buffer_being_transferred() {
        let result =
            received_after_release("(send) => send(undefined, (store) => store.transfer(0), 1)");
        assert_eq!(result.await, all_original(1));
    }

    #[tokio::test]
    async fn a_batched_socket_write_survives_its_buffers_being_transferred() {
        let result =
            received_after_release("(send) => send(undefined, (store) => store.transfer(0), 3)");
        assert_eq!(result.await, all_original(3));
    }

    #[tokio::test]
    async fn a_socket_write_survives_its_buffer_shrinking() {
        for chunks in [1, 3] {
            let release = format!(
                "(send) => send({{ maxByteLength: SIZE }}, (store) => store.resize(0), {chunks})"
            );
            assert_eq!(received_after_release(&release).await, all_original(chunks));
        }
    }

    async fn read_after_release(transport: &str, create_store: &str, release: &str) -> Value {
        let script = r#"(async () => {
            const net = await import("node:net");
            const tls = await import("node:tls");
            const SIZE = 1024 * 1024;
            const SENT = 0x41;
            const UNTOUCHED = 0x42;
            const isTls = TRANSPORT === "tls";
            const reply = (peer) => {
                peer.on("error", () => {});
                peer.once("data", () => peer.end(new Uint8Array(SIZE).fill(SENT)));
            };
            const server = isTls
                ? tls.createServer({ key: TLS_KEY, cert: TLS_CERT }, reply)
                : net.createServer(reply);
            await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
            const store = CREATE_STORE;
            const received = { bytes: 0, unreadable: 0 };
            const socket = (isTls ? tls : net).connect({
                port: server.address().port,
                host: "127.0.0.1",
                rejectUnauthorized: false,
                onread: {
                    buffer: new Uint8Array(store),
                    callback: (length, buffer) => {
                        received.bytes += length;
                        for (let i = 0; i < length; i++)
                            if (buffer[i] !== SENT) received.unreadable++;
                        return true;
                    },
                },
            });
            const errors = [];
            socket.on("error", (e) => errors.push(e.code ?? e.message));
            await new Promise((resolve) => socket.once(isTls ? "secureConnect" : "connect", resolve));
            const newOwner = RELEASE;
            const others = Array.from({ length: 16 }, () => new Uint8Array(SIZE));
            if (newOwner) others.push(new Uint8Array(newOwner));
            for (const other of others) other.fill(UNTOUCHED);
            socket.write("go");
            await new Promise((resolve) => socket.once("close", resolve));
            server.close();
            const overwritten = others.some((other) => other.some((byte) => byte !== UNTOUCHED));
            return { ...received, errors, overwritten };
        })()"#
            .cow_replace("TRANSPORT", &format!("{transport:?}"))
            .cow_replace("TLS_KEY", &format!("{TLS_KEY:?}"))
            .cow_replace("TLS_CERT", &format!("{TLS_CERT:?}"))
            .cow_replace("CREATE_STORE", create_store)
            .cow_replace("RELEASE", release)
            .into_owned();
        JsExecutionRuntime::with_pool_size(None, 1)
            .execute_script("socket_onread".into(), script)
            .await
            .expect("socket script should run")
    }

    #[tokio::test]
    async fn a_socket_read_fills_every_kind_of_usable_buffer() {
        for transport in ["net", "tls"] {
            for (create_store, release) in [
                ("new ArrayBuffer(SIZE)", "undefined"),
                ("new SharedArrayBuffer(SIZE)", "undefined"),
                ("new ArrayBuffer(SIZE, { maxByteLength: SIZE })", "store.resize(1000)"),
            ] {
                assert_eq!(
                    read_after_release(transport, create_store, release).await,
                    serde_json::json!({
                        "bytes": 1024 * 1024, "unreadable": 0, "errors": [], "overwritten": false,
                    }),
                    "{transport} {create_store} {release}"
                );
            }
        }
    }

    #[tokio::test]
    async fn a_socket_read_into_a_released_buffer_fails_with_enobufs() {
        for transport in ["net", "tls"] {
            for (create_store, release) in [
                ("new ArrayBuffer(SIZE)", "store.transfer(0)"),
                ("new ArrayBuffer(SIZE)", "store.transfer()"),
                ("new ArrayBuffer(SIZE, { maxByteLength: SIZE })", "store.resize(0)"),
            ] {
                assert_eq!(
                    read_after_release(transport, create_store, release).await,
                    serde_json::json!({
                        "bytes": 0, "unreadable": 0, "errors": ["ENOBUFS"], "overwritten": false,
                    }),
                    "{transport} {create_store} {release}"
                );
            }
        }
    }

    async fn parser_calls_when_removed_in(callback: &str, request: &str) -> Value {
        let script = r#"(async () => {
            const { HTTPParser } = await import("node:_http_common");
            const calls = [];
            const parser = new HTTPParser();
            parser.initialize(HTTPParser.REQUEST, {});
            for (const name of ["kOnHeaders", "kOnHeadersComplete", "kOnBody", "kOnMessageComplete"])
                parser[HTTPParser[name] | 0] = () => {
                    calls.push(name);
                    if (name === REMOVED_IN) parser.remove();
                };
            parser.execute(Buffer.from(REQUEST_TEXT));
            return calls;
        })()"#
            .cow_replace("REMOVED_IN", &format!("{callback:?}"))
            .cow_replace("REQUEST_TEXT", &format!("{request:?}"))
            .into_owned();
        JsExecutionRuntime::with_pool_size(None, 1)
            .execute_script("http_parser_removed".into(), script)
            .await
            .expect("parser script should run")
    }

    #[tokio::test]
    async fn a_removed_http_parser_stops_calling_back() {
        let request = "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 2\r\n\r\nhi";
        assert_eq!(
            parser_calls_when_removed_in("kOnHeadersComplete", request).await,
            serde_json::json!(["kOnHeadersComplete"])
        );
    }

    #[tokio::test]
    async fn an_http_parser_removed_while_flushing_trailers_stops_calling_back() {
        let request = "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n\
                       2\r\nhi\r\n0\r\nX-Trailer: a\r\n\r\n";
        assert_eq!(
            parser_calls_when_removed_in("kOnHeaders", request).await,
            serde_json::json!(["kOnHeadersComplete", "kOnBody", "kOnHeaders"])
        );
    }

    #[tokio::test]
    async fn an_http_parser_removed_while_flushing_headers_stops_calling_back() {
        let script = r#"(async () => {
            const { HTTPParser } = await import("node:_http_common");
            const parser = new HTTPParser();
            parser.initialize(HTTPParser.REQUEST, {});
            const calls = [];
            parser[HTTPParser.kOnHeaders | 0] = () => {
                calls.push("kOnHeaders");
                if (calls.length === 2) parser.remove();
            };
            parser[HTTPParser.kOnHeadersComplete | 0] = () => calls.push("kOnHeadersComplete");
            const headers = Array.from({ length: 33 }, (_, i) => `X-${i}: a\r\n`).join("");
            parser.execute(Buffer.from(`GET / HTTP/1.1\r\n${headers}\r\n`));
            return calls;
        })()"#;
        let calls = JsExecutionRuntime::with_pool_size(None, 1)
            .execute_script("http_parser_flush".into(), script.into())
            .await
            .expect("parser script should run");
        assert_eq!(calls, serde_json::json!(["kOnHeaders", "kOnHeaders"]));
    }

    #[tokio::test]
    async fn brotli_decompress_rejects_malformed_streams_like_node() {
        let runtime = JsExecutionRuntime::with_pool_size(None, 1);
        let value = runtime
            .execute_script(
                "brotli_malformed".into(),
                r"(async () => {
                    const zlib = await import('node:zlib');
                    const input = Buffer.from('hello brotli '.repeat(100));
                    const corrupted = zlib.brotliCompressSync(input);
                    corrupted[5] ^= 0xff;
                    corrupted[8] ^= 0xff;
                    const garbage = Buffer.from('this is definitely not brotli data');
                    const shape = (e) => ({ message: e.message, code: e.code, errno: e.errno });
                    const sync = (data) => {
                        try {
                            zlib.brotliDecompressSync(data);
                            return 'accepted';
                        } catch (e) {
                            return shape(e);
                        }
                    };
                    const callback = await new Promise((resolve) =>
                        zlib.brotliDecompress(garbage, (e) => resolve(e ? shape(e) : 'accepted')),
                    );
                    return {
                        roundTrip: zlib.brotliDecompressSync(zlib.brotliCompressSync(input)).equals(input),
                        garbage: sync(garbage),
                        corrupted: sync(corrupted),
                        callback,
                    };
                })()"
                    .into(),
            )
            .await
            .expect("brotli script should run");

        // The expected values are what Node 24 reports for the same inputs.
        // Before the CVE-2026-111497 fix the sync calls returned partial output.
        let padding = serde_json::json!({
            "message": "Decompression failed",
            "code": "ERR__ERROR_FORMAT_PADDING_1",
            "errno": -14,
        });
        assert_eq!(value["roundTrip"], true);
        assert_eq!(value["garbage"], padding);
        assert_eq!(value["callback"], padding);
        assert_eq!(
            value["corrupted"],
            serde_json::json!({
                "message": "Decompression failed",
                "code": "ERR__ERROR_FORMAT_CL_SPACE",
                "errno": -6,
            })
        );
    }

    #[tokio::test]
    async fn vm_never_runs_a_code_cache_from_the_caller() {
        let value = JsExecutionRuntime::with_pool_size(None, 1)
            .execute_script(
                "vm_cached_data".into(),
                r"(async () => {
                    const vm = await import('node:vm');
                    const cachedData = new vm.Script('1 + 1').createCachedData();
                    const script = new vm.Script('1 + 1', { cachedData });
                    const produced = vm.compileFunction('return 1 + 1', [], { produceCachedData: true });
                    const fn = vm.compileFunction('return 1 + 1', [], { cachedData: produced.cachedData });
                    return {
                        script: [script.cachedDataRejected, script.runInThisContext()],
                        produced: produced.cachedData.length > 0,
                        fn: [fn.cachedDataRejected, fn()],
                        without: new vm.Script('1').cachedDataRejected,
                    };
                })()"
                    .into(),
            )
            .await
            .expect("vm script should run");
        assert_eq!(
            value,
            serde_json::json!({
                "script": [true, 2], "produced": true, "fn": [true, 2], "without": false,
            })
        );
    }

    #[tokio::test]
    async fn module_hooks_cannot_reach_internal_modules() {
        let value = JsExecutionRuntime::with_pool_size(None, 1)
            .execute_script(
                "module_hooks".into(),
                r"(async () => {
                    const { createRequire, registerHooks } = await import('node:module');
                    const require = createRequire('file:///app/index.js');
                    const load = (url, hook) => {
                        const hooks = registerHooks({
                            resolve: (specifier, context, next) =>
                                specifier === 'app' ? { url, shortCircuit: true } : next(specifier, context),
                            load: hook,
                        });
                        try {
                            return typeof require('app');
                        } catch (e) {
                            return e.code;
                        } finally {
                            hooks.deregister();
                        }
                    };
                    const delegate = (url, context, next) => next(url, context);
                    return [undefined, delegate].map((hook) => [
                        load('node:internal/util', hook),
                        load('node:path', hook),
                    ]);
                })()"
                    .into(),
            )
            .await
            .expect("module hooks script should run");
        assert_eq!(value, serde_json::json!([["ENOENT", "object"], ["ENOENT", "object"]]));
    }

    #[tokio::test]
    async fn structured_clone_moves_transferred_buffers() {
        let result = JsExecutionRuntime::with_pool_size(None, 1)
            .execute_script(
                "structured_clone_transfer".into(),
                r"(async () => {
                    const buffer = new Uint8Array([1, 2, 3]).buffer;
                    const clone = structuredClone({ buffer }, { transfer: [buffer] });

                    const { port1, port2 } = new MessageChannel();
                    const posted = new Uint8Array([4, 5]).buffer;
                    const received = new Promise((resolve) => {
                        port2.onmessage = (event) => resolve(event.data);
                    });
                    port1.postMessage(posted, [posted]);
                    const message = await received;
                    port1.close();
                    port2.close();

                    const shared = new Uint8Array(new SharedArrayBuffer(1));
                    structuredClone(shared)[0] = 6;

                    let again = null;
                    try {
                        structuredClone(buffer, { transfer: [buffer] });
                    } catch (error) {
                        again = error.name;
                    }
                    return {
                        cloned: [...new Uint8Array(clone.buffer)],
                        original: buffer.detached,
                        received: [...new Uint8Array(message)],
                        posted: posted.detached,
                        shared: shared[0],
                        again,
                    };
                })()"
                    .into(),
            )
            .await
            .expect("clone script should run");

        assert_eq!(
            result,
            serde_json::json!({
                "cloned": [1, 2, 3], "original": true,
                "received": [4, 5], "posted": true,
                "shared": 6, "again": "DataCloneError",
            })
        );
    }

    #[cfg(unix)]
    mod native_addons {
        use std::{path::PathBuf, process::Command};

        use tokio::time::sleep;

        use super::*;

        struct NativeAddon {
            dir: PathBuf,
        }

        impl NativeAddon {
            fn build() -> Self {
                let dir = env::temp_dir().join(format!("rari-addon-{}", Uuid::new_v4()));
                fs::create_dir_all(&dir).expect("create addon dir");
                let mut rustc = Command::new("rustc");
                rustc.args([
                    "--edition",
                    "2024",
                    "--crate-type",
                    "cdylib",
                    "--crate-name",
                    "addon",
                ]);
                if cfg!(target_os = "macos") {
                    rustc.args(["-C", "link-args=-undefined dynamic_lookup"]);
                }
                let status = rustc
                    .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/napi/addon.rs"))
                    .arg("-o")
                    .arg(dir.join("addon.node"))
                    .status()
                    .expect("run rustc");
                assert!(status.success(), "the addon should compile");
                Self { dir }
            }

            async fn run(&self, runtime: &JsExecutionRuntime, body: &str) -> Value {
                let script = format!(
                    r#"(async () => {{
                        const {{ createRequire }} = await import("node:module");
                        const addon = createRequire({0:?})({0:?});
                        const log = {1:?};
                        {body}
                    }})()"#,
                    self.dir.join("addon.node"),
                    self.log(),
                );
                runtime
                    .execute_script("addon".into(), script)
                    .await
                    .expect("addon script should run")
            }

            fn log(&self) -> PathBuf {
                self.dir.join("finalized")
            }

            async fn finalized(&self) -> String {
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    let log = fs::read_to_string(self.log()).unwrap_or_default();
                    if log.lines().count() >= 2 || Instant::now() > deadline {
                        return log;
                    }
                    sleep(Duration::from_millis(20)).await;
                }
            }
        }

        impl Drop for NativeAddon {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.dir);
            }
        }

        async fn finalized_when_stopped(wrap: &str) -> String {
            let addon = NativeAddon::build();
            let runtime = JsExecutionRuntime::with_pool_size(None, 1);
            addon.run(&runtime, &format!("globalThis.wrapped = [{{}}, {{}}, {{}}]; {wrap}")).await;
            assert!(!addon.log().exists(), "live objects must not be finalized");

            drop(runtime);
            addon.finalized().await
        }

        #[tokio::test]
        async fn native_addon_objects_are_finalized_when_the_runtime_stops() {
            let wrap = r#"addon.wrap(wrapped[0], log, "first");
                addon.wrap(wrapped[1], log, "second");"#;
            assert_eq!(finalized_when_stopped(wrap).await, "second 0\nfirst 0\n");
        }

        #[tokio::test]
        async fn a_finalizer_can_cancel_another_when_the_runtime_stops() {
            let wrap = r#"addon.wrap(wrapped[0], log, "first");
                addon.wrap(wrapped[1], log, "canceled");
                addon.wrapThenUnwrap(wrapped[2], log, "last", wrapped[1]);"#;
            assert_eq!(finalized_when_stopped(wrap).await, "last 0\nfirst 0\n");
        }

        #[tokio::test]
        async fn a_finalizer_can_register_another_when_the_runtime_stops() {
            let wrap = r#"addon.wrapThenWrap(wrapped[0], log, "first");"#;
            assert_eq!(finalized_when_stopped(wrap).await, "first 0\nanother 0\n");
        }

        #[tokio::test]
        async fn a_finalizer_can_post_another_when_the_runtime_stops() {
            let wrap = r#"addon.wrapThenPost(wrapped[0], log, "first");"#;
            assert_eq!(finalized_when_stopped(wrap).await, "first 0\nposted 0\n");
        }

        #[tokio::test]
        async fn posted_finalizers_run_while_the_runtime_is_running() {
            let addon = NativeAddon::build();
            let runtime = JsExecutionRuntime::with_pool_size(None, 1);
            let post = r#"addon.post(log, "first"); addon.post(log, "second");"#;
            addon.run(&runtime, post).await;
            assert_eq!(addon.finalized().await, "first 0\nsecond 0\n");
        }

        #[tokio::test]
        async fn cleanup_hooks_run_once_before_finalizers() {
            let wrap = r#"addon.hook(log, "hook");
                addon.wrap(wrapped[0], log, "first");"#;
            assert_eq!(finalized_when_stopped(wrap).await, "hook\nfirst 0\n");
        }

        #[tokio::test]
        async fn a_cleanup_hook_can_add_another() {
            let wrap = r#"addon.hookThenHook(log, "hook");"#;
            assert_eq!(finalized_when_stopped(wrap).await, "hook\nanother\n");
        }

        #[tokio::test]
        async fn an_async_cleanup_hook_can_remove_itself() {
            let wrap = r#"addon.hook(log, "last");
                addon.hookAsync(log, "async");"#;
            assert_eq!(finalized_when_stopped(wrap).await, "async\nlast\n");
        }

        #[tokio::test]
        async fn a_native_typed_array_whose_size_overflows_is_rejected() {
            let addon = NativeAddon::build();
            let overflow = r"try {
                    return addon.overflow(new ArrayBuffer(16)).length;
                } catch (error) {
                    return `${error.name}: ${error.message}`;
                }";
            let result = addon.run(&JsExecutionRuntime::with_pool_size(None, 1), overflow).await;
            assert_eq!(result, "RangeError: Invalid typed array length");
        }
    }
}
