pub mod disk;
pub mod handler;
pub mod response;
pub mod revalidate;
pub mod warmup;

pub use handler::*;

use crate::server::middleware::request_context::RequestContext;

pub(crate) fn merge_page_cache_tags(
    base_tags: Vec<String>,
    request_context: &RequestContext,
) -> Vec<String> {
    let page_cache_tags =
        request_context.render_cache_info().map(|info| info.cache_tags).unwrap_or_default();
    response::RouteCachePolicy::merge_cache_tags(base_tags, &page_cache_tags)
}
