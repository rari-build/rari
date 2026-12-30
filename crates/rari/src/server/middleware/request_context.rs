use std::{
    fmt::{Formatter, Result as FmtResult},
    mem,
    num::NonZeroUsize,
    string::ToString,
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

use axum::http::{HeaderMap, HeaderName, HeaderValue};
use bytes::Bytes;
use dashmap::DashMap;
use lru::LruCache;
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserializer, de::Visitor};
use serde_json::Value;
use tokio::sync::Mutex as TokioMutex;
use uuid::Uuid;

use crate::{
    error::RariError,
    runtime::shared_use_cache,
    server::{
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
}

impl CachedFetchResult {
    /// 5xx responses are never cached: a transient backend error cached here
    /// is replayed to every render for the TTL (default 60s), turning a blip
    /// into a minute of failures. 4xx stays cacheable, a missing article is
    /// stable data worth deduplicating.
    fn is_cacheable(&self) -> bool {
        self.status < 500
    }
}

type InFlightFetches =
    Arc<DashMap<String, Arc<TokioMutex<Option<Result<CachedFetchResult, RariError>>>>>>;

const DEFAULT_FETCH_CACHE_ENTRIES: usize = 1000;

pub struct GlobalFetchCache {
    state: Mutex<FetchLruState>,
    max_bytes: usize,
}

struct FetchLruState {
    lru: LruCache<String, CachedFetchResult>,
    bytes: usize,
}

static GLOBAL_FETCH_CACHE: OnceLock<Arc<GlobalFetchCache>> = OnceLock::new();

static GLOBAL_IN_FLIGHT_FETCHES: OnceLock<InFlightFetches> = OnceLock::new();

fn fetch_cache_capacity(max_entries: usize) -> NonZeroUsize {
    #[expect(
        clippy::expect_used,
        reason = "max_entries.max(1) is always >= 1, so NonZeroUsize::new never fails"
    )]
    NonZeroUsize::new(max_entries.max(1)).expect("fetch cache capacity is always non-zero")
}

/// Install the process-wide fetch LRU from `cache.layers.fetch`.
/// Must run once at server boot before any `RequestContext` is created.
pub fn init_global_fetch_cache(max_entries: usize, max_bytes: usize) -> Result<(), RariError> {
    let cache = Arc::new(GlobalFetchCache {
        state: Mutex::new(FetchLruState {
            lru: LruCache::new(fetch_cache_capacity(max_entries)),
            bytes: 0,
        }),
        max_bytes,
    });
    GLOBAL_FETCH_CACHE.set(cache).map_err(|_| {
        RariError::configuration(
            "fetch cache already initialized before server startup; configured cache.layers.fetch limits were not applied"
                .to_string(),
        )
    })
}

fn global_fetch_cache() -> Arc<GlobalFetchCache> {
    Arc::clone(GLOBAL_FETCH_CACHE.get_or_init(|| {
        Arc::new(GlobalFetchCache {
            state: Mutex::new(FetchLruState {
                lru: LruCache::new(fetch_cache_capacity(DEFAULT_FETCH_CACHE_ENTRIES)),
                bytes: 0,
            }),
            max_bytes: 0,
        })
    }))
}

fn global_in_flight_fetches() -> InFlightFetches {
    Arc::clone(GLOBAL_IN_FLIGHT_FETCHES.get_or_init(|| Arc::new(DashMap::new())))
}

fn put_fetch_cache_entry(cache: &GlobalFetchCache, key: String, result: CachedFetchResult) {
    let max_bytes = cache.max_bytes;
    let new_len = result.body.len();
    if max_bytes > 0 && new_len > max_bytes {
        return;
    }

    let mut state = cache.state.lock();
    if let Some((_, evicted)) = state.lru.push(key, result) {
        state.bytes = state.bytes.saturating_sub(evicted.body.len());
    }
    state.bytes = state.bytes.saturating_add(new_len);

    if max_bytes == 0 {
        return;
    }

    while state.bytes > max_bytes {
        let Some((_, evicted)) = state.lru.pop_lru() else {
            break;
        };
        state.bytes = state.bytes.saturating_sub(evicted.body.len());
    }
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
    /// Seconds the server may keep the page.
    pub max_age: u64,
    /// Seconds a browser may reuse the page without asking the server. Zero means never.
    pub stale: u64,
}

impl PageLife {
    pub fn from_json(life: Option<&Value>) -> Option<Self> {
        let life = life?;
        let seconds = |name: &str| {
            Some(Duration::try_from_secs_f64(life.get(name)?.as_f64()?).ok()?.as_secs())
        };
        Some(Self { max_age: seconds("maxAge")?, stale: seconds("stale")? })
    }

    fn shortest(self, other: Self) -> Self {
        Self { max_age: self.max_age.min(other.max_age), stale: self.stale.min(other.stale) }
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
    page_life: Mutex<Option<PageLife>>,
    runtime_slot: OnceLock<usize>,
    route_data: Mutex<Option<String>>,
    action_body: Mutex<Option<Vec<u8>>>,
    action_call: Mutex<Option<String>>,
    revalidations: Mutex<Vec<Revalidation>>,
    fetch_cache: Arc<GlobalFetchCache>,
    in_flight_fetches: InFlightFetches,
    request_id: String,
    start_time: Instant,
    revalidations_at_start: u64,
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
            page_life: Mutex::new(None),
            runtime_slot: OnceLock::new(),
            route_data: Mutex::new(None),
            action_body: Mutex::new(None),
            action_call: Mutex::new(None),
            revalidations: Mutex::new(Vec::new()),
            fetch_cache: global_fetch_cache(),
            in_flight_fetches: global_in_flight_fetches(),
            request_id: Uuid::new_v4().to_string(),
            start_time: Instant::now(),
            revalidations_at_start: shared_use_cache::revalidations(),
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
        let mut page_life = self.page_life.lock();
        *page_life = Some(page_life.map_or(life, |current| current.shortest(life)));
    }

    pub fn page_max_age(&self) -> Option<u64> {
        self.page_life.lock().map(|life| life.max_age)
    }

    /// Limits a route's cache lifetime to that of the cached data in the page.
    pub fn limit_page_ttl(&self, ttl: u64) -> u64 {
        self.page_max_age().map_or(ttl, |max_age| max_age.min(ttl))
    }

    pub fn page_stale_time(&self) -> Option<u64> {
        self.page_life.lock().map(|life| life.stale).filter(|&stale| stale > 0)
    }

    /// The JS runtime this request runs on, so its metadata and render share request state.
    pub fn runtime_slot(&self) -> Option<usize> {
        self.runtime_slot.get().copied()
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
        self.revalidations_at_start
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

        {
            let mut state = self.fetch_cache.state.lock();
            if let Some(cached) = state.lru.get(&cache_key) {
                let ttl_ms =
                    options.get("cacheTTLMs").and_then(|t| t.parse::<u64>().ok()).unwrap_or(60_000);

                let elapsed_ms = cached.cached_at.elapsed().as_millis();

                if elapsed_ms < u128::from(ttl_ms) {
                    let mut result = cached.clone();
                    result.was_cached = true;
                    result.tags = Self::merge_and_sort_tags(result.tags, tags);

                    state.lru.put(cache_key.clone(), result.clone());

                    return Ok(result);
                }
                if let Some(evicted) = state.lru.pop(&cache_key) {
                    state.bytes = state.bytes.saturating_sub(evicted.body.len());
                }
            }
        }

        let fetch_lock = {
            let entry = self.in_flight_fetches.entry(cache_key.clone());
            entry.or_insert_with(|| Arc::new(TokioMutex::new(None))).clone()
        };

        let url = url.to_string();
        let fetch_cache = Arc::clone(&self.fetch_cache);
        let in_flight_fetches = Arc::clone(&self.in_flight_fetches);
        let cache_key_for_task = cache_key.clone();

        tokio::spawn(async move {
            let mut cleanup =
                FetchCleanupGuard::new(Arc::clone(&in_flight_fetches), cache_key_for_task.clone());
            let mut guard = fetch_lock.lock().await;

            if let Some(result) = guard.as_ref() {
                cleanup.disarm();
                let mut result = result.clone();
                if let Ok(ref mut cached) = result {
                    cached.tags = Self::merge_and_sort_tags(mem::take(&mut cached.tags), tags);
                    *guard = Some(Ok(cached.clone()));
                    if cached.is_cacheable() {
                        put_fetch_cache_entry(&fetch_cache, cache_key_for_task, cached.clone());
                    }
                }
                return result;
            }

            let mut fetch_result = Self::perform_fetch_standalone(&url, &options).await;

            if let Ok(ref mut result) = fetch_result {
                result.tags = Self::merge_and_sort_tags(mem::take(&mut result.tags), tags);
            }

            *guard = Some(fetch_result.clone());

            if let Ok(ref cached_result) = fetch_result
                && cached_result.is_cacheable()
            {
                put_fetch_cache_entry(&fetch_cache, cache_key_for_task, cached_result.clone());
            }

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
        })
    }
}

#[cfg(test)]
mod tests {
    use std::iter;

    use super::*;

    #[test]
    fn only_a_recorded_static_render_may_be_shared() {
        let ctx = RequestContext::new("/page".to_string());
        assert!(!ctx.rendered_static(), "no recorded render must not be cached");

        assert_eq!(ctx.limit_page_ttl(60), 60);
        ctx.record_page_life(Some(PageLife { max_age: 30, stale: 300 }));
        ctx.record_page_life(Some(PageLife { max_age: 90, stale: 0 }));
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

    #[test]
    fn test_request_context_fetch_cache() {
        let ctx = RequestContext::new("/test".to_string());
        let cache = ctx.fetch_cache();

        let initial_len = cache.state.lock().lru.len();

        let result = CachedFetchResult {
            body: Bytes::from("test"),
            status: 200,
            headers: HeaderMap::new(),
            cached_at: Instant::now(),
            was_cached: false,
            tags: Vec::new(),
        };

        let test_key = format!("https://test-{}.example.com", uuid::Uuid::new_v4());
        put_fetch_cache_entry(cache, test_key.clone(), result);

        let new_len = cache.state.lock().lru.len();
        assert!(
            new_len == initial_len + 1 || new_len == initial_len,
            "Cache should grow by 1 or stay at capacity"
        );

        assert!(cache.state.lock().lru.contains(&test_key));
    }

    #[test]
    fn test_fetch_cache_respects_max_bytes() {
        let cache = GlobalFetchCache {
            state: Mutex::new(FetchLruState {
                lru: LruCache::new(fetch_cache_capacity(10)),
                bytes: 0,
            }),
            max_bytes: 8,
        };

        put_fetch_cache_entry(
            &cache,
            "a".into(),
            CachedFetchResult {
                body: Bytes::from("12345"),
                status: 200,
                headers: HeaderMap::new(),
                cached_at: Instant::now(),
                was_cached: false,
                tags: Vec::new(),
            },
        );
        put_fetch_cache_entry(
            &cache,
            "b".into(),
            CachedFetchResult {
                body: Bytes::from("12345"),
                status: 200,
                headers: HeaderMap::new(),
                cached_at: Instant::now(),
                was_cached: false,
                tags: Vec::new(),
            },
        );

        let guard = cache.state.lock();
        assert_eq!(guard.lru.len(), 1);
        assert!(guard.lru.contains("b"));
        assert!(!guard.lru.contains("a"));
        assert_eq!(guard.bytes, 5);
    }

    #[test]
    fn test_fetch_cache_rejects_oversized_entry() {
        let cache = GlobalFetchCache {
            state: Mutex::new(FetchLruState {
                lru: LruCache::new(fetch_cache_capacity(10)),
                bytes: 0,
            }),
            max_bytes: 4,
        };

        put_fetch_cache_entry(
            &cache,
            "big".into(),
            CachedFetchResult {
                body: Bytes::from("12345"),
                status: 200,
                headers: HeaderMap::new(),
                cached_at: Instant::now(),
                was_cached: false,
                tags: Vec::new(),
            },
        );

        assert!(cache.state.lock().lru.is_empty());
        assert_eq!(cache.state.lock().bytes, 0);
    }

    #[test]
    fn test_fetch_cache_byte_accounting_on_capacity_eviction() {
        let cache = GlobalFetchCache {
            state: Mutex::new(FetchLruState {
                lru: LruCache::new(fetch_cache_capacity(2)),
                bytes: 0,
            }),
            max_bytes: 10,
        };

        let entry = |body: &'static str| CachedFetchResult {
            body: Bytes::from(body),
            status: 200,
            headers: HeaderMap::new(),
            cached_at: Instant::now(),
            was_cached: false,
            tags: Vec::new(),
        };

        put_fetch_cache_entry(&cache, "a".into(), entry("12345"));
        put_fetch_cache_entry(&cache, "b".into(), entry("12345"));
        put_fetch_cache_entry(&cache, "c".into(), entry("12345"));

        let guard = cache.state.lock();
        assert_eq!(guard.lru.len(), 2);
        assert!(!guard.lru.contains("a"));
        assert!(guard.lru.contains("b"));
        assert!(guard.lru.contains("c"));
        assert_eq!(guard.bytes, 10);
    }
}
