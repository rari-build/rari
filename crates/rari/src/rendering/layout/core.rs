use std::{
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use bytes::Bytes;
use serde_json::Value;
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time,
};
use uuid::Uuid;

use super::{
    layout_reuse::layout_segment_path,
    route_exports,
    types::{ChunkedContentType, LayoutRenderContext, PageMetadata, RenderResult},
    utils,
};
use crate::{
    HtmlShell,
    error::RariError,
    rendering::{
        base::RenderPipelines,
        html_shell::inject_css_links,
        layout::{LayoutInfo, RouteComposer, route_composer::ComponentRef},
    },
    runtime::{
        JsExecutionRuntime,
        factory::{JsRuntimeInterface, PooledRuntime, RequestStream, StreamingSlotGuard},
        ops::{self as runtime_ops},
        shared_use_cache::{self, ComputedSince},
        with_render_cache,
    },
    server::{
        cache::{
            handler::{
                CacheError, CacheHandler, CacheHandlerRegistry, MemoryCacheHandler, MemoryConfig,
            },
            response::RouteCachePolicy,
        },
        config::{CACHE_LAYER_LAYOUT, CacheLayerConfig, Config},
        middleware::request_context::{PageLife, RequestContext},
        routing::app_router::AppRouteMatch,
    },
    utils::path_to_file_url,
};

const LAYOUT_KEY_PREFIX: &str = "layout:";
const COMPOSITION_TIMEOUT_GRACE: Duration = Duration::from_secs(1);

#[must_use]
pub fn is_rari_page_not_found(err: &RariError) -> bool {
    matches!(err, RariError::NotFound(message, _) if message == "RARI_NOT_FOUND")
}

fn should_use_layout_html_cache(
    context: &LayoutRenderContext,
    request_context: Option<&RequestContext>,
) -> bool {
    if request_context.is_some_and(|ctx| ctx.skip_layout_html_cache) {
        return false;
    }

    let Some(config) = Config::get() else {
        return true;
    };

    let cache_control = config.get_cache_control_for_route(&context.pathname);
    RouteCachePolicy::from_cache_control(cache_control, &context.pathname).enabled
}
const FIZZ_STREAM_ERROR_HELPER: &str = r"
                        let rariErrorInjected = false;
                        async function injectRariErrorFromCaught() {
                            if (rariErrorInjected || caughtErrors.length === 0) return;
                            rariErrorInjected = true;
                            await globalThis['~rari']?.injectStreamError?.(caughtErrors, __RARI_STREAM_ID__);
                        }
";

const FIZZ_STREAM_ERROR_INJECTION: &str = r"
                        if (caughtErrors.length > 0) await injectRariErrorFromCaught();
";

const FIZZ_CHUNK_PUMP_HELPER: &str = r"
                        let rariStreamDisconnected = false;
                        async function rariPumpFizzChunk(text) {
                            if (!text || rariStreamDisconnected) return false;
                            try {
                                const status = Deno.core.ops.op_fizz_chunk_try(__RARI_STREAM_ID__, text);
                                if (status === 0) return true;
                                if (status === 2) {
                                    rariStreamDisconnected = true;
                                    return false;
                                }
                                await Deno.core.ops.op_fizz_chunk(__RARI_STREAM_ID__, text);
                                return true;
                            } catch (e) {
                                if (String(e?.message || e).includes('disconnected')) {
                                    rariStreamDisconnected = true;
                                    return false;
                                }
                                throw e;
                            }
                        }
";

const CHECK_NOT_FOUND_SCRIPT: &str = r"(async () => {
    const isNotFoundError = (error) =>
        error?.digest === 'RARI_NOT_FOUND' || error?.message === 'RARI_NOT_FOUND';
    try {
        const module = await import(__rariArgs.pagePath);
        if (typeof module.getData !== 'function') {
            return { notFound: false, hasGetData: false };
        }
        try {
            const result = await module.getData(__rariArgs.pageProps);
            return { notFound: result?.notFound === true };
        } catch (error) {
            if (isNotFoundError(error)) {
                return { notFound: true };
            }
            throw error;
        }
    } catch (error) {
        console.error('[check_page_not_found] Error:', error);
        return { notFound: false };
    }
})()";

const SET_ACTION_REFRESH_SEARCH_SCRIPT: &str = "(() => {
    const rari = (globalThis['~rari'] ??= {});
    rari.isActionRefreshCompose = true;
    rari.actionRefreshSearch = __rariArgs;
    return null;
})()";

const STATIC_STREAM_ID_FROM_REQUEST: &str = "(() => { \
    const id = globalThis['~rari_stream_id'] ?? null; \
    delete globalThis['~rari_stream_id']; \
    delete globalThis['~rari_stream_request_id']; \
    return id; })()";

const DOCTYPE_SHELL: &[u8] = b"<!DOCTYPE html>";

type StaticRenderTask = JoinHandle<Result<Value, RariError>>;

enum StaticOutcome {
    Document(Value),
    Streaming { first: Option<Vec<u8>>, still_running: Option<StaticRenderTask> },
}

async fn await_document_or_stream(
    mut render: StaticRenderTask,
    chunks: &mut mpsc::Receiver<Result<Vec<u8>, RariError>>,
) -> Result<StaticOutcome, RariError> {
    let mut chunks_open = true;
    loop {
        tokio::select! {
            joined = &mut render => {
                let value = joined
                    .map_err(|e| RariError::internal(format!("Static render task failed: {e}")))??;
                if value.get("streamed").and_then(Value::as_bool) == Some(true) {
                    return Ok(StaticOutcome::Streaming { first: None, still_running: None });
                }
                return Ok(StaticOutcome::Document(value));
            }
            chunk = chunks.recv(), if chunks_open => match chunk {
                Some(Ok(bytes)) => {
                    return Ok(StaticOutcome::Streaming {
                        first: Some(bytes),
                        still_running: Some(render),
                    });
                }
                Some(Err(e)) => return Err(e),
                None => chunks_open = false,
            },
        }
    }
}

const ROUTE_DATA_FROM_REQUEST: &str = "JSON.parse(Deno.core.ops.op_rari_take_route_data(globalThis['~rari']?.currentRequestId?.() ?? '') ?? 'null')";

pub struct ComposedRoute {
    body: String,
    data: String,
}

impl ComposedRoute {
    pub fn inline(&self) -> String {
        format!("((__rariRoute) => ({}))({})", self.body, self.data)
    }

    pub async fn execute_on(
        &self,
        runtime: &Arc<dyn JsRuntimeInterface>,
        script_name: String,
        request_context: Option<&RequestContext>,
    ) -> Result<Value, RariError> {
        let body = with_render_cache(
            request_context,
            &format!("((__rariRoute) => ({}))(__rariArgs)", self.body),
        );
        runtime.execute_script_with_args(script_name, &body, self.data.clone()).await
    }

    pub fn for_request(&self, request_context: Option<&RequestContext>) -> String {
        match request_context {
            Some(ctx) => {
                ctx.set_route_data(self.data.clone());
                format!("((__rariRoute) => ({}))({ROUTE_DATA_FROM_REQUEST})", self.body)
            }
            None => self.inline(),
        }
    }
}

enum FlightPayload {
    Binary(Vec<u8>),
    Text(String),
}

fn unix_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

#[derive(serde::Serialize, serde::Deserialize)]
struct LayoutEntryHeader {
    tags: Vec<String>,
    revalidations: u64,
    #[serde(default)]
    data_expires_at: Option<u64>,
}

pub struct LayoutHtmlCache {
    handler: Arc<dyn CacheHandler>,
    default_ttl_secs: u64,
}

impl Default for LayoutHtmlCache {
    fn default() -> Self {
        Self::new()
    }
}

impl LayoutHtmlCache {
    pub fn new() -> Self {
        Self::with_ttl(
            Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
                max_entries: 5000,
                default_ttl: 3600,
                ..Default::default()
            })),
            3600,
        )
    }

    pub fn from_config(layer: &CacheLayerConfig, registry: &CacheHandlerRegistry) -> Self {
        let handler = registry.resolve_layer(CACHE_LAYER_LAYOUT, layer);
        Self::with_ttl(handler, layer.default_ttl_secs)
    }

    pub fn with_handler(handler: Arc<dyn CacheHandler>) -> Self {
        Self::with_ttl(handler, 3600)
    }

    pub fn with_ttl(handler: Arc<dyn CacheHandler>, default_ttl_secs: u64) -> Self {
        Self { handler, default_ttl_secs }
    }

    fn namespaced(key: u64) -> String {
        format!("{LAYOUT_KEY_PREFIX}{key}")
    }

    pub async fn get(&self, key: u64) -> Option<String> {
        self.get_with_tags(key).await.map(|(html, _)| html)
    }

    pub async fn get_with_tags(&self, key: u64) -> Option<(String, Vec<String>)> {
        self.get_entry(key).await.map(|(html, tags, _)| (html, tags))
    }

    async fn get_entry(&self, key: u64) -> Option<(String, Vec<String>, Option<PageLife>)> {
        let ns_key = Self::namespaced(key);
        let revalidations_before_read = shared_use_cache::revalidations();
        let bytes = match self.handler.get(&ns_key).await {
            Ok(Some(b)) => b,
            Ok(None) => return None,
            Err(e) => {
                tracing::debug!(key = %ns_key, error = %e, "layout cache get failed");
                return None;
            }
        };
        let newline = bytes.iter().position(|&b| b == b'\n')?;
        let LayoutEntryHeader { tags, revalidations, data_expires_at } =
            serde_json::from_slice(&bytes[..newline]).ok()?;
        let checked_at =
            if self.handler.is_shared() { revalidations_before_read } else { revalidations };
        if !shared_use_cache::tags_unchanged_since(&tags, checked_at) {
            return None;
        }
        match String::from_utf8(bytes[newline + 1..].to_vec()) {
            Ok(html) => {
                let remaining = data_expires_at.map(|expires_at| PageLife {
                    max_age: Some(Duration::from_secs(expires_at.saturating_sub(unix_seconds()))),
                    stale: 0,
                });
                Some((html, tags, remaining))
            }
            Err(e) => {
                tracing::debug!(key = %ns_key, error = %e, "layout cache value not valid utf-8");
                None
            }
        }
    }

    pub async fn insert(&self, key: u64, html: String) -> Result<(), CacheError> {
        self.insert_with_tags(key, html, &[], None).await
    }

    /// `route_max_age_secs` is the route's declared Cache-Control max-age, if
    /// any. Entries never outlive the route's own freshness contract: the
    /// effective TTL is min(route max-age, layer default), so a max-age=60
    /// route can't be served hour-old layout HTML. Routes without a max-age
    /// keep the layer default.
    pub async fn insert_with_tags(
        &self,
        key: u64,
        html: String,
        tags: &[String],
        route_max_age_secs: Option<u64>,
    ) -> Result<(), CacheError> {
        let since = ComputedSince::now();
        self.insert_rendered_since(key, html, tags, route_max_age_secs, None, since).await
    }

    pub(crate) async fn insert_rendered_since(
        &self,
        key: u64,
        html: String,
        tags: &[String],
        route_max_age_secs: Option<u64>,
        data_max_age_secs: Option<u64>,
        since: ComputedSince,
    ) -> Result<(), CacheError> {
        let ttl_secs = [route_max_age_secs, data_max_age_secs]
            .into_iter()
            .flatten()
            .fold(self.default_ttl_secs, u64::min);
        if ttl_secs == 0 {
            // max-age=0: the entry would be born expired; skip the write.
            return Ok(());
        }
        let header = LayoutEntryHeader {
            tags: tags.to_vec(),
            revalidations: since.revalidations,
            data_expires_at: data_max_age_secs.map(|max_age| unix_seconds() + max_age),
        };
        let mut value =
            serde_json::to_vec(&header).map_err(|e| CacheError::Serialize(e.to_string()))?;
        value.push(b'\n');
        value.extend_from_slice(html.as_bytes());
        self.handler.set_computed(&Self::namespaced(key), value, ttl_secs, tags, since).await?;
        Ok(())
    }

    pub async fn clear(&self) -> Result<(), CacheError> {
        self.handler.clear_prefix(LAYOUT_KEY_PREFIX).await?;
        Ok(())
    }

    pub async fn invalidate_by_tag(&self, tag: &str) -> Result<(), CacheError> {
        self.handler.invalidate_by_tag(tag).await
    }
}

fn wrap_streaming_script(script: &str) -> String {
    format!(
        r"(async function() {{
            const __RARI_STREAM_ID__ = globalThis['~rari_stream_id'];
            const __RARI_REQUEST_ID__ = globalThis['~rari_stream_request_id'];
            delete globalThis['~rari_stream_id'];
            delete globalThis['~rari_stream_request_id'];
            const storage = globalThis['~rari']?.requestStorage;
            const body = async () => await ({script});
            if (storage && typeof storage.run === 'function') {{
                return await storage.run(
                    {{ pageState: {{}}, ...storage.getStore(), requestId: __RARI_REQUEST_ID__, streamId: __RARI_STREAM_ID__ }},
                    body,
                );
            }}
            return await body();
        }})()"
    )
}

fn wrap_streaming_script_with_ids(stream_id: &str, script: &str) -> String {
    let stream_id_json = serde_json::to_string(stream_id).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "(globalThis['~rari_stream_id'] = {stream_id_json}, \
         globalThis['~rari_stream_request_id'] = {stream_id_json}, {})",
        wrap_streaming_script(script)
    )
}

fn stream_composition_check_script(composition_script: &str) -> String {
    format!(
        r"(async function() {{
            const isNotFoundError = (error) =>
                error?.digest === 'RARI_NOT_FOUND' || error?.message === 'RARI_NOT_FOUND';
            try {{
                const compositionResult = await ({composition_script});
                if (compositionResult?.notFound === true) {{
                    return {{ notFound: true }};
                }}
                return {{ notFound: false }};
            }} catch (e) {{
                if (isNotFoundError(e)) {{
                    return {{ notFound: true }};
                }}
                console.error('[rari] Composition error before stream pump:', e);
                return {{ notFound: false, error: String(e?.message || e) }};
            }}
        }})()"
    )
}

async fn queue_streaming_script(
    runtime: &Arc<JsExecutionRuntime>,
    request_context: Option<Arc<RequestContext>>,
    script_name: String,
    stream_id: String,
    script: String,
    chunk_sender: mpsc::Sender<Result<Vec<u8>, RariError>>,
) -> Result<
    (Pin<Box<dyn Future<Output = Result<(), RariError>> + Send>>, StreamingSlotGuard),
    RariError,
> {
    let err_sender = chunk_sender.clone();
    let picked = match request_context.as_deref() {
        Some(ctx) => runtime.pick_runtime_for_request(ctx).await,
        None => runtime.pick_runtime_for_streaming().await,
    };
    let (handle, stream_lease) = match picked {
        Ok(picked) => picked,
        Err(e) => {
            let _ = err_sender.send(Err(e.clone())).await;
            return Err(e);
        }
    };

    let request_id = request_context.as_ref().map(|ctx| ctx.request_id().to_string());

    if let Some(context) = request_context.as_ref()
        && let Err(e) = handle.register_request_context(Arc::clone(context)).await
    {
        let _ = err_sender.send(Err(e.clone())).await;
        return Err(e);
    }

    let wrapped = wrap_streaming_script(&script);
    let completion = match handle
        .queue_script_for_streaming(
            stream_id,
            script_name,
            wrapped,
            chunk_sender,
            request_context.clone(),
        )
        .await
    {
        Ok(completion) => completion,
        Err(e) => {
            if let Some(request_id) = request_id.as_deref() {
                let _ = handle.unregister_request_context(request_id).await;
            }
            let _ = err_sender.send(Err(e.clone())).await;
            return Err(e);
        }
    };

    let completion = if let Some(request_id) = request_id {
        Box::pin(async move {
            let result = completion.await;
            let clear_result = handle.unregister_request_context(&request_id).await;
            result?;
            clear_result
        }) as Pin<Box<dyn Future<Output = Result<(), RariError>> + Send>>
    } else {
        completion
    };
    Ok((completion, stream_lease))
}

async fn run_stream_composition(
    runtime: &JsExecutionRuntime,
    handle: &PooledRuntime,
    request_context: Option<&Arc<RequestContext>>,
    check_name: String,
    stream_id: &str,
    check_script: &str,
) -> Result<Value, RariError> {
    let Some(context) = request_context else {
        return handle
            .execute_script(check_name, wrap_streaming_script_with_ids(stream_id, check_script))
            .await;
    };
    let timeout = Duration::from_millis(handle.timeout_ms());
    let composition = handle.runtime().execute_script_in_request(
        Arc::clone(context),
        check_name,
        wrap_streaming_script(check_script),
        Some(RequestStream::id_only(stream_id.to_string())),
        Some(timeout),
    );
    if let Ok(result) = time::timeout(timeout + COMPOSITION_TIMEOUT_GRACE, composition).await {
        return result;
    }
    runtime.quarantine_if_runtime_matches(handle.idx(), handle.runtime());
    Err(RariError::timeout(format!(
        "Stream composition timed out after {} ms",
        timeout.as_millis()
    )))
}

/// Compose on the isolate before queueing the pump (RSC soft-nav needs notFound
/// before headers). HTML hard-nav prefers [`queue_streaming_script`] with compose
/// inlined in the pump so Suspense timers start without a Rust round-trip.
async fn compose_then_queue_streaming_script(
    runtime: &Arc<JsExecutionRuntime>,
    request_context: Option<Arc<RequestContext>>,
    script_name: String,
    stream_id: String,
    composition_script: String,
    pump_script: String,
    chunk_sender: mpsc::Sender<Result<Vec<u8>, RariError>>,
) -> Result<
    (Pin<Box<dyn Future<Output = Result<(), RariError>> + Send>>, StreamingSlotGuard),
    RariError,
> {
    let err_sender = chunk_sender.clone();
    let picked = match request_context.as_deref() {
        Some(ctx) => runtime.pick_runtime_for_request(ctx).await,
        None => runtime.pick_runtime_for_streaming().await,
    };
    let (handle, stream_lease) = match picked {
        Ok(picked) => picked,
        Err(e) => {
            let _ = err_sender.send(Err(e.clone())).await;
            return Err(e);
        }
    };

    let request_id = request_context.as_ref().map(|ctx| ctx.request_id().to_string());

    if let Some(context) = request_context.as_ref()
        && let Err(e) = handle.register_request_context(Arc::clone(context)).await
    {
        let _ = err_sender.send(Err(e.clone())).await;
        return Err(e);
    }

    let check_script = stream_composition_check_script(&composition_script);
    let check_name = format!("{script_name}_compose");
    let check_run = run_stream_composition(
        runtime,
        &handle,
        request_context.as_ref(),
        check_name,
        &stream_id,
        &check_script,
    )
    .await;
    let check_result = match check_run {
        Ok(result) => result,
        Err(e) => {
            if let Some(request_id) = request_id.as_deref() {
                let _ = handle.unregister_request_context(request_id).await;
            }
            let _ = err_sender.send(Err(e.clone())).await;
            return Err(e);
        }
    };
    if check_result.get("notFound").and_then(Value::as_bool).unwrap_or(false) {
        if let Some(request_id) = request_id.as_deref() {
            let _ = handle.unregister_request_context(request_id).await;
        }
        return Err(RariError::not_found("RARI_NOT_FOUND"));
    }
    if let Some(error) = check_result.get("error").and_then(Value::as_str) {
        if let Some(request_id) = request_id.as_deref() {
            let _ = handle.unregister_request_context(request_id).await;
        }
        let err = RariError::js_execution(format!("Stream composition failed: {error}"));
        let _ = err_sender.send(Err(err.clone())).await;
        return Err(err);
    }

    let wrapped = wrap_streaming_script(&pump_script);
    let completion = match handle
        .queue_script_for_streaming(
            stream_id,
            script_name,
            wrapped,
            chunk_sender,
            request_context.clone(),
        )
        .await
    {
        Ok(completion) => completion,
        Err(e) => {
            if let Some(request_id) = request_id.as_deref() {
                let _ = handle.unregister_request_context(request_id).await;
            }
            let _ = err_sender.send(Err(e.clone())).await;
            return Err(e);
        }
    };

    let completion = if let Some(request_id) = request_id {
        Box::pin(async move {
            let result = completion.await;
            let clear_result = handle.unregister_request_context(&request_id).await;
            result?;
            clear_result
        }) as Pin<Box<dyn Future<Output = Result<(), RariError>> + Send>>
    } else {
        completion
    };
    Ok((completion, stream_lease))
}

pub struct LayoutRenderer {
    pipelines: Arc<RenderPipelines>,
    html_cache: Arc<LayoutHtmlCache>,
}

impl LayoutRenderer {
    pub fn new(pipelines: Arc<RenderPipelines>) -> Self {
        Self { pipelines, html_cache: Arc::new(LayoutHtmlCache::new()) }
    }

    pub fn with_shared_cache(
        pipelines: Arc<RenderPipelines>,
        html_cache: Arc<LayoutHtmlCache>,
    ) -> Self {
        Self { pipelines, html_cache }
    }

    async fn rsc_runtime(&self) -> Result<Arc<JsExecutionRuntime>, RariError> {
        self.pipelines.ensure_flight_pipeline().await?;
        Ok(Arc::clone(self.pipelines.runtime()))
    }

    async fn streaming_runtime(&self) -> Result<Arc<JsExecutionRuntime>, RariError> {
        self.pipelines.ensure_streaming_pipeline().await?;
        Ok(Arc::clone(self.pipelines.runtime()))
    }

    pub fn create_shared_cache() -> Arc<LayoutHtmlCache> {
        Arc::new(LayoutHtmlCache::new())
    }

    pub fn create_shared_cache_from_config(
        layer: &CacheLayerConfig,
        registry: &CacheHandlerRegistry,
    ) -> Arc<LayoutHtmlCache> {
        Arc::new(LayoutHtmlCache::from_config(layer, registry))
    }

    pub async fn check_page_not_found(
        &self,
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
    ) -> Result<bool, RariError> {
        self.check_page_not_found_on(route_match, context, None).await
    }

    /// Prefer [`Self::check_page_not_found_on`] with a sticky runtime when the caller
    /// already holds a pool slot lease, using the pool here would re-acquire it and deadlock.
    pub async fn check_page_not_found_on(
        &self,
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        sticky_runtime: Option<&Arc<dyn JsRuntimeInterface>>,
    ) -> Result<bool, RariError> {
        let production = Config::get().is_some_and(Config::is_production);
        if production && route_exports::page_has_no_get_data(&route_match.route.file_path) {
            return Ok(false);
        }

        let page_props = utils::create_page_props(route_match, context)?;

        let page_file_path = match route_exports::built_module_path(&route_match.route.file_path)
            .await
        {
            Ok(Some(path)) => path,
            Ok(None) => return Ok(false),
            Err(error) => {
                tracing::warn!(page = %route_match.route.file_path, %error, "could not check built page");
                return Ok(false);
            }
        };

        let page_path = path_to_file_url(&page_file_path);

        let args = serde_json::json!({ "pagePath": page_path, "pageProps": page_props });
        let args_json = serde_json::to_string(&args)?;

        let result = if let Some(runtime) = sticky_runtime {
            runtime
                .execute_script_with_args(
                    "check_not_found".to_string(),
                    CHECK_NOT_FOUND_SCRIPT,
                    args_json,
                )
                .await?
        } else {
            self.pipelines
                .runtime()
                .execute_script_with_args(
                    "check_not_found".to_string(),
                    CHECK_NOT_FOUND_SCRIPT,
                    args_json,
                )
                .await?
        };

        if production
            && result.get("hasGetData").and_then(serde_json::Value::as_bool) == Some(false)
        {
            route_exports::remember_page_without_get_data(&route_match.route.file_path);
        }

        let not_found =
            result.get("notFound").and_then(serde_json::Value::as_bool).unwrap_or(false);

        Ok(not_found)
    }

    /// Renders the route's RSC payload. Binary Flight payloads come back byte for
    /// byte; text payloads come back as UTF-8.
    pub async fn render_route(
        &self,
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        request_context: Option<Arc<RequestContext>>,
    ) -> Result<Vec<u8>, RariError> {
        let loading_enabled = Config::get().map(|config| config.loading.enabled).unwrap_or(true);
        let loading_component_id = if loading_enabled {
            route_match.loading.as_ref().map(|entry| utils::create_component_id(&entry.file_path))
        } else {
            None
        };

        let payload = self
            .render_flight_payload(
                route_match,
                context,
                loading_component_id.as_deref(),
                request_context,
            )
            .await?;
        Ok(match payload {
            FlightPayload::Binary(bytes) => bytes,
            FlightPayload::Text(flight) => flight.into_bytes(),
        })
    }

    /// Composes and renders the route in one JS call. A binary payload is handed
    /// over as raw bytes through `op_rari_put_binary`, never as base64.
    async fn render_flight_payload(
        &self,
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        loading_component_id: Option<&str>,
        request_context: Option<Arc<RequestContext>>,
    ) -> Result<FlightPayload, RariError> {
        let flight_binary = runtime_ops::BinarySlot::new();
        let composed = Self::compose_route_script_inner(
            route_match,
            context,
            loading_component_id,
            loading_component_id.is_some(),
            false,
            false,
            true,
            Some(flight_binary.key()),
        )?;

        let runtime = self.rsc_runtime().await?;

        let recorder = request_context.clone();
        let result = if let Some(ctx) = request_context {
            let render_ctx = Arc::clone(&ctx);
            runtime
                .with_request_context(ctx, move |rt| async move {
                    Self::run_composition_on(rt, composed, Some(&render_ctx)).await
                })
                .await
        } else {
            match runtime.pick_runtime().await {
                Ok(handle) => {
                    let rt = Arc::clone(handle.runtime());
                    Self::run_composition_on(rt, composed, None).await
                }
                Err(e) => Err(e),
            }
        };
        let binary = flight_binary.take();
        let result = result?;
        if let Some(ctx) = recorder.as_deref() {
            let is_dynamic = result.get("is_dynamic").and_then(Value::as_bool).unwrap_or(true);
            let cache_tags = result
                .get("page_cache_tags")
                .and_then(Value::as_array)
                .map(|tags| {
                    tags.iter().filter_map(|tag| tag.as_str().map(str::to_string)).collect()
                })
                .unwrap_or_default();
            ctx.record_page_life(PageLife::from_json(result.get("page_life")));
            ctx.record_render(is_dynamic, cache_tags);
        }
        Self::nav_payload_from_result(result, binary)
    }

    pub async fn compose_route_for_action_refresh(
        &self,
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        request_context: Arc<RequestContext>,
        action_refresh_search: String,
    ) -> Result<(), RariError> {
        let loading_enabled = Config::get().map(|config| config.loading.enabled).unwrap_or(true);

        let loading_component_id = if loading_enabled {
            route_match
                .loading
                .as_ref()
                .map(|loading_entry| utils::create_component_id(&loading_entry.file_path))
        } else {
            None
        };

        let composed = Self::compose_route(
            route_match,
            context,
            loading_component_id.as_deref(),
            false,
            true,
            false,
        )?;

        let search_json = serde_json::to_string(&action_refresh_search)
            .map_err(|e| RariError::serialization(e.to_string()))?;

        let runtime = { self.rsc_runtime().await? };

        runtime
            .with_request_context(Arc::clone(&request_context), move |rt| async move {
                Self::run_action_refresh_scripts(&rt, search_json, composed, &request_context).await
            })
            .await
    }

    pub async fn compose_route_for_action_refresh_on(
        &self,
        runtime: &Arc<dyn JsRuntimeInterface>,
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        request_context: &RequestContext,
        action_refresh_search: String,
    ) -> Result<(), RariError> {
        let loading_enabled = Config::get().map(|config| config.loading.enabled).unwrap_or(true);

        let loading_component_id = if loading_enabled {
            route_match
                .loading
                .as_ref()
                .map(|loading_entry| utils::create_component_id(&loading_entry.file_path))
        } else {
            None
        };

        let composed = Self::compose_route_script_inner(
            route_match,
            context,
            loading_component_id.as_deref(),
            false,
            true,
            false,
            true,
            None,
        )?;

        let search_json = serde_json::to_string(&action_refresh_search)
            .map_err(|e| RariError::serialization(e.to_string()))?;

        Self::set_action_refresh_search(runtime, search_json).await?;
        composed
            .execute_on(runtime, "action_refresh_compose".to_string(), Some(request_context))
            .await?;
        Ok(())
    }

    async fn set_action_refresh_search(
        runtime: &Arc<dyn JsRuntimeInterface>,
        search_json: String,
    ) -> Result<(), RariError> {
        runtime
            .execute_script_with_args(
                "set_action_refresh_search".to_string(),
                SET_ACTION_REFRESH_SEARCH_SCRIPT,
                search_json,
            )
            .await?;
        Ok(())
    }

    async fn run_action_refresh_scripts(
        runtime: &Arc<dyn JsRuntimeInterface>,
        search_json: String,
        composed: ComposedRoute,
        request_context: &RequestContext,
    ) -> Result<(), RariError> {
        Self::set_action_refresh_search(runtime, search_json).await?;
        composed
            .execute_on(runtime, "action_refresh_compose".to_string(), Some(request_context))
            .await?;
        Ok(())
    }

    #[expect(clippy::too_many_lines)]
    pub async fn render_route_with_streaming(
        &self,
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        request_context: Option<Arc<RequestContext>>,
        return_flight_on_fallback: bool,
        metadata_rx: Option<oneshot::Receiver<Option<PageMetadata>>>,
    ) -> Result<RenderResult, RariError> {
        let cookie_header = request_context.as_deref().and_then(|ctx| ctx.cookie_header.as_deref());
        let header = |name: &str| context.headers.get(name).map(String::as_str);
        let origin = match Config::get() {
            Some(config) => config.origin_partition(header),
            None => header("host").map(str::to_string),
        };
        let cache_key =
            utils::generate_cache_key(route_match, context, cookie_header, origin.as_deref());
        let computed_since = request_context
            .as_deref()
            .map_or_else(ComputedSince::now, RequestContext::computed_since);
        let layout_cache_enabled =
            should_use_layout_html_cache(context, request_context.as_deref());

        if layout_cache_enabled
            && !return_flight_on_fallback
            && let Some((cached_html, cache_tags, page_life)) =
                self.html_cache.get_entry(cache_key).await
        {
            if let Some(ctx) = request_context.as_deref() {
                ctx.record_page_life(page_life);
                ctx.record_render(false, cache_tags);
            }
            return Ok(RenderResult::Static(cached_html));
        }

        let loading_enabled = Config::get().map(|config| config.loading.enabled).unwrap_or(true);

        let loading_component_id = if loading_enabled {
            if let Some(loading_entry) = &route_match.loading {
                let loading_id = utils::create_component_id(&loading_entry.file_path);
                Some(loading_id)
            } else {
                None
            }
        } else {
            None
        };

        let needs_streaming = loading_component_id.is_some();

        if return_flight_on_fallback {
            if needs_streaming {
                let (chunk_sender, chunk_receiver) =
                    mpsc::channel::<Result<Vec<u8>, RariError>>(128);

                let stream_id = Uuid::new_v4().to_string();
                let composition_script = Self::compose_route(
                    route_match,
                    context,
                    loading_component_id.as_deref(),
                    true,
                    true,
                    true,
                )?
                .for_request(request_context.as_deref());

                let pump_script = format!(
                    r"(async function() {{
                        {FIZZ_CHUNK_PUMP_HELPER}
                        try {{
                        const byStream = globalThis['~rari']?.capturedByStream;
                        const capturedElement = (byStream && __RARI_STREAM_ID__ in byStream)
                            ? byStream[__RARI_STREAM_ID__]
                            : undefined;
                        if (byStream && __RARI_STREAM_ID__ in byStream)
                            delete byStream[__RARI_STREAM_ID__];
                        const byStreamHead = globalThis['~rari']?.blockingHeadByStream;
                        if (byStreamHead && __RARI_STREAM_ID__ in byStreamHead)
                            delete byStreamHead[__RARI_STREAM_ID__];
                        if (!capturedElement) {{
                            throw new Error('[rari] RSC streaming nav: no captured element for stream');
                        }}

                        const pumpFlight = globalThis['~rari']?.pumpFlightStream;
                        if (typeof pumpFlight !== 'function') {{
                            throw new Error('[rari] pumpFlightStream not loaded');
                        }}

                        await pumpFlight(capturedElement, rariPumpFizzChunk);
                        }} catch(e) {{
                            console.error('[rari] RSC streaming navigation fatal error:', e);
                        }} finally {{
                            Deno.core.ops.op_fizz_done(__RARI_STREAM_ID__);
                        }}
                    }})()",
                );

                let runtime = self.streaming_runtime().await?;

                let (completion, stream_lease) = compose_then_queue_streaming_script(
                    &runtime,
                    request_context.clone(),
                    "rsc_streaming_nav".to_string(),
                    stream_id,
                    composition_script,
                    pump_script,
                    chunk_sender,
                )
                .await?;

                tokio::spawn(async move {
                    let _stream_lease = stream_lease;
                    if let Err(e) = completion.await {
                        tracing::error!("RSC streaming navigation failed: {e}");
                    }
                });

                return Ok(RenderResult::Chunked {
                    content_type: ChunkedContentType::Flight,
                    shell: Bytes::new(),
                    closing: Bytes::new(),
                    chunks: chunk_receiver,
                });
            }

            let flight_payload = self
                .render_flight_payload(
                    route_match,
                    context,
                    loading_component_id.as_deref(),
                    request_context,
                )
                .await?;

            match flight_payload {
                FlightPayload::Binary(bytes) => Ok(RenderResult::StaticBinary(bytes)),
                FlightPayload::Text(flight) => Ok(RenderResult::Static(flight)),
            }
        } else {
            let config =
                Config::get().ok_or_else(|| RariError::internal("Config not available"))?;

            if needs_streaming {
                let (chunk_sender, chunk_receiver) =
                    mpsc::channel::<Result<Vec<u8>, RariError>>(128);

                let stream_id = Uuid::new_v4().to_string();
                let shell = Bytes::from_static(b"<!DOCTYPE html>");
                let closing = Bytes::new();

                let route_match = route_match.clone();
                let mut context = context.clone();
                let loading_component_id = loading_component_id.clone();
                let config = config.clone();
                let request_context_for_stream = request_context.clone();

                let metadata_rx = metadata_rx;
                let pathname_json =
                    serde_json::to_string(&context.pathname).unwrap_or_else(|_| "null".to_string());

                let route_match_for_prep = route_match.clone();
                let runtime = self.streaming_runtime().await?;
                let head_content_json = {
                    let html_shell = HtmlShell::new(config.public_dir().clone());
                    let css_links = HtmlShell::css_links_for_route(&route_match_for_prep);
                    let cache_template = config.html_shell.cache_template;
                    let is_dev_mode = config.is_development();
                    let vite_host = config.vite.host.clone();
                    let vite_port = config.vite.port;
                    let template = html_shell
                        .load_template(cache_template, is_dev_mode, &vite_host, vite_port)
                        .await?;
                    let template = inject_css_links(&template, &css_links);

                    let head_content = HtmlShell::client_head_fragment(&template).to_string();

                    serde_json::to_string(&head_content).unwrap_or_else(|_| "\"\"".to_string())
                };

                tokio::spawn(async move {
                    let fallback_metadata = context.metadata.take();
                    let (meta_tx, meta_rx) = oneshot::channel::<String>();
                    runtime_ops::register_streaming_page_metadata(stream_id.clone(), meta_rx);

                    let metadata_to_json = |metadata: Option<PageMetadata>| -> String {
                        metadata
                            .and_then(|m| serde_json::to_string(&m).ok())
                            .unwrap_or_else(|| "{}".to_string())
                    };

                    if let Some(mut rx) = metadata_rx {
                        match rx.try_recv() {
                            Ok(metadata) => {
                                let _ = meta_tx.send(metadata_to_json(metadata));
                            }
                            Err(oneshot::error::TryRecvError::Empty) => {
                                tokio::spawn(async move {
                                    let metadata = match rx.await {
                                        Ok(metadata) => metadata,
                                        Err(_) => fallback_metadata,
                                    };
                                    let _ = meta_tx.send(metadata_to_json(metadata));
                                });
                            }
                            Err(oneshot::error::TryRecvError::Closed) => {
                                let _ = meta_tx.send(metadata_to_json(fallback_metadata));
                            }
                        }
                    } else {
                        let _ = meta_tx.send(metadata_to_json(fallback_metadata));
                    }

                    let composition_script = match Self::compose_route(
                        &route_match,
                        &context,
                        loading_component_id.as_deref(),
                        true,
                        true,
                        true,
                    ) {
                        Ok(composed) => composed.for_request(request_context_for_stream.as_deref()),
                        Err(e) => {
                            tracing::error!("Fizz streaming composition error: {e}");
                            runtime_ops::cancel_streaming_page_metadata(&stream_id);
                            let _ = chunk_sender
                                .send(Err(RariError::internal(format!(
                                    "Fizz streaming composition failed: {e}"
                                ))))
                                .await;
                            return;
                        }
                    };

                    let pump_script = format!(
                        r"(async function() {{
                        let caughtErrors = [];
                        {FIZZ_STREAM_ERROR_HELPER}
                        try {{
                        const metadataPromise = Deno.core.ops.op_streaming_page_metadata(__RARI_STREAM_ID__);
                        try {{
                            const compositionResult = await ({composition_script});
                            if (compositionResult?.notFound === true) {{
                                throw Object.assign(new Error('Not Found'), {{ digest: 'RARI_NOT_FOUND' }});
                            }}
                        }} catch (e) {{
                            console.error('[rari] Composition error in streaming:', e);
                            throw e;
                        }}

                        const byStream = globalThis['~rari']?.capturedByStream;
                        let capturedElement = (byStream && __RARI_STREAM_ID__ in byStream)
                            ? byStream[__RARI_STREAM_ID__]
                            : undefined;
                        if (byStream && __RARI_STREAM_ID__ in byStream)
                            delete byStream[__RARI_STREAM_ID__];
                        const byStreamHead = globalThis['~rari']?.blockingHeadByStream;
                        const blockingHead = (byStreamHead && __RARI_STREAM_ID__ in byStreamHead)
                            ? byStreamHead[__RARI_STREAM_ID__]
                            : '';
                        if (byStreamHead && __RARI_STREAM_ID__ in byStreamHead)
                            delete byStreamHead[__RARI_STREAM_ID__];
                        if (!capturedElement) {{
                            Deno.core.ops.op_fizz_done(__RARI_STREAM_ID__);
                            return;
                        }}

                        let pageMetadata = {{}};
                        try {{
                            const metaJson = await metadataPromise;
                            pageMetadata = JSON.parse(typeof metaJson === 'string' ? metaJson : '{{}}');
                        }} catch (_) {{
                            pageMetadata = {{}};
                        }}
                        if (pageMetadata && typeof pageMetadata === 'object' && Object.keys(pageMetadata).length > 0) {{
                            const inject = globalThis['~rari']?.injectMetadataIntoDocument;
                            if (typeof inject === 'function') {{
                                const injected = inject(capturedElement, pageMetadata);
                                capturedElement = (injected && typeof injected.then === 'function')
                                    ? await injected
                                    : injected;
                            }}
                        }}

                        const renderStreaming = globalThis['~rari']?.renderStreamingDocument;
                        if (typeof renderStreaming !== 'function') {{
                            throw new Error('[rari] streaming_fizz.ts not loaded');
                        }}

                        await renderStreaming({{
                            capturedElement,
                            headContent: (typeof blockingHead === 'string' ? blockingHead : '') + {head_content_json},
                            caughtErrors,
                            streamId: __RARI_STREAM_ID__,
                            pathname: {pathname_json},
                        }});

                        {FIZZ_STREAM_ERROR_INJECTION}

                        Deno.core.ops.op_fizz_done(__RARI_STREAM_ID__);

                        }} catch(outerError) {{
                            console.error('[rari] Fizz streaming pipeline fatal error:', outerError);
                            const displayError = caughtErrors.length > 0 ? caughtErrors[0] : outerError;
                            const errMsg = String(displayError?.message || outerError?.message || 'Unknown error').split('<').join('&lt;');
                            const errorHtml = '<!doctype html><html><head></head><body><div id=root><div class=rari-error style=color:red;border:1px_solid_red;padding:10px;border-radius:4px;background-color:#fff5f5><strong>Error loading content: </strong>' + errMsg + '</div></div></body></html>';
                            await Deno.core.ops.op_fizz_chunk(__RARI_STREAM_ID__, errorHtml);
                            Deno.core.ops.op_fizz_done(__RARI_STREAM_ID__);
                        }}
                    }})()",
                    );

                    match queue_streaming_script(
                        &runtime,
                        request_context_for_stream,
                        "fizz_direct_stream".to_string(),
                        stream_id.clone(),
                        pump_script,
                        chunk_sender.clone(),
                    )
                    .await
                    {
                        Ok((completion, stream_lease)) => {
                            let _stream_lease = stream_lease;
                            if let Err(e) = completion.await {
                                tracing::error!("Fizz direct streaming error: {e}");
                            }
                        }
                        Err(e) => {
                            tracing::error!("Fizz streaming queue error: {e}");
                            runtime_ops::cancel_streaming_page_metadata(&stream_id);
                            let _ = chunk_sender.send(Err(e)).await;
                        }
                    }
                });

                return Ok(RenderResult::Chunked {
                    content_type: ChunkedContentType::Html,
                    shell,
                    closing,
                    chunks: chunk_receiver,
                });
            }

            let html = {
                let composed = Self::compose_route(
                    route_match,
                    context,
                    loading_component_id.as_deref(),
                    loading_component_id.is_some(),
                    true,
                    false,
                )?;
                let composition_script = match request_context.as_deref() {
                    Some(ctx) if ctx.action_form_state.is_none() => composed.for_request(Some(ctx)),
                    _ => composed.inline(),
                };

                let route_match = route_match.clone();
                let config = config.clone();
                let request_context = request_context.clone();

                let request_id = request_context.as_deref().map(|ctx| ctx.request_id().to_string());
                let streamable =
                    request_context.as_deref().is_some_and(|ctx| ctx.action_form_state.is_none());
                let stream_id_js = if streamable { STATIC_STREAM_ID_FROM_REQUEST } else { "null" };
                let pathname_json =
                    serde_json::to_string(&context.pathname).unwrap_or_else(|_| "null".to_string());

                let prepared = {
                    let composition_script = composition_script.clone();
                    let runtime = self.streaming_runtime().await?;
                    async move {
                        let html_shell = Arc::new(HtmlShell::new(config.public_dir().clone()));
                        let css_links = HtmlShell::css_links_for_route(&route_match);
                        let cache_template = config.html_shell.cache_template;
                        let is_dev_mode = config.is_development();
                        let vite_host = config.vite.host.clone();
                        let vite_port = config.vite.port;
                        let template = html_shell
                            .load_template(cache_template, is_dev_mode, &vite_host, vite_port)
                            .await?;
                        let template = inject_css_links(&template, &css_links);

                        let head_content =
                            HtmlShell::client_head_fragment(&template).to_string();

                        let head_content_json = serde_json::to_string(&head_content)
                            .unwrap_or_else(|_| "\"\"".to_string());

                        let (html_slot, put_html) = match request_id {
                            Some(request_id) => (
                                runtime_ops::BinarySlot::with_key(
                                    runtime_ops::static_html_slot_key(&request_id),
                                ),
                                "Deno.core.ops.op_rari_put_static_html(globalThis['~rari'].currentRequestId(), html)"
                                    .to_string(),
                            ),
                            None => {
                                let slot = runtime_ops::BinarySlot::new();
                                let key = serde_json::to_string(slot.key())
                                    .unwrap_or_else(|_| "\"\"".to_string());
                                let put = format!(
                                    "Deno.core.ops.op_rari_put_binary({key}, html)"
                                );
                                (slot, put)
                            }
                        };
                        let html_slot = Arc::new(html_slot);

                        let script = format!(
                            r"(async function() {{
                        const __RARI_STREAM_ID__ = {stream_id_js};
                        let caughtErrors = [];
                        let streaming = false;
                        {FIZZ_STREAM_ERROR_HELPER}
                        const isNotFoundError = (error) =>
                            error?.digest === 'RARI_NOT_FOUND' || error?.message === 'RARI_NOT_FOUND';
                        try {{
                            let compositionResult;
                            try {{
                                compositionResult = await ({composition_script});
                            }} catch(e) {{
                                if (isNotFoundError(e)) {{
                                    return {{ ok: false, notFound: true }};
                                }}
                                console.error('[rari] Composition error in static:', e);
                            }}
                            if (compositionResult?.notFound === true) {{
                                return {{ ok: false, notFound: true }};
                            }}

                            const capturedElement = globalThis['~rari']?.capturedElement;
                            if (!capturedElement) {{
                                return {{ ok: false, error: 'No captured element' }};
                            }}

                            const blockingHead = globalThis['~rari']?.blockingHeadScriptsHtml ?? '';
                            globalThis['~rari'].blockingHeadScriptsHtml = '';

                            const renderStatic = globalThis['~rari']?.renderStaticDocument;
                            if (typeof renderStatic !== 'function') {{
                                return {{ ok: false, error: 'renderStaticDocument not loaded' }};
                            }}

                            const html = await renderStatic({{
                                capturedElement,
                                headContent: (typeof blockingHead === 'string' ? blockingHead : '') + {head_content_json},
                                caughtErrors,
                                streamId: __RARI_STREAM_ID__,
                                onStream: () => {{ streaming = true; }},
                                pathname: {pathname_json},
                            }});

                            if (html === null) {{
                                {FIZZ_STREAM_ERROR_INJECTION}
                                return {{ ok: true, streamed: true }};
                            }}

                            if (caughtErrors.some(isNotFoundError)) {{
                                return {{ ok: false, notFound: true }};
                            }}

                            {put_html};

                            const isDynamic = (globalThis['~rari']?.useCacheDynamicDepth ?? 0) > 0;
                            let pageCacheTags = [];
                            if (!isDynamic) {{
                                const tags = new Set(
                                    globalThis['~rari']?.pageCacheTags ? [...globalThis['~rari'].pageCacheTags] : [],
                                );
                                const fromRegistry = globalThis.__rariGetActiveUseCacheTags?.() ?? [];
                                for (const tag of fromRegistry)
                                    tags.add(tag);
                                pageCacheTags = [...tags];
                            }}

                            return {{ ok: true, isDynamic, pageCacheTags, pageLife: globalThis['~rari']?.pageLife?.() }};
                        }} catch(e) {{
                            if (streaming) throw e;
                            if (isNotFoundError(e) || caughtErrors.some(isNotFoundError)) {{
                                return {{ ok: false, notFound: true }};
                            }}
                            return {{ ok: false, error: String(e?.message || e) }};
                        }}
                    }})()",
                        );

                        Ok::<_, RariError>((
                            runtime,
                            html_shell,
                            css_links,
                            script,
                            html_slot,
                            cache_template,
                            is_dev_mode,
                            vite_host,
                            vite_port,
                        ))
                    }
                    .await?
                };

                let (
                    runtime,
                    html_shell,
                    css_links,
                    script,
                    html_slot,
                    cache_template,
                    is_dev_mode,
                    vite_host,
                    vite_port,
                ) = prepared;

                let finish_static = {
                    let html_shell = Arc::clone(&html_shell);
                    let css_links = css_links.clone();
                    let vite_host = vite_host.clone();
                    move |result: Value| {
                        let html_slot = Arc::clone(&html_slot);
                        let html_shell = Arc::clone(&html_shell);
                        let css_links = css_links.clone();
                        let vite_host = vite_host.clone();
                        async move {
                            if result.get("notFound").and_then(Value::as_bool).unwrap_or(false) {
                                return Err(RariError::not_found("RARI_NOT_FOUND"));
                            }

                            let ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
                            if !ok {
                                let err = result
                                    .get("error")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("unknown");
                                return Err(RariError::internal(format!(
                                    "Static document render failed: {err}"
                                )));
                            }

                            let html = html_slot
                                .take()
                                .map(|bytes| {
                                    String::from_utf8(bytes).unwrap_or_else(|error| {
                                        String::from_utf8_lossy(error.as_bytes()).into_owned()
                                    })
                                })
                                .ok_or_else(|| {
                                    RariError::internal(
                                        "Static document render returned no HTML".to_string(),
                                    )
                                })?;

                            let assembled = html_shell
                                .assemble_document(
                                    html,
                                    cache_template,
                                    is_dev_mode,
                                    &vite_host,
                                    vite_port,
                                    &css_links,
                                )
                                .await?;

                            let is_dynamic =
                                result.get("isDynamic").and_then(Value::as_bool).unwrap_or(false);

                            let page_cache_tags = if is_dynamic {
                                Vec::new()
                            } else {
                                result
                                    .get("pageCacheTags")
                                    .and_then(|v| {
                                        v.as_array().map(|arr| {
                                            arr.iter()
                                                .filter_map(|item| {
                                                    item.as_str().map(str::to_string)
                                                })
                                                .collect::<Vec<_>>()
                                        })
                                    })
                                    .unwrap_or_default()
                            };

                            let page_life = PageLife::from_json(result.get("pageLife"));

                            Ok((assembled, is_dynamic, page_cache_tags, page_life))
                        }
                    }
                };

                let script_name = "static_document_render".to_string();
                let result = match request_context {
                    Some(ctx) if ctx.action_form_state.is_none() => {
                        let (chunk_sender, mut chunk_receiver) =
                            mpsc::channel::<Result<Vec<u8>, RariError>>(128);
                        let stream =
                            RequestStream::with_sender(Uuid::new_v4().to_string(), chunk_sender);
                        let render_runtime = Arc::clone(&runtime);
                        let render = tokio::spawn(async move {
                            render_runtime
                                .execute_script_in_request(ctx, script_name, script, Some(stream))
                                .await
                        });
                        match await_document_or_stream(render, &mut chunk_receiver).await? {
                            StaticOutcome::Document(value) => value,
                            StaticOutcome::Streaming { first, still_running } => {
                                if let Some(render) = still_running {
                                    tokio::spawn(async move {
                                        match render.await {
                                            Ok(Err(e)) => {
                                                tracing::error!("Streamed render failed: {e}");
                                            }
                                            Err(e) => {
                                                tracing::error!("Streamed render task failed: {e}");
                                            }
                                            Ok(Ok(value)) => {
                                                if value.get("ok").and_then(Value::as_bool)
                                                    == Some(false)
                                                {
                                                    let error = value
                                                        .get("error")
                                                        .and_then(|error| error.as_str())
                                                        .unwrap_or("unknown");
                                                    tracing::error!(
                                                        "Streamed render failed: {error}"
                                                    );
                                                }
                                            }
                                        }
                                    });
                                }
                                let mut shell = DOCTYPE_SHELL.to_vec();
                                if let Some(first) = first {
                                    shell.extend_from_slice(&first);
                                }
                                return Ok(RenderResult::Chunked {
                                    content_type: ChunkedContentType::Html,
                                    shell: Bytes::from(shell),
                                    closing: Bytes::new(),
                                    chunks: chunk_receiver,
                                });
                            }
                        }
                    }
                    Some(ctx) => {
                        let script = with_render_cache(Some(&ctx), &script);
                        runtime
                            .with_request_context(
                                ctx,
                                |rt: Arc<dyn JsRuntimeInterface>| async move {
                                    rt.execute_script(script_name, script).await
                                },
                            )
                            .await?
                    }
                    None => {
                        let handle = runtime.pick_runtime().await?;
                        let script = with_render_cache(None, &script);
                        handle.runtime().execute_script(script_name, script).await?
                    }
                };

                finish_static(result).await?
            };

            let (html, mut is_dynamic_render, mut page_cache_tags, page_life) = html;
            let mut data_max_age =
                page_life.and_then(|life| life.max_age).map(|max_age| max_age.as_secs());
            if let Some(ctx) = request_context.as_deref() {
                ctx.record_page_life(page_life);
                data_max_age = ctx.page_max_age();
                ctx.record_render(is_dynamic_render, page_cache_tags.clone());
                if let Some(info) = ctx.render_cache_info() {
                    is_dynamic_render = info.is_dynamic;
                    page_cache_tags = info.cache_tags;
                }
            }

            if layout_cache_enabled && route_match.not_found.is_none() && !is_dynamic_render {
                let mut layout_cache_tags = page_cache_tags;
                for path in [&route_match.route.path, &route_match.pathname] {
                    if !layout_cache_tags.contains(path) {
                        layout_cache_tags.push(path.clone());
                    }
                }
                let route_max_age = Config::get().and_then(|config| {
                    RouteCachePolicy::server_ttl_from_cache_control(
                        config.get_cache_control_for_route(&route_match.pathname),
                    )
                });
                let _ = self
                    .html_cache
                    .insert_rendered_since(
                        cache_key,
                        html.clone(),
                        &layout_cache_tags,
                        route_max_age,
                        data_max_age,
                        computed_since,
                    )
                    .await;
            }

            Ok(RenderResult::Static(html))
        }
    }

    async fn run_composition_on(
        rt: Arc<dyn JsRuntimeInterface>,
        composed: ComposedRoute,
        request_context: Option<&RequestContext>,
    ) -> Result<Value, RariError> {
        let promise_result =
            composed.execute_on(&rt, "compose_and_render".to_string(), request_context).await?;

        if promise_result.get("notFound").and_then(Value::as_bool).unwrap_or(false) {
            return Err(RariError::not_found("RARI_NOT_FOUND"));
        }

        if promise_result.get("~promiseError").and_then(Value::as_bool) == Some(true) {
            let message =
                promise_result.get("error").and_then(Value::as_str).unwrap_or("unknown error");
            let stack = promise_result.get("stack").and_then(Value::as_str).unwrap_or("");
            tracing::error!("RSC composition failed: {message}\n{stack}");
            return Err(RariError::internal(format!("RSC composition failed: {message}")));
        }

        Ok(promise_result)
    }

    fn nav_payload_from_result(
        result: Value,
        binary: Option<Vec<u8>>,
    ) -> Result<FlightPayload, RariError> {
        if result.get("flight_binary").and_then(Value::as_bool) == Some(true) {
            let bytes = binary.ok_or_else(|| {
                RariError::internal("Composer reported a binary Flight payload but sent no bytes")
            })?;
            return Ok(FlightPayload::Binary(bytes));
        }

        Ok(FlightPayload::Text(Self::extract_flight_text(result)?))
    }

    fn extract_flight_text(mut result: Value) -> Result<String, RariError> {
        let Some(flight_text) = result.get_mut("flight_text") else {
            tracing::error!(
                "Failed to extract Flight text from result (keys: {:?})",
                result.as_object().map(|o| o.keys().collect::<Vec<_>>())
            );
            return Err(RariError::internal("No Flight text in render result"));
        };

        match flight_text.take() {
            Value::String(flight) if flight.trim().is_empty() => {
                Err(RariError::internal("No Flight text in render result"))
            }
            Value::String(flight) => Ok(flight),
            _ => Err(RariError::internal(
                "RSC render did not produce a Flight protocol string. The renderer may not be loaded."
                    .to_string(),
            )),
        }
    }

    pub fn compose_route_script(
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        loading_component_id: Option<&str>,
        use_suspense: bool,
        defer_flight: bool,
    ) -> Result<String, RariError> {
        Self::compose_route_script_with_stream(
            route_match,
            context,
            loading_component_id,
            use_suspense,
            defer_flight,
            false,
            true,
        )
    }

    pub fn compose_route(
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        loading_component_id: Option<&str>,
        use_suspense: bool,
        defer_flight: bool,
        capture_stream: bool,
    ) -> Result<ComposedRoute, RariError> {
        Self::compose_route_script_inner(
            route_match,
            context,
            loading_component_id,
            use_suspense,
            defer_flight,
            capture_stream,
            true,
            None,
        )
    }

    #[expect(clippy::fn_params_excessive_bools)]
    pub fn compose_route_script_with_stream(
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        loading_component_id: Option<&str>,
        use_suspense: bool,
        defer_flight: bool,
        capture_stream: bool,
        expand_root_layout: bool,
    ) -> Result<String, RariError> {
        Self::compose_route_script_inner(
            route_match,
            context,
            loading_component_id,
            use_suspense,
            defer_flight,
            capture_stream,
            expand_root_layout,
            None,
        )
        .map(|composed| composed.inline())
    }

    #[expect(clippy::too_many_lines, clippy::too_many_arguments, clippy::fn_params_excessive_bools)]
    fn compose_route_script_inner(
        route_match: &AppRouteMatch,
        context: &LayoutRenderContext,
        loading_component_id: Option<&str>,
        use_suspense: bool,
        defer_flight: bool,
        capture_stream: bool,
        expand_root_layout: bool,
        flight_binary_key: Option<&str>,
    ) -> Result<ComposedRoute, RariError> {
        let page_props = utils::create_page_props(route_match, context).map_err(|e| {
            tracing::error!(
                "Failed to create page props for route '{}': {}",
                route_match.route.path,
                e
            );
            RariError::internal(format!(
                "Failed to create page props for route '{}' (component: {}): {}",
                route_match.route.path, route_match.route.file_path, e
            ))
        })?;

        let page_props_value = serde_json::to_value(&page_props).map_err(|e| {
            tracing::error!(
                "Failed to serialize page props for route '{}': {}",
                route_match.route.path,
                e
            );
            RariError::internal(format!(
                "Failed to serialize page props for route '{}' (component: {}): {}",
                route_match.route.path, route_match.route.file_path, e
            ))
        })?;

        let template_key: Value =
            serde_json::from_str(&utils::template_key_json(context)).unwrap_or(Value::Null);

        let page_file_path = route_match
            .not_found
            .as_ref()
            .map_or(&route_match.route.file_path, |not_found| &not_found.file_path);

        let mut page_options = serde_json::json!({
            "pageComponentId": utils::create_component_id(page_file_path),
            "routeFilePath": utils::normalize_route_component_path(page_file_path),
        });

        if route_match.not_found.is_none()
            && let Some(loading_id) = loading_component_id
        {
            page_options["loadingComponentId"] = loading_id.into();
            page_options["useSuspense"] = use_suspense.into();
            if let Some(loading) = &route_match.loading {
                page_options["loadingFilePath"] =
                    utils::normalize_route_component_path(&loading.file_path).into();
            }
        }

        if route_match.not_found.is_none()
            && let Some(boundary) = &route_match.not_found_boundary
        {
            page_options["notFoundComponentId"] =
                utils::create_component_id(&boundary.file_path).into();
            page_options["notFoundFilePath"] =
                utils::normalize_route_component_path(&boundary.file_path).into();
        }

        let page_props_js =
            if route_match.not_found.is_some() { "{}" } else { "__rariRoute.pageProps" };

        let page_render_script = format!(
            r"
                const pageElement = globalThis['~rari'].createPageElement({{
                    ...{page_options},
                    pageProps: {page_props_js},
                    pageKey: __rariRoute.templateKey,
                }});
                timings.pageRender = performance.now() - startPageRender;
                "
        );
        let action_post_url =
            utils::format_action_post_url(&context.pathname, &context.search_params);

        let layouts: Vec<LayoutInfo> = route_match
            .layouts
            .iter()
            .map(|layout| LayoutInfo {
                component_id: utils::create_component_id(&layout.file_path),
                is_root: layout.is_root,
                file_path: layout.file_path.clone(),
                path: layout_segment_path(&layout.file_path),
            })
            .collect();

        let templates: Vec<ComponentRef> = route_match
            .templates
            .iter()
            .map(|template| ComponentRef {
                component_id: utils::create_component_id(&template.file_path),
                file_path: template.file_path.clone(),
            })
            .collect();

        let error_boundary = route_match.error.as_ref().map(|error| {
            let component_id = utils::create_client_component_id(&error.file_path);
            ComponentRef { component_id, file_path: error.file_path.clone() }
        });

        let metadata = context
            .metadata
            .as_ref()
            .and_then(|m| {
                serde_json::to_value(m)
                    .map_err(|e| {
                        tracing::debug!("Failed to serialize metadata: {}", e);
                        e
                    })
                    .ok()
            })
            .unwrap_or_else(|| serde_json::json!({}));

        let body = RouteComposer::format_compose_route_with_binary_key(
            &page_render_script,
            &layouts,
            &templates,
            "__rariRoute.pathname",
            "__rariRoute.templateKey",
            error_boundary.as_ref(),
            "__rariRoute.metadata",
            defer_flight,
            "__rariRoute.actionPostUrl",
            capture_stream,
            expand_root_layout,
            "__rariRoute.reuseLayoutPaths",
            "__rariRoute.flightBinaryKey",
        );

        let data = serde_json::json!({
            "pageProps": page_props_value,
            "pathname": context.pathname,
            "templateKey": template_key,
            "metadata": metadata,
            "actionPostUrl": action_post_url,
            "reuseLayoutPaths": context.reuse_layout_paths,
            "flightBinaryKey": flight_binary_key,
        });

        Ok(ComposedRoute { body, data: data.to_string() })
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;
    use crate::server::cache::handler::{NoOpCacheHandler, SetOutcome};

    #[test]
    fn nav_payload_uses_text_unless_the_composer_sent_binary() {
        let text = serde_json::json!({ "flight_text": "0:\"hello\"\n" });
        assert!(matches!(
            LayoutRenderer::nav_payload_from_result(text, None),
            Ok(FlightPayload::Text(flight)) if flight == "0:\"hello\"\n"
        ));

        let binary = serde_json::json!({ "flight_text": "", "flight_binary": true });
        assert!(matches!(
            LayoutRenderer::nav_payload_from_result(binary.clone(), Some(vec![0xff, 0x00, 0x0a])),
            Ok(FlightPayload::Binary(bytes)) if bytes == [0xff, 0x00, 0x0a]
        ));
        assert!(LayoutRenderer::nav_payload_from_result(binary, None).is_err());
    }

    #[tokio::test]
    async fn composed_route_data_survives_a_stale_ambient_request_id() {
        let runtime = Arc::new(JsExecutionRuntime::with_pool_size(None, 1));

        runtime
            .execute_script_in_request(
                Arc::new(RequestContext::new("/earlier".to_string())),
                "earlier_request".to_string(),
                "(async () => { Promise.reject(new Error('unhandled')); return true })()"
                    .to_string(),
                None,
            )
            .await
            .expect("earlier request should run");
        time::sleep(Duration::from_millis(30)).await;

        let composed = ComposedRoute {
            body: "{ pathname: __rariRoute?.pathname ?? null }".to_string(),
            data: serde_json::json!({ "pathname": "/about" }).to_string(),
        };
        let result = runtime
            .with_request_context(
                Arc::new(RequestContext::new("/about".to_string())),
                move |rt| async move { composed.execute_on(&rt, "compose".to_string(), None).await },
            )
            .await
            .expect("composition should run");

        assert_eq!(result, serde_json::json!({ "pathname": "/about" }));
    }

    #[tokio::test]
    async fn test_layout_handler_round_trip() {
        let cache = LayoutHtmlCache::new();
        let html = "<!DOCTYPE html><html><body>hi</body></html>".to_string();

        cache.insert(42, html.clone()).await.expect("insert");
        let got = cache.get(42).await.expect("get");
        assert_eq!(got, html);

        assert!(cache.get(9999).await.is_none());
    }

    #[tokio::test]
    async fn test_layout_clear() {
        let cache = LayoutHtmlCache::new();
        cache.insert(1, "one".to_string()).await.expect("insert");
        cache.insert(2, "two".to_string()).await.expect("insert");
        cache.insert(3, "three".to_string()).await.expect("insert");

        assert!(cache.get(1).await.is_some());
        assert!(cache.get(2).await.is_some());
        assert!(cache.get(3).await.is_some());

        cache.clear().await.expect("clear");

        assert!(cache.get(1).await.is_none());
        assert!(cache.get(2).await.is_none());
        assert!(cache.get(3).await.is_none());
    }

    #[tokio::test]
    async fn test_layout_with_noop_handler() {
        let cache = LayoutHtmlCache::with_handler(Arc::new(NoOpCacheHandler));

        cache.insert(1, "x".to_string()).await.expect("insert is no-op but Ok");
        assert!(cache.get(1).await.is_none());
        cache.clear().await.expect("clear is no-op but Ok");
    }

    #[tokio::test]
    async fn test_layout_custom_ttl_passes_through() {
        let handler = Arc::new(MemoryCacheHandler::default());
        let cache = LayoutHtmlCache::with_ttl(handler, 60);
        cache.insert(7, "alive".to_string()).await.expect("insert");
        assert!(cache.get(7).await.is_some());
    }

    #[tokio::test]
    async fn test_layout_route_max_age_clamps_ttl() {
        let handler = Arc::new(MemoryCacheHandler::default());
        let cache = LayoutHtmlCache::with_ttl(Arc::clone(&handler) as Arc<_>, 3600);

        // max-age=0: the entry would be born expired, so the write is skipped
        // entirely, nothing stored, nothing served.
        cache.insert_with_tags(1, "short-lived".to_string(), &[], Some(0)).await.expect("insert");
        assert!(cache.get(1).await.is_none());
        assert!(handler.is_empty(), "max-age=0 must not store an entry");

        // A max-age above the default is clamped down to it, never up.
        cache
            .insert_with_tags(2, "default-lived".to_string(), &[], Some(999_999))
            .await
            .expect("insert");
        assert!(cache.get(2).await.is_some());

        // No max-age keeps the layer default.
        cache.insert_with_tags(3, "default".to_string(), &[], None).await.expect("insert");
        assert!(cache.get(3).await.is_some());
    }

    #[tokio::test]
    async fn test_layout_cache_keeps_tags_and_skips_old_entries() {
        let handler = Arc::new(MemoryCacheHandler::default());
        let cache = LayoutHtmlCache::with_ttl(Arc::clone(&handler) as Arc<_>, 3600);

        let tags = vec!["posts".to_string(), "/blog".to_string()];
        cache
            .insert_with_tags(1, "<html>\nx</html>".to_string(), &tags, None)
            .await
            .expect("insert");
        assert_eq!(cache.get_with_tags(1).await, Some(("<html>\nx</html>".to_string(), tags)));

        handler
            .set(&LayoutHtmlCache::namespaced(2), b"<!DOCTYPE html><html></html>".to_vec(), 60)
            .await
            .expect("set");
        assert!(cache.get(2).await.is_none(), "an entry without tags is a miss");
    }

    #[tokio::test]
    async fn layout_html_rendered_before_a_revalidation_is_not_served_after_it() {
        let cache = LayoutHtmlCache::new();
        let tags = ["layout-race".to_string()];
        let render_started = shared_use_cache::revalidations();
        shared_use_cache::revalidate_tags(tags.clone());

        for (revalidations, expected) in
            [(render_started, None), (shared_use_cache::revalidations(), Some("html"))]
        {
            let since = ComputedSince { revalidations, at_ms: 0 };
            cache
                .insert_rendered_since(7, "html".to_string(), &tags, None, None, since)
                .await
                .expect("insert");
            assert_eq!(cache.get(7).await.as_deref(), expected);
        }
    }

    #[derive(Debug)]
    struct ReplacesEntryDuringFirstRead {
        entries: Arc<MemoryCacheHandler>,
        tags: Vec<String>,
        replaced: AtomicBool,
    }

    #[async_trait::async_trait]
    impl CacheHandler for ReplacesEntryDuringFirstRead {
        async fn get(&self, key: &str) -> Result<Option<Vec<u8>>, CacheError> {
            let observed = self.entries.get(key).await?;
            if !self.replaced.swap(true, Ordering::Relaxed) {
                LayoutHtmlCache::with_handler(Arc::clone(&self.entries) as Arc<_>)
                    .insert_with_tags(7, "fresh".to_string(), &self.tags, None)
                    .await?;
            }
            Ok(observed)
        }
        async fn set(
            &self,
            key: &str,
            value: Vec<u8>,
            ttl_secs: u64,
        ) -> Result<SetOutcome, CacheError> {
            self.entries.set(key, value, ttl_secs).await
        }
        async fn set_with_tags(
            &self,
            key: &str,
            value: Vec<u8>,
            ttl_secs: u64,
            tags: &[String],
        ) -> Result<SetOutcome, CacheError> {
            self.entries.set_with_tags(key, value, ttl_secs, tags).await
        }
        async fn invalidate(&self, key: &str) -> Result<bool, CacheError> {
            self.entries.invalidate(key).await
        }
        async fn invalidate_by_tag(&self, tag: &str) -> Result<(), CacheError> {
            self.entries.invalidate_by_tag(tag).await
        }
        async fn clear(&self) -> Result<(), CacheError> {
            self.entries.clear().await
        }
        fn get_all_keys(&self) -> Vec<String> {
            self.entries.get_all_keys()
        }
    }

    #[tokio::test]
    async fn rejecting_stale_layout_html_keeps_a_concurrent_replacement() {
        let tags = vec!["layout-replaced-during-read".to_string()];
        let cache = LayoutHtmlCache::with_handler(Arc::new(ReplacesEntryDuringFirstRead {
            entries: Arc::new(MemoryCacheHandler::default()),
            tags: tags.clone(),
            replaced: AtomicBool::new(false),
        }));
        cache.insert_with_tags(7, "stale".to_string(), &tags, None).await.expect("insert");
        shared_use_cache::revalidate_tags(tags);

        assert_eq!(cache.get(7).await, None);
        assert_eq!(cache.get(7).await.as_deref(), Some("fresh"));
    }

    #[tokio::test]
    async fn test_layout_invalidate_by_tag() {
        let cache = LayoutHtmlCache::new();
        cache
            .insert_with_tags(42, "tagged".to_string(), &["products".to_string()], None)
            .await
            .expect("insert");
        assert!(cache.get(42).await.is_some());

        cache.invalidate_by_tag("products").await.expect("invalidate");
        assert!(cache.get(42).await.is_none());
    }

    #[tokio::test]
    async fn test_layout_clear_removes_all_layout_keys() {
        let cache = LayoutHtmlCache::new();
        for i in 0..50 {
            cache.insert(i, format!("v{i}")).await.expect("insert");
        }
        cache.clear().await.expect("clear");
        for i in 0..50 {
            assert!(cache.get(i).await.is_none(), "key {i} survived clear");
        }
    }
}
