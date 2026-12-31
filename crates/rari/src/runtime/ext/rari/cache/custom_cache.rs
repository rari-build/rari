use std::{
    cell::RefCell,
    num::NonZeroUsize,
    path::Path,
    rc::Rc,
    sync::{
        Arc, LazyLock, OnceLock,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use deno_core::{OpDecl, OpState, ToJsBuffer, op2};
use futures::future::try_join_all;
use lru::LruCache;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;
use tokio::{
    sync::{Mutex, mpsc, oneshot},
    time,
};

use super::{
    MAX_REVALIDATED_TAGS, RemoteHit, RemoteRead,
    redis_cache::{Delivery, Outbox},
};
use crate::{
    error::RariError,
    runtime::{
        factory::{JsRuntimeInterface, create_runtime_with_env},
        shared_use_cache::{self, ComputedSince, unix_millis},
        transpile::{TranspiledScript, transpiled},
    },
    server::config::Config,
    utils::path_to_file_url,
};

const HOST_SCRIPT: &str = include_str!("custom_handlers.ts");
static HOST_JS: TranspiledScript = OnceLock::new();
const START_TIMEOUT: Duration = Duration::from_secs(30);
const CALL_TIMEOUT: Duration = Duration::from_secs(2);
const PAUSE_AFTER_TIMEOUT: Duration = Duration::from_secs(1);
const SYNC_INTERVAL: Duration = Duration::from_secs(1);

const MAX_WATCHED_TAGS: NonZeroUsize = NonZeroUsize::new(10_000).unwrap();
const TAGS_PER_CALL: usize = 1000;
/// How long revalidations are looked for again, so that clocks that differ by less
/// than this and renders that took less than this cannot hide one.
const LOOK_BACK_MS: u64 = 10_000;

const USE_CACHE_SCOPE: &str = "rari:use-cache";
const EXPIRES_AT_BYTES: usize = size_of::<u64>();

#[derive(Debug, thiserror::Error, deno_error::JsError)]
#[class(generic)]
pub enum CustomCacheError {
    #[error("cache handler '{0}' is not configured")]
    NotConfigured(String),
    #[error("cache handler '{0}' did not answer in time")]
    Timeout(String),
    #[error("cache handler '{0}' stopped")]
    Stopped(String),
    #[error("cache handler '{0}' failed: {1}")]
    Failed(String, String),
}

#[derive(serde::Serialize)]
#[serde(tag = "method", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Method {
    Get { key: String },
    Set { key: String, value: ToJsBuffer, tags: Vec<String>, stored_at: u64, expires_at: u64 },
    Delete { key: String },
    RevalidateTags { tags: Vec<String>, at: u64 },
    LastRevalidated { tags: Vec<String> },
}

#[derive(serde::Serialize)]
pub struct Call {
    id: u32,
    handler: String,
    #[serde(flatten)]
    method: Method,
}

#[derive(serde::Deserialize)]
pub struct ReplyDetails {
    #[serde(default)]
    found: bool,
    tags: Option<Vec<String>>,
    #[serde(default)]
    at: f64,
    error: Option<String>,
}

struct Reply {
    details: ReplyDetails,
    value: Vec<u8>,
}

type QueuedCall = (Call, oneshot::Sender<Reply>);

type QueuedCalls = Arc<Mutex<mpsc::UnboundedReceiver<QueuedCall>>>;

/// Calls waiting for each host, by the id its isolate asks for them with.
static QUEUES: LazyLock<parking_lot::Mutex<FxHashMap<u32, QueuedCalls>>> =
    LazyLock::new(parking_lot::Mutex::default);
static NEXT_HOST_ID: AtomicU32 = AtomicU32::new(0);
static NEXT_CALL_ID: AtomicU32 = AtomicU32::new(0);

/// Lives in the handlers' isolate, so losing the isolate fails its open calls at once.
#[derive(Default)]
struct OpenCalls(FxHashMap<u32, oneshot::Sender<Reply>>);

impl OpenCalls {
    /// Also forgets calls that timed out, as a handler that hangs never answers them.
    fn add(&mut self, id: u32, reply: oneshot::Sender<Reply>) {
        self.0.retain(|_, waiting| !waiting.is_closed());
        self.0.insert(id, reply);
    }
}

#[op2]
#[serde]
pub async fn op_cache_handler_next(state: Rc<RefCell<OpState>>, #[smi] host: u32) -> Option<Call> {
    let queue = QUEUES.lock().get(&host).cloned()?;
    let mut receiver = queue.lock().await;
    let (call, reply) = loop {
        let queued = receiver.recv().await?;
        if !queued.1.is_closed() {
            break queued;
        }
    };
    let mut state = state.borrow_mut();
    if !state.has::<OpenCalls>() {
        state.put(OpenCalls::default());
    }
    state.borrow_mut::<OpenCalls>().add(call.id, reply);
    Some(call)
}

#[op2]
pub fn op_cache_handler_reply(
    state: &mut OpState,
    id: u32,
    #[serde] details: ReplyDetails,
    #[buffer] value: &[u8],
) {
    let open = state.try_borrow_mut::<OpenCalls>().and_then(|calls| calls.0.remove(&id));
    if let Some(reply) = open {
        let _ = reply.send(Reply { details, value: value.to_vec() });
    }
}

/// The app's handlers get an isolate of their own. A render waits for them while it
/// holds a pool slot, so running them in the pool could leave no slot to answer.
struct Host {
    calls: mpsc::UnboundedSender<QueuedCall>,
    runtime: Arc<dyn JsRuntimeInterface>,
    start_script: String,
    is_restarting: AtomicBool,
}

static STORES: LazyLock<parking_lot::Mutex<FxHashMap<String, Arc<CustomStore>>>> =
    LazyLock::new(parking_lot::Mutex::default);

impl Host {
    fn new(
        modules: &FxHashMap<&String, String>,
        env_vars: FxHashMap<String, String>,
    ) -> Result<Self, RariError> {
        let host_js = transpiled(&HOST_JS, "custom_handlers.ts", HOST_SCRIPT)?;
        let modules = serde_json::to_string(modules)
            .map_err(|error| RariError::configuration(format!("cache.handlers: {error}")))?;
        let id = NEXT_HOST_ID.fetch_add(1, Ordering::Relaxed);
        let (calls, queued) = mpsc::unbounded_channel();
        QUEUES.lock().insert(id, Arc::new(Mutex::new(queued)));
        Ok(Self {
            calls,
            runtime: create_runtime_with_env(env_vars),
            start_script: format!(
                "{host_js}\nglobalThis['~rari'].startCacheHandlers({id}, {modules})"
            ),
            is_restarting: AtomicBool::new(false),
        })
    }

    async fn start(&self) -> Result<(), RariError> {
        let script = self.start_script.clone();
        let started = self.runtime.execute_script("start_cache_handlers".to_string(), script);
        let result = time::timeout(START_TIMEOUT, started)
            .await
            .map_err(|_| RariError::configuration("cache.handlers did not load in time"))??;
        if result.get("ready").and_then(Value::as_bool) == Some(true) {
            return Ok(());
        }
        let error = result.get("error").and_then(Value::as_str).unwrap_or("no reason given");
        Err(RariError::configuration(format!("cache.handlers could not be loaded: {error}")))
    }

    /// Loads the handlers again if their isolate was replaced; otherwise does nothing.
    fn restart_in_background(self: &Arc<Self>) {
        if self.is_restarting.swap(true, Ordering::AcqRel) {
            return;
        }
        let host = Arc::clone(self);
        tokio::spawn(async move {
            if let Err(error) = host.start().await {
                tracing::error!("Could not restart the cache handlers: {error}");
            }
            host.is_restarting.store(false, Ordering::Release);
        });
    }
}

/// Loads the modules of `cache.handlers`. An unusable handler stops the server from
/// starting, as it would otherwise run without the cache it was configured with.
pub async fn start_custom_handlers(
    handlers: &FxHashMap<String, String>,
    dist_root: &Path,
    env_vars: FxHashMap<String, String>,
) -> Result<(), RariError> {
    if handlers.is_empty() {
        return Ok(());
    }
    let modules: FxHashMap<&String, String> = handlers
        .iter()
        .map(|(name, bundle)| (name, path_to_file_url(&dist_root.join(bundle))))
        .collect();
    let host = Arc::new(Host::new(&modules, env_vars)?);
    host.start().await?;

    let mut stores = STORES.lock();
    for name in handlers.keys() {
        let store = CustomStore::new(name.clone(), Arc::clone(&host));
        stores.insert(name.clone(), Arc::new(store));
    }
    Ok(())
}

pub fn custom_store(name: &str) -> Option<Arc<CustomStore>> {
    STORES.lock().get(name).cloned()
}

pub fn custom_stores() -> Vec<Arc<CustomStore>> {
    STORES.lock().values().cloned().collect()
}

/// Remembers tags of what this process keeps in memory, so that it notices when
/// another process revalidates them.
pub fn watch_tags(tags: &[String], computed_since_ms: u64) {
    if tags.is_empty() {
        return;
    }
    for store in STORES.lock().values() {
        store.watch(tags, computed_since_ms);
    }
}

pub struct CustomStore {
    name: String,
    host: Arc<Host>,
    scopes: parking_lot::Mutex<FxHashSet<String>>,
    outbox: Outbox,
    watched: parking_lot::Mutex<LruCache<String, ()>>,
    applied: parking_lot::Mutex<FxHashMap<String, u64>>,
    checked_at: AtomicU64,
    /// When computing the oldest value started whose tags were not watched before.
    unchecked_since: AtomicU64,
    paused_at: parking_lot::Mutex<Option<Instant>>,
}

impl CustomStore {
    fn new(name: String, host: Arc<Host>) -> Self {
        Self {
            name,
            host,
            scopes: parking_lot::Mutex::default(),
            outbox: Outbox::default(),
            watched: parking_lot::Mutex::new(LruCache::new(MAX_WATCHED_TAGS)),
            applied: parking_lot::Mutex::default(),
            checked_at: AtomicU64::new(unix_millis()),
            unchecked_since: AtomicU64::new(u64::MAX),
            paused_at: parking_lot::Mutex::new(None),
        }
    }

    /// Every entry carries its scope as a tag, which is how a scope is cleared.
    pub fn add_scope(&self, scope: &str) {
        self.scopes.lock().insert(scope.to_string());
    }

    /// A tag that no longer fits counts as revalidated, because this process would not
    /// notice if another one revalidated it.
    fn watch(&self, tags: &[String], computed_since_ms: u64) {
        let mut dropped = Vec::new();
        let mut watched = self.watched.lock();
        for tag in tags {
            if !watched.promote(tag)
                && let Some((oldest, ())) = watched.push(tag.clone(), ())
            {
                dropped.push(oldest);
            }
        }
        drop(watched);
        self.unchecked_since.fetch_min(computed_since_ms, Ordering::AcqRel);
        if !dropped.is_empty() {
            shared_use_cache::revalidate_tags(dropped);
        }
    }

    async fn call(&self, method: Method) -> Result<Reply, CustomCacheError> {
        if self.paused_at.lock().is_some_and(|at| at.elapsed() < PAUSE_AFTER_TIMEOUT) {
            return Err(CustomCacheError::Timeout(self.name.clone()));
        }
        let (reply, answered) = oneshot::channel();
        let id = NEXT_CALL_ID.fetch_add(1, Ordering::Relaxed);
        let call = Call { id, handler: self.name.clone(), method };
        if self.host.calls.send((call, reply)).is_err() {
            return Err(CustomCacheError::Stopped(self.name.clone()));
        }
        let error = match time::timeout(CALL_TIMEOUT, answered).await {
            Ok(Ok(Reply { details: ReplyDetails { error: Some(error), .. }, .. })) => {
                return Err(CustomCacheError::Failed(self.name.clone(), error));
            }
            Ok(Ok(reply)) => return Ok(reply),
            Ok(Err(_)) => CustomCacheError::Stopped(self.name.clone()),
            Err(_) => {
                *self.paused_at.lock() = Some(Instant::now());
                CustomCacheError::Timeout(self.name.clone())
            }
        };
        self.host.restart_in_background();
        Err(error)
    }

    pub async fn read(
        &self,
        key: &str,
    ) -> Result<Option<(Vec<u8>, Vec<String>)>, CustomCacheError> {
        self.deliver_revalidations().await?;
        let Reply { details, mut value } = self.call(Method::Get { key: key.to_string() }).await?;
        let expires_at = value.first_chunk::<EXPIRES_AT_BYTES>().copied().map(u64::from_le_bytes);
        if !details.found || expires_at.is_none_or(|at| at <= unix_millis()) {
            return Ok(None);
        }
        let tags = details.tags.unwrap_or_default();
        self.watch(&tags, unix_millis());
        Ok(Some((value.split_off(EXPIRES_AT_BYTES), tags)))
    }

    pub async fn write(
        &self,
        key: &str,
        value: &[u8],
        ttl: Duration,
        tags: Vec<String>,
        computed_since_ms: u64,
    ) -> Result<(), CustomCacheError> {
        self.watch(&tags, computed_since_ms);
        let ttl_ms = u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX);
        let expires_at = unix_millis().saturating_add(ttl_ms).min(MAX_SAFE_INTEGER);
        let mut stored = Vec::with_capacity(EXPIRES_AT_BYTES + value.len());
        stored.extend_from_slice(&expires_at.to_le_bytes());
        stored.extend_from_slice(value);
        let set = Method::Set {
            key: key.to_string(),
            value: stored.into(),
            tags,
            stored_at: computed_since_ms,
            expires_at,
        };
        self.call(set).await.map(|_| ())
    }

    pub async fn delete(&self, key: &str) -> Result<(), CustomCacheError> {
        self.call(Method::Delete { key: key.to_string() }).await.map(|_| ())
    }

    pub fn queue_revalidation(&self, tag: &str) {
        self.outbox.queue(tag.to_string(), MAX_REVALIDATED_TAGS);
    }

    pub async fn revalidate_tag(&self, tag: &str) {
        self.queue_revalidation(tag);
        self.try_delivery().await;
    }

    pub async fn try_delivery(&self) {
        if let Err(error) = self.deliver_revalidations().await {
            tracing::warn!("A tag revalidation was not stored, will retry: {error}");
        }
    }

    /// Nothing is read before this succeeds, so an outage cannot hide a revalidation
    /// from the process that made it.
    pub async fn deliver_revalidations(&self) -> Result<(), CustomCacheError> {
        let Some(Delivery { up_to, tags }) = self.outbox.next_delivery() else { return Ok(()) };
        let tags = tags.unwrap_or_else(|| self.scopes.lock().iter().cloned().collect());
        let at = unix_millis();
        self.call(Method::RevalidateTags { tags: tags.clone(), at }).await?;
        self.applied.lock().extend(tags.into_iter().map(|tag| (tag, at)));
        self.outbox.confirm(up_to);
        Ok(())
    }

    /// Handlers only tell when tags were last revalidated, so changed ones are found
    /// by asking about many at once and splitting the groups that changed.
    async fn revalidated_since(&self, since: u64) -> Result<Vec<(String, u64)>, CustomCacheError> {
        let watched: Vec<String> =
            self.watched.lock().iter().map(|(tag, ())| tag.clone()).collect();
        let mut groups: Vec<Vec<String>> =
            watched.chunks(TAGS_PER_CALL).map(<[String]>::to_vec).collect();
        let mut changed = Vec::new();
        while !groups.is_empty() {
            let asked = try_join_all(groups.into_iter().map(|tags| async move {
                let reply = self.call(Method::LastRevalidated { tags: tags.clone() }).await?;
                Ok((tags, millis_from_js(reply.details.at)))
            }))
            .await?;
            groups = Vec::new();
            for (mut tags, at) in asked.into_iter().filter(|(_, at)| *at >= since) {
                if tags.len() > 1 {
                    let rest = tags.split_off(tags.len() / 2);
                    groups.extend([tags, rest]);
                } else if let Some(tag) = tags.pop() {
                    changed.push((tag, at));
                }
            }
        }
        Ok(changed)
    }

    /// Copies revalidations made by other processes into this process's own record,
    /// which its in-process caches check.
    async fn sync(&self) -> Result<(), CustomCacheError> {
        self.deliver_revalidations().await?;
        let now = unix_millis();
        let unchecked_since = self.unchecked_since.swap(u64::MAX, Ordering::AcqRel);
        let checked_at = self.checked_at.load(Ordering::Acquire);
        let since = checked_at.min(unchecked_since).min(now).saturating_sub(LOOK_BACK_MS);
        let revalidated = match self.revalidated_since(since).await {
            Ok(revalidated) => revalidated,
            Err(error) => {
                self.unchecked_since.fetch_min(unchecked_since, Ordering::AcqRel);
                return Err(error);
            }
        };
        let mut applied = self.applied.lock();
        applied.retain(|_, at| *at >= since);
        let changed: Vec<String> = revalidated
            .into_iter()
            .filter(|(tag, at)| applied.insert(tag.clone(), *at) != Some(*at))
            .map(|(tag, _)| tag)
            .collect();
        drop(applied);
        if !changed.is_empty() {
            shared_use_cache::revalidate_tags(changed);
        }
        self.checked_at.store(now, Ordering::Release);
        Ok(())
    }

    pub async fn follow_revalidations(self: Arc<Self>) {
        let mut was_reachable = true;
        loop {
            let _ = time::timeout(SYNC_INTERVAL, self.outbox.added()).await;
            let result = self.sync().await;
            if let Err(error) = &result
                && was_reachable
            {
                tracing::warn!("Cannot read tag revalidations: {error}");
            }
            was_reachable = result.is_ok();
        }
    }
}

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "Float to integer casts saturate, and fractions of a millisecond do not matter"
)]
fn millis_from_js(millis: f64) -> u64 {
    millis.ceil() as u64
}

fn remote_store() -> Result<(Arc<CustomStore>, Duration), CustomCacheError> {
    let remote = Config::get().and_then(|config| config.use_cache.remote.as_ref());
    let name = remote.map(|layer| layer.handler.as_str()).unwrap_or_default();
    let store =
        custom_store(name).ok_or_else(|| CustomCacheError::NotConfigured(name.to_string()))?;
    store.add_scope(USE_CACHE_SCOPE);
    let default_ttl = remote.map(|layer| layer.default_ttl_secs).unwrap_or_default();
    Ok((store, Duration::from_secs(default_ttl)))
}

fn use_cache_key(key: &str) -> String {
    super::hashed_key(USE_CACHE_SCOPE, key)
}

/// Calls that find the same version can share a result.
fn version() -> String {
    ComputedSince::now().revalidations.to_string()
}

#[op2]
#[serde]
pub async fn op_custom_cache_read(#[string] key: String) -> Result<RemoteRead, CustomCacheError> {
    let (store, _) = remote_store()?;
    let started = ComputedSince::now();
    let hit = store.read(&use_cache_key(&key)).await?;
    let hit = hit.and_then(|(value, mut tags)| {
        tags.retain(|tag| tag != USE_CACHE_SCOPE);
        Some(RemoteHit { value: String::from_utf8(value).ok()?, tags })
    });
    Ok(RemoteRead {
        version: started.revalidations.to_string(),
        since: Some(started.at_ms.to_string()),
        hit,
    })
}

#[op2]
pub async fn op_custom_cache_write(
    #[string] key: String,
    #[string] value: String,
    #[smi] ttl_ms: u32,
    #[serde] mut tags: Vec<String>,
    #[string] since: String,
) -> Result<(), CustomCacheError> {
    let (store, default_ttl) = remote_store()?;
    let ttl = if ttl_ms == 0 { default_ttl } else { Duration::from_millis(u64::from(ttl_ms)) };
    tags.push(USE_CACHE_SCOPE.to_string());
    let computed_since = since.parse().unwrap_or_default();
    store.write(&use_cache_key(&key), value.as_bytes(), ttl, tags, computed_since).await
}

#[op2]
pub async fn op_custom_cache_delete(#[string] key: String) -> Result<(), CustomCacheError> {
    remote_store()?.0.delete(&use_cache_key(&key)).await
}

#[op2]
#[string]
pub fn op_custom_cache_version() -> String {
    version()
}

#[op2]
pub async fn op_custom_cache_revalidate_tag(#[string] tag: String) -> Result<(), CustomCacheError> {
    remote_store()?.0.revalidate_tag(&tag).await;
    Ok(())
}

pub fn ops() -> Vec<OpDecl> {
    vec![
        op_cache_handler_next(),
        op_cache_handler_reply(),
        op_custom_cache_read(),
        op_custom_cache_write(),
        op_custom_cache_delete(),
        op_custom_cache_version(),
        op_custom_cache_revalidate_tag(),
    ]
}

#[cfg(test)]
#[expect(clippy::expect_used, clippy::panic)]
mod tests {
    use std::{env, fs, path::PathBuf};

    use uuid::Uuid;

    use super::*;

    const HANDLER: &str = r"
        const entries = new Map()
        const revalidated = new Map()
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
        export default {
          async get(key) {
            if (key === 'slow') await wait(400)
            if (key === 'hangs') await new Promise(() => {})
            if (key === 'throws') throw new Error('store is down')
            if (key === 'invalid') return { value: 'text', tags: [], storedAt: 1 }
            if (key === 'crashes') setTimeout(() => { throw new Error('unrelated bug') }, 0)
            return entries.get(key)
          },
          async set(key, entry) { entries.set(key, entry) },
          async delete(key) {
            if (key.startsWith('revalidate elsewhere: ')) revalidated.set(key.slice(22), Date.now())
            entries.delete(key)
          },
          async revalidateTags(tags, at) { for (const tag of tags) revalidated.set(tag, at) },
          async lastRevalidated(tags) {
            return Math.max(0, ...tags.map(tag => revalidated.get(tag) ?? 0))
          },
        }
    ";

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir = env::temp_dir().join(format!("rari-cache-handler-{}", Uuid::new_v4()));
            fs::create_dir(&dir).expect("temp dir");
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    async fn start(name: &str, source: &str) -> (TempDir, Result<(), RariError>) {
        let dir = TempDir::new();
        fs::write(dir.0.join("handler.mjs"), source).expect("write handler");
        let handlers = FxHashMap::from_iter([(name.to_string(), "handler.mjs".to_string())]);
        let started = start_custom_handlers(&handlers, &dir.0, FxHashMap::default()).await;
        (dir, started)
    }

    async fn store() -> (TempDir, Arc<CustomStore>) {
        let name = Uuid::new_v4().to_string();
        let (dir, started) = start(&name, HANDLER).await;
        started.expect("start");
        (dir, custom_store(&name).expect("registered"))
    }

    fn ignore_tags_from_other_tests(store: &Arc<CustomStore>) {
        STORES.lock().retain(|_, registered| !Arc::ptr_eq(registered, store));
    }

    async fn write(store: &CustomStore, key: &str, tag: &str, since: u64) {
        let ttl = Duration::from_mins(1);
        store.write(key, b"\x00\xff", ttl, vec![tag.to_string()], since).await.expect("write");
    }

    async fn has(store: &CustomStore, key: &str) -> bool {
        store.read(key).await.expect("read").is_some()
    }

    #[tokio::test]
    async fn calls_can_share_a_result_until_something_is_revalidated() {
        let mut is_shared = false;
        // Other tests may revalidate something at any time.
        for _ in 0..200 {
            let before = version();
            time::sleep(Duration::from_millis(3)).await;
            is_shared |= version() == before;
        }
        assert!(is_shared);

        let before = version();
        shared_use_cache::revalidate_tags(["tag".to_string()]);
        assert_ne!(version(), before);
    }

    #[tokio::test]
    async fn entries_round_trip_until_deleted_or_expired() {
        let (_dir, store) = store().await;
        write(&store, "key", "tag", unix_millis()).await;
        let (value, tags) = store.read("key").await.expect("read").expect("hit");
        assert_eq!((value.as_slice(), tags), (b"\x00\xff".as_slice(), vec!["tag".to_string()]));

        store.delete("key").await.expect("delete");
        assert!(!has(&store, "key").await);

        let ttl = Duration::from_millis(1);
        store.write("short", b"", ttl, Vec::new(), unix_millis()).await.expect("write");
        time::sleep(Duration::from_millis(20)).await;
        assert!(!has(&store, "short").await, "the store kept it, so rari must check");
    }

    #[tokio::test]
    async fn a_revalidated_tag_rejects_values_computed_before_it() {
        let (_dir, store) = store().await;
        let before = unix_millis();
        write(&store, "key", "tag", before).await;
        write(&store, "other", "other", before).await;

        store.revalidate_tag("tag").await;

        assert!(!has(&store, "key").await);
        assert!(has(&store, "other").await);
        write(&store, "key", "tag", before).await;
        assert!(!has(&store, "key").await, "computed before the revalidation");
        write(&store, "key", "tag", unix_millis() + 1).await;
        assert!(has(&store, "key").await);
    }

    #[tokio::test]
    async fn one_slow_lookup_does_not_hold_up_others() {
        let (_dir, store) = store().await;
        let started = Instant::now();
        let slow = store.read("slow");
        let fast = async {
            store.read("fast").await.expect("read");
            started.elapsed()
        };
        let (slow, fast) = tokio::join!(slow, fast);
        slow.expect("read");
        assert!(fast < Duration::from_millis(300), "{fast:?}");
    }

    #[tokio::test]
    async fn a_broken_handler_is_an_error_and_never_hangs() {
        let (_dir, store) = store().await;
        let failure = |result: Result<_, CustomCacheError>| match result {
            Err(CustomCacheError::Failed(_, message)) => message,
            other => panic!("expected a failure, got {other:?}"),
        };
        assert!(failure(store.read("throws").await).contains("store is down"));
        assert!(failure(store.read("invalid").await).contains("Uint8Array"));

        assert!(matches!(store.read("hangs").await, Err(CustomCacheError::Timeout(_))));
        let paused = Instant::now();
        assert!(store.read("fast").await.is_err());
        assert!(paused.elapsed() < Duration::from_millis(100));

        time::sleep(PAUSE_AFTER_TIMEOUT).await;
        assert!(store.read("fast").await.is_ok());
    }

    #[tokio::test]
    async fn an_uncaught_error_in_the_handler_does_not_end_caching() {
        let (_dir, store) = store().await;
        let _ = store.read("crashes").await;
        time::sleep(Duration::from_millis(50)).await;
        let recovered = async {
            while store.read("fast").await.is_err() {
                time::sleep(Duration::from_millis(100)).await;
            }
        };
        time::timeout(Duration::from_secs(10), recovered).await.expect("handlers work again");
    }

    #[tokio::test]
    async fn revalidations_elsewhere_reach_the_in_process_record_once() {
        let (_dir, store) = store().await;
        let tags: Vec<String> = (0..50).map(|index| format!("elsewhere-{index}")).collect();
        let unwatched = ["elsewhere-unwatched".to_string()];
        watch_tags(&tags, unix_millis());
        let before = shared_use_cache::revalidations();
        store.sync().await.expect("sync");
        assert!(shared_use_cache::tags_unchanged_since(&tags, before));

        store.delete("revalidate elsewhere: elsewhere-7").await.expect("other process");
        store.delete("revalidate elsewhere: elsewhere-unwatched").await.expect("other process");
        store.sync().await.expect("sync");
        assert!(!shared_use_cache::tags_unchanged_since(&tags[7..8], before));
        assert!(shared_use_cache::tags_unchanged_since(&tags[..7], before));
        assert!(shared_use_cache::tags_unchanged_since(&tags[8..], before));
        assert!(shared_use_cache::tags_unchanged_since(&unwatched, before));

        let applied = shared_use_cache::revalidations();
        store.sync().await.expect("sync");
        assert!(shared_use_cache::tags_unchanged_since(&tags, applied), "applied only once");
    }

    #[tokio::test]
    async fn revalidations_during_a_long_computation_are_noticed() {
        let (_dir, store) = store().await;
        let tag = ["revalidated-while-computing".to_string()];
        let at = unix_millis() - 6 * LOOK_BACK_MS;
        let revalidate = Method::RevalidateTags { tags: tag.to_vec(), at };
        store.call(revalidate).await.expect("other process");
        let before = shared_use_cache::revalidations();
        store.sync().await.expect("sync");
        assert!(shared_use_cache::tags_unchanged_since(&tag, before), "not watched yet");

        write(&store, "key", &tag[0], at - 1).await;
        store.sync().await.expect("sync");
        assert!(!shared_use_cache::tags_unchanged_since(&tag, before));
    }

    #[test]
    fn calls_nobody_waits_for_are_forgotten() {
        let mut open = OpenCalls::default();
        let (reply, timed_out) = oneshot::channel();
        open.add(1, reply);
        let (reply, _waiting) = oneshot::channel();
        open.add(2, reply);
        drop(timed_out);
        let (reply, _also_waiting) = oneshot::channel();
        open.add(3, reply);
        let mut ids: Vec<u32> = open.0.into_keys().collect();
        ids.sort_unstable();
        assert_eq!(ids, [2, 3]);
    }

    #[tokio::test]
    async fn entries_with_a_tag_that_is_no_longer_watched_are_not_served() {
        let (_dir, store) = store().await;
        ignore_tags_from_other_tests(&store);
        let first = ["unwatched-first".to_string()];
        let rest: Vec<String> =
            (0..MAX_WATCHED_TAGS.get()).map(|index| format!("unwatched-{index}")).collect();
        let before = shared_use_cache::revalidations();
        store.watch(&first, unix_millis());
        store.watch(&rest[1..], unix_millis());
        assert!(shared_use_cache::tags_unchanged_since(&first, before));
        store.watch(&rest[..1], unix_millis());
        assert!(!shared_use_cache::tags_unchanged_since(&first, before));
        assert!(shared_use_cache::tags_unchanged_since(&rest, before));
    }

    #[tokio::test]
    async fn an_incomplete_handler_stops_the_server_from_starting() {
        let (_dir, started) =
            start("incomplete", "export default { get() {}, set() {}, delete() {} }").await;
        let message = started.expect_err("unusable").to_string();
        assert!(message.contains("cache.handlers.incomplete"), "{message}");
        assert!(message.contains("revalidateTags, lastRevalidated"), "{message}");
        assert!(custom_store("incomplete").is_none());
    }
}
