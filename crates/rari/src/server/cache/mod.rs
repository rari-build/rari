mod custom;
pub mod disk;
pub mod handler;
mod redis;
pub mod response;
pub mod revalidate;
pub mod static_layouts;
pub mod warmup;

use std::{env, sync::LazyLock};

pub use handler::*;
use uuid::Uuid;

use crate::server::middleware::request_context::RequestContext;

/// Entries refer to the assets of the build that made them, so builds never share.
static BUILD: LazyLock<String> = LazyLock::new(|| {
    env::current_dir()
        .ok()
        .and_then(|root| disk::build_id(&root.join(disk::DEFAULT_DIST_ROOT)))
        .unwrap_or_else(|| Uuid::new_v4().to_string())
});

fn layer_scope(layer: &str) -> String {
    format!("rari:cache:{}:{layer}", *BUILD)
}

/// Seconds the client router may reuse a page without asking the server again.
pub(crate) const STALE_TIME_HEADER: &str = "x-rari-stale-time";

pub(crate) fn merge_page_cache_tags(
    base_tags: Vec<String>,
    request_context: &RequestContext,
) -> Vec<String> {
    let page_cache_tags =
        request_context.render_cache_info().map(|info| info.cache_tags).unwrap_or_default();
    response::RouteCachePolicy::merge_cache_tags(base_tags, &page_cache_tags)
}
