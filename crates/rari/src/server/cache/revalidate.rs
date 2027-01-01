use std::sync::Arc;

use crate::{
    error::RariError,
    rendering::base::RenderPipelines,
    runtime::factory::JsRuntimeInterface,
    server::{ServerState, cache::response, middleware::request_context::Revalidation},
};

pub(crate) async fn invalidate_use_cache_entries(
    pipelines: &RenderPipelines,
    tag: Option<&str>,
    path: Option<&str>,
) -> Result<(), RariError> {
    let script = use_cache_invalidate_script(tag, path);
    pipelines.runtime().broadcast_transient_script("use_cache_invalidate", &script).await
}

pub(crate) async fn invalidate_use_cache_entries_on(
    sticky_runtime: &Arc<dyn JsRuntimeInterface>,
    tag: Option<&str>,
    path: Option<&str>,
) -> Result<(), RariError> {
    let script = use_cache_invalidate_script(tag, path);
    sticky_runtime.execute_script("use_cache_invalidate".to_string(), script).await.map(|_| ())
}

fn use_cache_invalidate_script(tag: Option<&str>, path: Option<&str>) -> String {
    let tag_literal = tag
        .and_then(|value| serde_json::to_string(value).ok())
        .unwrap_or_else(|| "undefined".to_string());
    let path_literal = path
        .and_then(|value| serde_json::to_string(value).ok())
        .unwrap_or_else(|| "undefined".to_string());

    format!(
        "(async () => {{
            const invalidateDirect = globalThis.__rariInvalidateUseCache;
            const invalidateBridge = globalThis['~rari']?.invalidateUseCache;
            if (typeof invalidateDirect === 'function') {{
                if ({tag_literal} !== undefined)
                    await invalidateDirect({tag_literal});
                if ({path_literal} !== undefined)
                    await invalidateDirect({path_literal});
                return;
            }}
            if (typeof invalidateBridge === 'function') {{
                await invalidateBridge({{ tag: {tag_literal}, path: {path_literal} }});
            }}
        }})()"
    )
}

pub(crate) async fn invalidate_route_caches(
    state: &ServerState,
    path: &str,
) -> Result<(), RariError> {
    invalidate_route_caches_inner(state, path, None).await
}

/// Like [`invalidate_route_caches`], but runs use-cache invalidation on `sticky_runtime`
/// instead of broadcasting (avoids re-entering a held pool slot lease).
pub(crate) async fn invalidate_route_caches_on(
    state: &ServerState,
    path: &str,
    sticky_runtime: &Arc<dyn JsRuntimeInterface>,
) -> Result<(), RariError> {
    invalidate_route_caches_inner(state, path, Some(sticky_runtime)).await
}

async fn invalidate_route_caches_inner(
    state: &ServerState,
    path: &str,
    sticky_runtime: Option<&Arc<dyn JsRuntimeInterface>>,
) -> Result<(), RariError> {
    state.response_cache.invalidate(path).await;
    state.response_cache.invalidate_by_tag(path).await;
    response::invalidate_static_fast_cache_for_path(&state.static_fast_cache, path);

    let use_cache_result = if let Some(runtime) = sticky_runtime {
        invalidate_use_cache_entries_on(runtime, None, Some(path)).await
    } else {
        invalidate_use_cache_entries(&state.pipelines, None, Some(path)).await
    };
    if let Err(e) = &use_cache_result {
        tracing::warn!(error = %e, path = %path, "use cache invalidate failed during route cache invalidation");
    }

    let rsc_cache_key =
        response::ResponseCache::generate_cache_key_with_mode(path, None, Some("rsc"), None);
    state.response_cache.invalidate(&rsc_cache_key).await;

    for key in state.response_cache.get_all_keys() {
        if response::ResponseCache::cache_key_matches_route(&key, path) {
            state.response_cache.invalidate(&key).await;
        }
    }

    state.layout_html_cache.clear().await.map_err(|e| {
        tracing::warn!(
            error = %e,
            path = %path,
            "layout_html_cache.clear failed during route cache invalidation"
        );
        RariError::from(format!("layout cache clear error: {e}"))
    })?;
    use_cache_result
}

pub(crate) async fn apply_revalidations(
    state: &ServerState,
    revalidations: &[Revalidation],
    sticky_runtime: Option<&Arc<dyn JsRuntimeInterface>>,
) {
    for revalidation in revalidations {
        match revalidation {
            Revalidation::Path(path) => {
                let result = match sticky_runtime {
                    Some(runtime) => invalidate_route_caches_on(state, path, runtime).await,
                    None => invalidate_route_caches(state, path).await,
                };
                if let Err(error) = result {
                    tracing::warn!(error = %error, path = %path, "revalidatePath cache invalidation failed");
                }
            }
            Revalidation::Tag(tag) => {
                state.response_cache.invalidate_by_tag(tag).await;
                response::clear_static_fast_cache(&state.static_fast_cache);
                if let Err(error) = state.layout_html_cache.clear().await {
                    tracing::warn!(error = %error, tag = %tag, "revalidateTag layout cache clear failed");
                }
            }
        }
    }
}
