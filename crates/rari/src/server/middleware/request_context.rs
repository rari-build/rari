use std::{
    fmt::{Formatter, Result as FmtResult},
    mem,
    string::ToString,
    sync::{Arc, OnceLock, atomic::AtomicUsize},
    time::{Duration, Instant},
};

use axum::http::{HeaderMap, HeaderName, HeaderValue};
use bytes::Bytes;
use dashmap::DashMap;
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserializer, de::Visitor};
use serde_json::Value;
use tokio::sync::Mutex as TokioMutex;
use uuid::Uuid;

use crate::{
    error::RariError,
    runtime::shared_use_cache::{self, ComputedSince},
    server::{
        cache::{
            CacheHandlerRegistry, MemoryCacheHandler,
            handler::CacheHandler,
            response::{header_map_serde, instant_serde},
        },
        config::{CACHE_LAYER_FETCH, CacheLayerConfig},
        host::utils::{client::get_http_client, http},
        middleware::request::X_RARI_CSP_NONCE,
    },
};

fn deserialize_max_age<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<i64>, D::Error> {
    struct MaxAge;

    impl<'de> Visitor<'de> for MaxAge {
        type Value = Option<i64>;

        fn expecting(&self, formatter: &mut Formatter<'_>) -> FmtResult {
            formatter.write_str("a number of seconds")
        }

        fn visit_none<E>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_some<D: Deserializer<'de>>(
            self,
            deserializer: D,
        ) -> Result<Self::Value, D::Error> {
            deserializer.deserialize_any(self)
        }

        fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
            Ok(Some(value))
        }

        fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
            Ok(Some(i64::try_from(value).unwrap_or(i64::MAX)))
        }

        #[expect(clippy::cast_possible_truncation, reason = "max-age is whole seconds")]
        fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E> {
            Ok(Some(value.trunc() as i64))
        }
    }

    deserializer.deserialize_option(MaxAge)
}

#[derive(Clone, Debug, serde::Deserialize)]
#[non_exhaustive]
pub struct PendingCookie {
    pub name: String,
    pub value: String,
    pub path: Option<String>,
    pub domain: Option<String>,
    pub expires: Option<String>,
    #[serde(rename = "maxAge", default, deserialize_with = "deserialize_max_age")]
    pub max_age: Option<i64>,
    #[serde(rename = "httpOnly", default)]
    pub http_only: bool,
    #[serde(default)]
    pub secure: bool,
    #[serde(rename = "sameSite")]
    pub same_site: Option<String>,
    pub priority: Option<String>,
    #[serde(default)]
    pub partitioned: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub struct PendingCookieKey {
    pub name: String,
    pub path: Option<String>,
    pub domain: Option<String>,
}

impl PendingCookieKey {
    pub fn new(name: &str, path: Option<&str>, domain: Option<&str>) -> Self {
        Self {
            name: name.to_string(),
            path: path.map(ToString::to_string),
            domain: domain.map(ToString::to_string),
        }
    }
}

#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct CachedFetchResult {
    pub body: Bytes,
    pub status: u16,
    pub headers: HeaderMap,
    pub cached_at: Instant,
    pub was_cached: bool,
    pub tags: Vec<String>,
    pub(crate) since: ComputedSince,
}

impl CachedFetchResult {
    /// 5xx responses are never cached: a transient backend error cached here
    /// is replayed to every render for the TTL (default 60s), turning a blip
    /// into a minute of failures. 4xx stays cacheable, a missing article is
    /// stable data worth deduplicating.
    fn is_cacheable(&self) -> bool {
        self.status < 500
    }

    fn is_current(&self, tags: &[String]) -> bool {
        shared_use_cache::tags_unchanged_since(tags, self.since.revalidations)
    }

    fn add_tags(&mut self, tags: &[String]) {
        self.tags =
            RequestContext::merge_and_sort_tags(mem::take(&mut self.tags), tags.iter().cloned());
    }
}

type InFlightFetches =
    Arc<DashMap<String, Arc<TokioMutex<Option<Result<CachedFetchResult, RariError>>>>>>;

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredFetchHeader {
    status: u16,
    #[serde(with = "header_map_serde")]
    headers: HeaderMap,
    #[serde(with = "instant_serde")]
    cached_at: Instant,
    tags: Vec<String>,
    revalidations: u64,
    started_at_ms: u64,
}

/// Results of cacheable `fetch` calls, kept by the handler of `cache.layers.fetch`.
pub struct GlobalFetchCache {
    handler: Arc<dyn CacheHandler>,
    default_ttl_secs: u64,
}

impl GlobalFetchCache {
    const KEY_PREFIX: &'static str = "fetch:";

    fn new(handler: Arc<dyn CacheHandler>, default_ttl_secs: u64) -> Self {
        Self { handler, default_ttl_secs }
    }

    fn from_config(layer: &CacheLayerConfig, registry: &CacheHandlerRegistry) -> Self {
        Self::new(registry.resolve_layer(CACHE_LAYER_FETCH, layer), layer.default_ttl_secs)
    }

    fn ttl(&self, options: &FxHashMap<String, String>) -> Duration {
        options
            .get("cacheTTLMs")
            .and_then(|ttl| ttl.parse().ok())
            .map_or(Duration::from_secs(self.default_ttl_secs), Duration::from_millis)
    }

    async fn get(&self, key: &str) -> Option<CachedFetchResult> {
        let revalidations_before_read = shared_use_cache::revalidations();
        let stored = match self.handler.get(&format!("{}{key}", Self::KEY_PREFIX)).await {
            Ok(stored) => stored?,
            Err(error) => {
                tracing::debug!(%error, "fetch cache get failed");
                return None;
            }
        };
        let header_len = stored.iter().position(|&byte| byte == b'\n')?;
        let header: StoredFetchHeader = serde_json::from_slice(&stored[..header_len]).ok()?;
        let result = CachedFetchResult {
            body: Bytes::from(stored).slice(header_len + 1..),
            status: header.status,
            headers: header.headers,
            cached_at: header.cached_at,
            was_cached: true,
            tags: header.tags,
            since: ComputedSince {
                revalidations: if self.handler.is_shared() {
                    revalidations_before_read
                } else {
                    header.revalidations
                },
                at_ms: header.started_at_ms,
            },
        };
        result.is_current(&result.tags).then_some(result)
    }

    /// Kept for at least the layer's default, as another caller may allow a longer age.
    async fn put(&self, key: &str, result: &CachedFetchResult, ttl: Duration) {
        if !result.is_cacheable() {
            return;
        }
        let header = StoredFetchHeader {
            status: result.status,
            headers: result.headers.clone(),
            cached_at: result.cached_at,
            tags: result.tags.clone(),
            revalidations: result.since.revalidations,
            started_at_ms: result.since.at_ms,
        };
        let Ok(mut stored) = serde_json::to_vec(&header) else { return };
        stored.push(b'\n');
        stored.extend_from_slice(&result.body);

        let ttl_secs = ttl.as_millis().div_ceil(1000).try_into().unwrap_or(u64::MAX);
        let outcome = self
            .handler
            .set_computed(
                &format!("{}{key}", Self::KEY_PREFIX),
                stored,
                ttl_secs.max(self.default_ttl_secs),
                &result.tags,
                result.since,
            )
            .await;
        if let Err(error) = outcome {
            tracing::debug!(%error, "fetch cache set failed");
        }
    }

    /// Adds a caller's tags to a cached result. `None` if one of them may have been
    /// revalidated since, which a shared entry cannot tell for tags it was stored without.
    async fn with_tags(
        &self,
        key: &str,
        mut cached: CachedFetchResult,
        tags: &[String],
        ttl: Duration,
    ) -> Option<CachedFetchResult> {
        if tags.iter().all(|tag| cached.tags.contains(tag)) {
            return Some(cached);
        }
        if self.handler.is_shared() || !cached.is_current(tags) {
            return None;
        }
        cached.add_tags(tags);
        self.put(key, &cached, ttl).await;
        Some(cached)
    }
}

static GLOBAL_FETCH_CACHE: OnceLock<Arc<GlobalFetchCache>> = OnceLock::new();

static GLOBAL_IN_FLIGHT_FETCHES: OnceLock<InFlightFetches> = OnceLock::new();

/// Install the process-wide fetch cache from `cache.layers.fetch`.
/// Must run once at server boot before any `RequestContext` is created.
pub fn init_global_fetch_cache(
    layer: &CacheLayerConfig,
    registry: &CacheHandlerRegistry,
) -> Result<(), RariError> {
    let cache = Arc::new(GlobalFetchCache::from_config(layer, registry));
    GLOBAL_FETCH_CACHE.set(cache).map_err(|_| {
        RariError::configuration(
            "fetch cache already initialized before server startup; cache.layers.fetch was not applied"
                .to_string(),
        )
    })
}

fn global_fetch_cache() -> Arc<GlobalFetchCache> {
    Arc::clone(GLOBAL_FETCH_CACHE.get_or_init(|| {
        let layer = CacheLayerConfig::default();
        let handler = MemoryCacheHandler::with_config(&layer.memory_config());
        Arc::new(GlobalFetchCache::new(Arc::new(handler), layer.default_ttl_secs))
    }))
}

fn global_in_flight_fetches() -> InFlightFetches {
    Arc::clone(GLOBAL_IN_FLIGHT_FETCHES.get_or_init(|| Arc::new(DashMap::new())))
}

struct FetchCleanupGuard {
    in_flight_fetches: InFlightFetches,
    cache_key: String,
    armed: bool,
}

impl FetchCleanupGuard {
    fn new(in_flight_fetches: InFlightFetches, cache_key: String) -> Self {
        Self { in_flight_fetches, cache_key, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for FetchCleanupGuard {
    fn drop(&mut self) {
        if self.armed {
            self.in_flight_fetches.remove(&self.cache_key);
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct RenderCacheInfo {
    pub is_dynamic: bool,
    pub cache_tags: Vec<String>,
}

/// How long a page may be kept, from the `cacheLife` of the cached functions it used.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct PageLife {
    /// How long the server may keep the page from now on. `None` if it used no cached function.
    pub max_age: Option<Duration>,
    /// Seconds a browser may reuse the page without asking the server. Zero means never.
    pub stale: u64,
}

impl PageLife {
    pub fn from_json(life: Option<&Value>) -> Option<Self> {
        let life = life?;
        let seconds = |name: &str| Duration::try_from_secs_f64(life.get(name)?.as_f64()?).ok();
        Some(Self { max_age: seconds("maxAge"), stale: seconds("stale")?.as_secs() })
    }
}

/// A `PageLife` as a point in time, because the page may be stored much later.
#[derive(Clone, Copy)]
struct PageDeadline {
    expires_at: Option<Instant>,
    stale: u64,
}

impl PageDeadline {
    fn from_now(life: PageLife) -> Self {
        let expires_at = life.max_age.and_then(|max_age| Instant::now().checked_add(max_age));
        Self { expires_at, stale: life.stale }
    }

    fn earliest(self, other: Self) -> Self {
        Self {
            expires_at: [self.expires_at, other.expires_at].into_iter().flatten().min(),
            stale: self.stale.min(other.stale),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum Revalidation {
    Tag(String),
    Path(String),
}

pub struct RequestContext {
    render_cache_info: Mutex<Option<RenderCacheInfo>>,
    metadata_cache_info: Mutex<Option<RenderCacheInfo>>,
    page_deadline: Mutex<Option<PageDeadline>>,
    runtime_slot: OnceLock<usize>,
    running_parts: Arc<AtomicUsize>,
    route_data: Mutex<Option<String>>,
    action_body: Mutex<Option<Vec<u8>>>,
    action_call: Mutex<Option<String>>,
    revalidations: Mutex<Vec<Revalidation>>,
    fetch_cache: Arc<GlobalFetchCache>,
    fetch_tags: Mutex<Vec<String>>,
    in_flight_fetches: InFlightFetches,
    request_id: String,
    start_time: Instant,
    computed_since: ComputedSince,
    route_path: String,
    pub cookie_header: Option<String>,
    pub request_headers: FxHashMap<String, String>,
    pub skip_layout_html_cache: bool,
    pub pending_cookies: Arc<DashMap<PendingCookieKey, PendingCookie>>,
    pub function_cache: Arc<DashMap<String, Value>>,
    pub action_form_state: Option<Value>,
    pub csp_nonce: Option<String>,
}

impl RequestContext {
    pub fn new(route_path: String) -> Self {
        Self {
            render_cache_info: Mutex::new(None),
            metadata_cache_info: Mutex::new(None),
            page_deadline: Mutex::new(None),
            runtime_slot: OnceLock::new(),
            running_parts: Arc::new(AtomicUsize::new(0)),
            route_data: Mutex::new(None),
            action_body: Mutex::new(None),
            action_call: Mutex::new(None),
            revalidations: Mutex::new(Vec::new()),
            fetch_cache: global_fetch_cache(),
            fetch_tags: Mutex::new(Vec::new()),
            in_flight_fetches: global_in_flight_fetches(),
            request_id: Uuid::new_v4().to_string(),
            start_time: Instant::now(),
            computed_since: ComputedSince::now(),
            route_path,
            cookie_header: None,
            request_headers: FxHashMap::default(),
            skip_layout_html_cache: false,
            pending_cookies: Arc::new(DashMap::new()),
            function_cache: Arc::new(DashMap::new()),
            action_form_state: None,
            csp_nonce: None,
        }
    }

    #[must_use]
    pub fn with_cookies(mut self, cookie_header: Option<String>) -> Self {
        self.cookie_header = cookie_header;
        self
    }

    #[must_use]
    pub fn with_http_headers(mut self, mut headers: FxHashMap<String, String>) -> Self {
        self.cookie_header = headers.get("cookie").cloned();
        self.csp_nonce = headers.remove(X_RARI_CSP_NONCE);
        self.request_headers = http::filter_headers_for_components(headers);
        self
    }

    #[must_use]
    pub fn without_layout_html_cache(mut self) -> Self {
        self.skip_layout_html_cache = true;
        self
    }

    #[must_use]
    pub fn with_action_form_state(mut self, form_state: Option<Value>) -> Self {
        self.action_form_state = form_state;
        self
    }

    #[must_use]
    pub fn with_csp_nonce(mut self, nonce: Option<String>) -> Self {
        self.csp_nonce = nonce;
        self
    }

    pub fn record_render(&self, is_dynamic: bool, cache_tags: Vec<String>) {
        let cache_tags = Self::merge_and_sort_tags(cache_tags, self.fetch_tags.lock().clone());
        let metadata = self.metadata_cache_info.lock().clone();
        let info = match metadata {
            Some(metadata) => RenderCacheInfo {
                is_dynamic: is_dynamic || metadata.is_dynamic,
                cache_tags: Self::merge_and_sort_tags(cache_tags, metadata.cache_tags),
            },
            None => RenderCacheInfo { is_dynamic, cache_tags },
        };
        *self.render_cache_info.lock() = Some(info);
    }

    /// What `generateMetadata` read. The page it belongs to can only be cached if both allow it.
    pub fn record_metadata(&self, is_dynamic: bool, cache_tags: Vec<String>) {
        *self.metadata_cache_info.lock() = Some(RenderCacheInfo { is_dynamic, cache_tags });
    }

    pub fn record_page_life(&self, life: Option<PageLife>) {
        let Some(life) = life else { return };
        let recorded = PageDeadline::from_now(life);
        let mut deadline = self.page_deadline.lock();
        *deadline = Some(deadline.map_or(recorded, |current| current.earliest(recorded)));
    }

    /// Whole seconds that are left of the cached data in the page.
    pub fn page_max_age(&self) -> Option<u64> {
        let expires_at = self.page_deadline.lock().and_then(|deadline| deadline.expires_at)?;
        Some(expires_at.saturating_duration_since(Instant::now()).as_secs())
    }

    /// Limits a route's cache lifetime to that of the cached data in the page.
    pub fn limit_page_ttl(&self, ttl: u64) -> u64 {
        self.page_max_age().map_or(ttl, |max_age| max_age.min(ttl))
    }

    pub fn page_stale_time(&self) -> Option<u64> {
        self.page_deadline.lock().map(|deadline| deadline.stale).filter(|&stale| stale > 0)
    }

    /// The JS runtime this request runs on, so its metadata and render share request state.
    pub fn runtime_slot(&self) -> Option<usize> {
        self.runtime_slot.get().copied()
    }

    /// How many parts of this request use a JS runtime right now.
    pub(crate) fn running_parts(&self) -> Arc<AtomicUsize> {
        Arc::clone(&self.running_parts)
    }

    pub fn claim_runtime_slot(&self, idx: usize) -> usize {
        *self.runtime_slot.get_or_init(|| idx)
    }

    pub fn set_route_data(&self, data: String) {
        *self.route_data.lock() = Some(data);
    }

    pub fn take_route_data(&self) -> Option<String> {
        self.route_data.lock().take()
    }

    pub fn set_action_body(&self, body: Vec<u8>) {
        *self.action_body.lock() = Some(body);
    }

    pub fn take_action_body(&self) -> Option<Vec<u8>> {
        self.action_body.lock().take()
    }

    pub fn set_action_call(&self, call_json: String) {
        *self.action_call.lock() = Some(call_json);
    }

    pub fn take_action_call(&self) -> Option<String> {
        self.action_call.lock().take()
    }

    pub fn record_revalidation(&self, revalidation: Revalidation) {
        let mut revalidations = self.revalidations.lock();
        if !revalidations.contains(&revalidation) {
            revalidations.push(revalidation);
        }
    }

    pub fn was_revalidated(&self) -> bool {
        !self.revalidations.lock().is_empty()
    }

    pub fn revalidations(&self) -> Vec<Revalidation> {
        self.revalidations.lock().clone()
    }

    pub fn render_cache_info(&self) -> Option<RenderCacheInfo> {
        self.render_cache_info.lock().clone()
    }

    pub fn rendered_static(&self) -> bool {
        self.render_cache_info.lock().as_ref().is_some_and(|info| !info.is_dynamic)
    }

    pub(crate) fn revalidations_at_start(&self) -> u64 {
        self.computed_since.revalidations
    }

    pub(crate) fn computed_since(&self) -> ComputedSince {
        self.computed_since
    }

    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    pub fn route_path(&self) -> &str {
        &self.route_path
    }

    pub fn start_time(&self) -> Instant {
        self.start_time
    }

    pub fn elapsed(&self) -> Duration {
        self.start_time.elapsed()
    }

    pub fn fetch_cache(&self) -> &Arc<GlobalFetchCache> {
        &self.fetch_cache
    }

    fn merge_and_sort_tags(
        existing: impl IntoIterator<Item = String>,
        extra: impl IntoIterator<Item = String>,
    ) -> Vec<String> {
        let mut tag_set: FxHashSet<String> = existing.into_iter().collect();
        tag_set.extend(extra);
        let mut merged: Vec<String> = tag_set.into_iter().collect();
        merged.sort();
        merged
    }

    fn generate_cache_key(url: &str, options: &FxHashMap<String, String>) -> String {
        let cache_relevant_options: FxHashMap<_, _> = options
            .iter()
            .filter(|(k, _)| {
                !matches!(k.as_str(), "cacheTTLMs" | "timeout" | "tags" | "traceHeaders")
            })
            .collect();

        if cache_relevant_options.is_empty() {
            url.to_string()
        } else {
            let mut sorted_opts: Vec<_> = cache_relevant_options.iter().collect();
            sorted_opts.sort_by_key(|(k, _)| *k);

            let opts_str = sorted_opts
                .iter()
                .map(|(k, v)| {
                    if k.as_str() == "headers" && v.len() > 100 {
                        use sha2::{Digest, Sha256};
                        let mut hasher = Sha256::new();
                        hasher.update(v.as_bytes());
                        let hash = hasher.finalize();
                        format!("{}=h:{}", k, hex::encode(&hash[..8]))
                    } else {
                        format!("{k}={v}")
                    }
                })
                .collect::<Vec<_>>()
                .join("&");

            format!("{url}?{opts_str}")
        }
    }

    pub async fn fetch_with_cache(
        &self,
        url: &str,
        options: FxHashMap<String, String>,
    ) -> Result<CachedFetchResult, RariError> {
        let cache_key = Self::generate_cache_key(url, &options);

        let tags: Vec<String> =
            options.get("tags").and_then(|t| serde_json::from_str(t).ok()).unwrap_or_default();

        self.fetch_tags.lock().extend(tags.iter().cloned());

        let ttl = self.fetch_cache.ttl(&options);
        let mut tags = tags;
        if let Some(cached) = self.fetch_cache.get(&cache_key).await
            && cached.cached_at.elapsed() < ttl
        {
            let stored_tags = cached.tags.clone();
            if let Some(result) = self.fetch_cache.with_tags(&cache_key, cached, &tags, ttl).await {
                return Ok(result);
            }
            tags = Self::merge_and_sort_tags(tags, stored_tags);
        }

        let fetch_lock = {
            let entry = self.in_flight_fetches.entry(cache_key.clone());
            entry.or_insert_with(|| Arc::new(TokioMutex::new(None))).clone()
        };

        let url = url.to_string();
        let fetch_cache = Arc::clone(&self.fetch_cache);
        let in_flight_fetches = Arc::clone(&self.in_flight_fetches);

        tokio::spawn(async move {
            let mut cleanup =
                FetchCleanupGuard::new(Arc::clone(&in_flight_fetches), cache_key.clone());
            let mut guard = fetch_lock.lock().await;

            match guard.as_mut() {
                Some(Err(error)) => {
                    cleanup.disarm();
                    return Err(error.clone());
                }
                Some(Ok(joined)) if joined.is_current(&joined.tags) && joined.is_current(&tags) => {
                    cleanup.disarm();
                    joined.add_tags(&tags);
                    fetch_cache.put(&cache_key, joined, ttl).await;
                    return Ok(joined.clone());
                }
                _ => {}
            }

            let since = ComputedSince::now();
            let mut fetch_result = Self::perform_fetch_standalone(&url, &options).await;

            if let Ok(ref mut result) = fetch_result {
                result.since = since;
                result.add_tags(&tags);
                fetch_cache.put(&cache_key, result, ttl).await;
            }

            *guard = Some(fetch_result.clone());
            drop(guard);
            fetch_result
        })
        .await
        .map_err(|e| RariError::internal(format!("fetch singleflight join failed: {e}")))?
    }

    fn parse_header_pairs(
        options: &FxHashMap<String, String>,
        option: &str,
    ) -> Vec<(HeaderName, HeaderValue)> {
        options
            .get(option)
            .and_then(|s| serde_json::from_str::<Vec<(String, String)>>(s).ok())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(key, value)| {
                Some((HeaderName::try_from(key).ok()?, HeaderValue::try_from(value).ok()?))
            })
            .collect()
    }

    fn build_request_headers(options: &FxHashMap<String, String>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in Self::parse_header_pairs(options, "headers") {
            headers.append(name, value);
        }

        let trace_headers = Self::parse_header_pairs(options, "traceHeaders");
        for (name, _) in &trace_headers {
            headers.remove(name);
        }
        for (name, value) in trace_headers {
            headers.append(name, value);
        }
        headers
    }

    async fn perform_fetch_standalone(
        url: &str,
        options: &FxHashMap<String, String>,
    ) -> Result<CachedFetchResult, RariError> {
        let client = get_http_client()?;
        let mut request = client.get(url).headers(Self::build_request_headers(options));

        let timeout = options.get("timeout").and_then(|t| t.parse::<u64>().ok()).unwrap_or(5000);

        request = request.timeout(Duration::from_millis(timeout));

        let response = request
            .send()
            .await
            .map_err(|e| RariError::network(format!("Fetch failed for {url}: {e}")))?;

        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let body = response
            .bytes()
            .await
            .map_err(|e| RariError::network(format!("Failed to read response body: {e}")))?;

        Ok(CachedFetchResult {
            body,
            status,
            headers,
            cached_at: Instant::now(),
            was_cached: false,
            tags: Vec::new(),
            since: ComputedSince::default(),
        })
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use std::{iter, slice};

    use tokio::time;

    use super::*;

    #[test]
    fn only_a_recorded_static_render_may_be_shared() {
        let ctx = RequestContext::new("/page".to_string());
        assert!(!ctx.rendered_static(), "no recorded render must not be cached");

        assert_eq!(ctx.limit_page_ttl(60), 60);
        ctx.record_page_life(Some(PageLife {
            max_age: Some(Duration::from_millis(30_500)),
            stale: 300,
        }));
        ctx.record_page_life(Some(PageLife {
            max_age: Some(Duration::from_millis(90_500)),
            stale: 0,
        }));
        ctx.record_page_life(None);
        assert_eq!((ctx.limit_page_ttl(60), ctx.limit_page_ttl(10)), (30, 10));
        assert_eq!(ctx.page_stale_time(), None);

        ctx.record_render(true, vec![]);
        assert!(!ctx.rendered_static(), "a dynamic render must not be cached");

        ctx.record_render(false, vec!["posts".to_string()]);
        assert!(ctx.rendered_static());
        assert_eq!(
            ctx.render_cache_info().map(|info| info.cache_tags),
            Some(vec!["posts".to_string()])
        );
    }

    #[tokio::test]
    async fn time_spent_after_reading_cached_data_counts_against_the_page() {
        let ctx = RequestContext::new("/page".to_string());
        let life = serde_json::json!({ "maxAge": 1.5, "stale": 0 });
        ctx.record_page_life(PageLife::from_json(Some(&life)));
        assert_eq!(ctx.page_max_age(), Some(1));
        time::sleep(Duration::from_millis(600)).await;
        assert_eq!(ctx.page_max_age(), Some(0));
    }

    #[test]
    fn reading_request_data_without_cached_data_only_stops_browser_reuse() {
        let ctx = RequestContext::new("/page".to_string());
        ctx.record_page_life(PageLife::from_json(Some(&serde_json::json!({ "stale": 0 }))));
        assert_eq!(ctx.page_max_age(), None);
        ctx.record_page_life(Some(PageLife {
            max_age: Some(Duration::from_millis(30_500)),
            stale: 300,
        }));
        assert_eq!((ctx.page_max_age(), ctx.page_stale_time()), (Some(30), None));
    }

    #[test]
    fn trace_headers_are_not_part_of_the_cache_key() {
        let headers = ("headers".to_string(), r#"[["accept","text/plain"]]"#.to_string());
        let plain: FxHashMap<_, _> = iter::once(headers.clone()).collect();
        let traced: FxHashMap<_, _> =
            [headers, ("traceHeaders".to_string(), r#"[["traceparent","00-a-b-01"]]"#.to_string())]
                .into_iter()
                .collect();

        assert_eq!(
            RequestContext::generate_cache_key("https://example.com/data", &plain),
            RequestContext::generate_cache_key("https://example.com/data", &traced)
        );
    }

    #[test]
    fn trace_headers_replace_caller_propagation_headers() {
        let options: FxHashMap<_, _> = [
            (
                "headers".to_string(),
                r#"[["traceparent","caller"],["accept","a"],["accept","b"]]"#.to_string(),
            ),
            ("traceHeaders".to_string(), r#"[["traceparent","generated"]]"#.to_string()),
        ]
        .into_iter()
        .collect();

        let headers = RequestContext::build_request_headers(&options);
        let traceparent: Vec<_> = headers.get_all("traceparent").iter().collect();
        assert_eq!(traceparent, ["generated"]);
        let accept: Vec<_> = headers.get_all("accept").iter().collect();
        assert_eq!(accept, ["a", "b"]);
    }

    #[test]
    fn test_request_context_creation() {
        let ctx = RequestContext::new("/test".to_string());

        assert_eq!(ctx.route_path(), "/test");
        assert_ne!(ctx.request_id(), "");
        assert!(ctx.elapsed().as_millis() < 100);
    }

    fn fetched(body: &'static str, tags: &[&str]) -> CachedFetchResult {
        CachedFetchResult {
            body: Bytes::from(body),
            status: 200,
            headers: HeaderMap::new(),
            cached_at: Instant::now(),
            was_cached: false,
            tags: tags.iter().map(ToString::to_string).collect(),
            since: ComputedSince::now(),
        }
    }

    fn fetch_cache(max_entries: usize, max_bytes: usize) -> GlobalFetchCache {
        let layer = CacheLayerConfig { max_entries, max_bytes, ..CacheLayerConfig::default() };
        GlobalFetchCache::from_config(&layer, &CacheHandlerRegistry::default_with_memory())
    }

    async fn put(cache: &GlobalFetchCache, key: &str, result: &CachedFetchResult) {
        cache.put(key, result, Duration::from_mins(1)).await;
    }

    async fn cached_body(cache: &GlobalFetchCache, key: &str) -> Option<Bytes> {
        cache.get(key).await.map(|result| result.body)
    }

    fn unique_tag(name: &str) -> String {
        format!("{name}-{}", Uuid::new_v4())
    }

    #[tokio::test]
    async fn a_fetch_result_keeps_everything_through_the_handler() {
        let cache = fetch_cache(10, 0);
        let mut result = fetched("line one\nline two", &["posts"]);
        result.status = 404;
        result.headers.append("set-cookie", HeaderValue::from_static("a=1"));
        result.headers.append("set-cookie", HeaderValue::from_static("b=2"));
        put(&cache, "key", &result).await;

        let cached = cache.get("key").await.unwrap();
        assert_eq!(cached.body, result.body);
        assert_eq!(cached.status, 404);
        assert_eq!(cached.headers, result.headers);
        assert_eq!(cached.tags, result.tags);
        assert!(cached.was_cached);
    }

    #[tokio::test]
    async fn a_request_context_uses_the_global_fetch_cache() {
        let key = format!("https://test-{}.example.com", Uuid::new_v4());
        put(RequestContext::new("/a".to_string()).fetch_cache(), &key, &fetched("test", &[])).await;

        let other = RequestContext::new("/b".to_string());
        assert!(cached_body(other.fetch_cache(), &key).await.is_some());
    }

    #[tokio::test]
    async fn server_errors_are_not_cached() {
        let cache = fetch_cache(10, 0);
        put(&cache, "key", &CachedFetchResult { status: 500, ..fetched("down", &[]) }).await;
        assert_eq!(cached_body(&cache, "key").await, None);
    }

    #[tokio::test]
    async fn test_fetch_cache_respects_max_bytes() {
        let probe = fetch_cache(10, 0);
        put(&probe, "a", &fetched("12345", &[])).await;
        let entry_size = probe.handler.total_bytes().unwrap();

        let cache = fetch_cache(10, entry_size * 3 / 2);
        put(&cache, "a", &fetched("12345", &[])).await;
        put(&cache, "b", &fetched("12345", &[])).await;

        assert_eq!(cached_body(&cache, "a").await, None);
        assert!(cached_body(&cache, "b").await.is_some());
        assert!(cache.handler.total_bytes().unwrap() <= entry_size * 3 / 2);
    }

    #[tokio::test]
    async fn test_fetch_cache_rejects_oversized_entry() {
        let cache = fetch_cache(10, 4);
        put(&cache, "big", &fetched("12345", &[])).await;
        assert_eq!(cached_body(&cache, "big").await, None);
        assert_eq!(cache.handler.total_bytes(), Some(0));
    }

    #[tokio::test]
    async fn test_fetch_cache_evicts_the_oldest_at_capacity() {
        let cache = fetch_cache(2, 0);
        for key in ["a", "b", "c"] {
            put(&cache, key, &fetched("12345", &[])).await;
        }
        assert_eq!(cached_body(&cache, "a").await, None);
        assert!(cached_body(&cache, "b").await.is_some());
        assert!(cached_body(&cache, "c").await.is_some());
    }

    #[tokio::test]
    async fn the_configured_handler_decides_whether_fetches_are_kept() {
        let layer = CacheLayerConfig { handler: "noop".to_string(), ..CacheLayerConfig::default() };
        let cache =
            GlobalFetchCache::from_config(&layer, &CacheHandlerRegistry::default_with_memory());
        put(&cache, "key", &fetched("body", &[])).await;
        assert_eq!(cached_body(&cache, "key").await, None);
    }

    #[test]
    fn a_fetch_without_its_own_lifetime_uses_the_layers() {
        let layer = CacheLayerConfig { default_ttl_secs: 7, ..CacheLayerConfig::default() };
        let cache =
            GlobalFetchCache::from_config(&layer, &CacheHandlerRegistry::default_with_memory());
        assert_eq!(cache.ttl(&FxHashMap::default()), Duration::from_secs(7));
        let options = iter::once(("cacheTTLMs".to_string(), "1500".to_string())).collect();
        assert_eq!(cache.ttl(&options), Duration::from_millis(1500));
    }

    #[tokio::test]
    async fn revalidating_a_tag_drops_only_older_fetches_with_it() {
        let cache = fetch_cache(10, 0);
        let (tag, other) = (unique_tag("tag"), unique_tag("other"));
        let old = fetched("old", &[&tag]);
        put(&cache, "tagged", &old).await;
        put(&cache, "other", &fetched("kept", &[&other])).await;

        shared_use_cache::revalidate_tags([tag.clone()]);

        assert_eq!(cached_body(&cache, "tagged").await, None);
        assert!(cached_body(&cache, "other").await.is_some());
        put(&cache, "tagged", &old).await;
        assert_eq!(cached_body(&cache, "tagged").await, None, "fetched before the revalidation");
        put(&cache, "tagged", &fetched("new", &[&tag])).await;
        assert!(cached_body(&cache, "tagged").await.is_some());
    }

    #[tokio::test]
    async fn a_callers_tag_is_added_unless_it_was_revalidated_since_the_fetch() {
        let cache = fetch_cache(10, 0);
        let (added, revalidated) = (unique_tag("added"), unique_tag("revalidated"));
        let ttl = Duration::from_mins(1);
        put(&cache, "key", &fetched("body", &[])).await;
        shared_use_cache::revalidate_tags([revalidated.clone()]);

        let cached = cache.get("key").await.unwrap();
        assert!(cache.with_tags("key", cached.clone(), &[revalidated], ttl).await.is_none());
        assert!(cache.with_tags("key", cached, slice::from_ref(&added), ttl).await.is_some());

        shared_use_cache::revalidate_tags([added]);
        assert_eq!(cached_body(&cache, "key").await, None);
    }

    #[test]
    fn a_page_gets_the_tags_of_what_it_fetched() {
        let ctx = RequestContext::new("/test".to_string());
        ctx.fetch_tags.lock().push("posts".to_string());
        ctx.record_render(false, vec!["users".to_string()]);
        assert_eq!(
            ctx.render_cache_info().map(|info| info.cache_tags),
            Some(vec!["posts".to_string(), "users".to_string()])
        );
    }
}
