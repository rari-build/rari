use std::{path::PathBuf, sync::Arc};

use bytes::Bytes;
use serde::Deserialize;
use tokio::sync::Mutex;

pub mod request;

use crate::{
    RenderEngine,
    rendering::{base::RenderPipelines, layout::LayoutHtmlCache},
    server::{
        cache::{
            CacheHandlerRegistry,
            handler::CacheHandler,
            response::{ResponseCache, StaticFastCache},
            static_layouts::StaticLayouts,
        },
        config::Config,
        image::ImageOptimizer,
        og::OgImageGenerator,
        routing::{ApiRouteHandler, AppIconEntry, AppRouter},
    },
};
#[cfg(test)]
use crate::{
    runtime::JsExecutionRuntime,
    server::cache::{handler::MemoryCacheHandler, response::CacheConfig},
};

/// Single-entry cache for the production fallback HTML shell.
///
/// The served body is a generated minimal document (with client asset tags),
/// identical for every request path, so a per-path map only accumulates copies
/// of the same page, growing without bound under path-diverse traffic (e.g. a
/// crawler walking unknown URLs). One shared `Bytes` serves every path; `clear`
/// forces regeneration on the next request.
///
/// `clear` bumps a generation so an in-flight disk read that started before
/// the clear cannot repopulate the cache via [`Self::set_if_generation`].
#[derive(Clone, Default)]
pub struct FallbackHtmlCache(Arc<parking_lot::RwLock<FallbackHtmlCacheState>>);

#[derive(Default)]
struct FallbackHtmlCacheState {
    html: Option<Bytes>,
    generation: u64,
}

impl FallbackHtmlCache {
    #[must_use]
    pub fn get(&self) -> Option<Bytes> {
        self.0.read().html.clone()
    }

    #[must_use]
    pub fn generation(&self) -> u64 {
        self.0.read().generation
    }

    pub fn set(&self, html: Bytes) {
        self.0.write().html = Some(html);
    }

    /// Store `html` only if `generation` still matches. Returns whether the
    /// value was stored. Use after a cache miss: capture [`Self::generation`]
    /// before the async disk read, then call this with that snapshot.
    pub fn set_if_generation(&self, html: Bytes, generation: u64) -> bool {
        let mut state = self.0.write();
        if state.generation != generation {
            return false;
        }
        state.html = Some(html);
        true
    }

    pub fn clear(&self) {
        let mut state = self.0.write();
        state.html = None;
        state.generation = state.generation.wrapping_add(1);
    }
}

#[derive(Clone)]
#[non_exhaustive]
pub struct ServerState {
    /// Exclusive access for dev-time component registration and HMR only.
    pub renderer: Arc<Mutex<RenderEngine>>,
    /// The runtime and pipeline handle for requests: shared without a lock.
    pub pipelines: Arc<RenderPipelines>,
    pub config: Arc<Config>,
    pub app_router: Option<Arc<AppRouter>>,
    pub api_route_handler: Option<Arc<ApiRouteHandler>>,
    pub html_cache: FallbackHtmlCache,
    pub layout_html_cache: Arc<LayoutHtmlCache>,
    pub response_cache: Arc<ResponseCache>,
    pub static_fast_cache: Arc<StaticFastCache>,
    pub static_layouts: Arc<StaticLayouts>,
    pub og_generator: Option<Arc<OgImageGenerator>>,
    pub app_icons: Arc<Vec<AppIconEntry>>,
    pub project_root: PathBuf,
    pub image_optimizer: Option<Arc<ImageOptimizer>>,
    pub cache_registry: Arc<CacheHandlerRegistry>,
    pub image_handler: Arc<dyn CacheHandler>,
}

#[cfg(test)]
impl ServerState {
    pub(crate) fn for_tests(config: Config) -> Self {
        let render_engine = RenderEngine::new(Arc::new(JsExecutionRuntime::new(None)));

        Self {
            pipelines: Arc::clone(&render_engine.pipelines),
            renderer: Arc::new(Mutex::new(render_engine)),
            config: Arc::new(config),
            app_router: None,
            api_route_handler: None,
            html_cache: FallbackHtmlCache::default(),
            layout_html_cache: Arc::new(LayoutHtmlCache::new()),
            response_cache: Arc::new(ResponseCache::new(CacheConfig::default())),
            static_fast_cache: Arc::new(StaticFastCache::new()),
            static_layouts: Arc::default(),
            og_generator: None,
            app_icons: Arc::new(Vec::new()),
            project_root: PathBuf::from("."),
            image_optimizer: None,
            cache_registry: Arc::new(CacheHandlerRegistry::default_with_memory()),
            image_handler: Arc::new(MemoryCacheHandler::default()),
        }
    }
}

#[derive(Debug, Deserialize)]
#[non_exhaustive]
pub struct RegisterRequest {
    pub component_id: String,
    pub component_code: String,
}

#[derive(Debug, Deserialize)]
#[non_exhaustive]
pub struct RegisterClientRequest {
    pub component_id: String,
    pub file_path: String,
    pub export_name: String,
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn test_fallback_html_cache_single_shared_entry() {
        // Regression: the fallback body is path-independent, so the cache
        // holds exactly one copy shared by every reader (Bytes refcount, no
        // per-path duplication) until cleared.
        let cache = FallbackHtmlCache::default();
        assert!(cache.get().is_none());

        cache.set(Bytes::from("<html>fallback</html>"));

        let a = cache.get().expect("cached");
        let b = cache.get().expect("cached");
        assert_eq!(a, b);
        assert_eq!(a.as_ptr(), b.as_ptr(), "readers must share one buffer, not copies");

        cache.set(Bytes::from("<html>updated</html>"));
        assert_eq!(cache.get().expect("cached"), Bytes::from("<html>updated</html>"));

        cache.clear();
        assert!(cache.get().is_none());
    }

    #[test]
    fn test_fallback_html_cache_ignores_stale_fill_after_clear() {
        let cache = FallbackHtmlCache::default();
        let generation = cache.generation();

        cache.set(Bytes::from("<html>old</html>"));
        cache.clear();

        assert!(
            !cache.set_if_generation(Bytes::from("<html>stale</html>"), generation),
            "fill started before clear must not repopulate"
        );
        assert!(cache.get().is_none());

        assert!(cache.set_if_generation(Bytes::from("<html>fresh</html>"), cache.generation()));
        assert_eq!(cache.get().expect("cached"), Bytes::from("<html>fresh</html>"));
    }
}
