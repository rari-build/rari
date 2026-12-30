use std::{
    cell::RefCell,
    collections::VecDeque,
    fmt::Display,
    rc::Rc,
    sync::{Arc, LazyLock, OnceLock},
    time::{Duration, Instant},
};

use deno_core::{Extension, OpState, extension, op2};
use deno_error::JsErrorBox;
use futures::{future::join_all, join};
use redis::{FromRedisValue, aio::MultiplexedConnection};
use rustc_hash::FxHashMap;
use tokio::{
    runtime::Handle,
    sync::{Mutex, Notify},
    time,
};
use uuid::Uuid;

use super::{
    MAX_REVALIDATED_TAGS, RemoteHit, RemoteRead,
    custom_cache::{CustomStore, custom_stores},
    ttl_policy::ttl_ms_to_secs,
};
use crate::{
    runtime::{ext::ExtensionTrait, shared_use_cache},
    server::config::Config,
};

const DEFAULT_TTL_SECS: u64 = 60;
const REDIS_TIMEOUT: Duration = Duration::from_secs(2);

pub const TEST_REDIS_URL: &str = "redis://localhost:6379";

extension!(
    rari_redis_cache,
    ops = [
        op_cache_remote_read,
        op_cache_remote_write,
        op_cache_remote_delete,
        op_cache_remote_version,
        op_cache_remote_revalidate_tag,
        op_use_cache_remote_handler
    ],
    options = {},
    state = |state, _options| {
        state.put(Arc::new(RedisCacheState::from_config()));
    },
);

impl ExtensionTrait<()> for rari_redis_cache {
    fn init((): ()) -> Extension {
        Self::init()
    }
}

pub fn extensions(_options: Option<()>, is_snapshot: bool) -> Vec<Extension> {
    vec![rari_redis_cache::build((), is_snapshot)]
}

const REVALIDATIONS_KEY: &str = "rari:use-cache:revalidations";
const SYNC_INTERVAL: Duration = Duration::from_secs(1);
const RECONNECT_BACKOFF: Duration = Duration::from_secs(1);

/// The record is one sorted set, so Redis can only evict all of it at once:
/// `e` is a random epoch, `c` counts revalidations, `f` is the count below which
/// forgotten tags may have been revalidated, and `t:<tag>` is the count when that
/// tag was last revalidated. A lost record gets a new epoch, which rejects every
/// older tagged entry.
const SCRIPT_PRELUDE: &str = r"
local record = KEYS[1]
local function score(member) return redis.call('ZSCORE', record, member) end
local epoch, count = score('e'), tonumber(score('c'))
if not epoch or not count then
  redis.call('DEL', record)
  redis.call('ZADD', record, ARGV[1], 'e', 0, 'c', 0, 'f')
  epoch, count = score('e'), 0
end
local function unchanged(tags_json, since_epoch, since)
  local tags = cjson.decode(tags_json)
  if #tags == 0 then return true end
  if since_epoch ~= epoch then return false end
  if since == count then return true end
  local floor = tonumber(score('f') or count)
  for _, tag in ipairs(tags) do
    if tonumber(score('t:' .. tag) or floor) > since then return false end
  end
  return true
end
";

const VERSION_SCRIPT: &str = "return {epoch, count}";

const READ_SCRIPT: &str = r"
local entry = redis.call('GET', KEYS[2])
if entry then
  local since_epoch, since, tags, value = string.match(entry, '^(%d+)/(%d+)\n([^\n]*)\n(.*)$')
  if value and unchanged(tags, since_epoch, tonumber(since)) then
    return {epoch, count, tags, value}
  end
end
return {epoch, count, false, false}
";

const WRITE_SCRIPT: &str = r"
local since_epoch, since, tags, value, ttl = ARGV[2], ARGV[3], ARGV[4], ARGV[5], tonumber(ARGV[6])
if not unchanged(tags, since_epoch, tonumber(since)) then return 0 end
local entry = since_epoch .. '/' .. since .. '\n' .. tags .. '\n' .. value
if ttl == 0 then redis.call('SET', KEYS[2], entry)
else redis.call('SET', KEYS[2], entry, 'EX', ttl) end
return 1
";

const REVALIDATE_SCRIPT: &str = r"
for _, tag in ipairs(cjson.decode(ARGV[2])) do
  local member = 't:' .. tag
  if not score(member) and redis.call('ZCARD', record) >= tonumber(ARGV[3]) + 3 then
    redis.call('DEL', record)
    redis.call('ZADD', record, epoch, 'e', count, 'f')
  end
  count = count + 1
  redis.call('ZADD', record, count, 'c', count, member)
end
return {epoch, count}
";

const CHANGES_SCRIPT: &str = r"
local since = tonumber(ARGV[3])
if ARGV[2] ~= epoch or tonumber(score('f') or count) > since then return {epoch, count, false} end
local tags = {}
for _, member in ipairs(redis.call('ZRANGEBYSCORE', record, '(' .. ARGV[3], count)) do
  if string.sub(member, 1, 2) == 't:' then tags[#tags + 1] = string.sub(member, 3) end
end
return {epoch, count, tags}
";

#[derive(Clone, Debug, PartialEq, Eq)]
struct Version {
    epoch: String,
    revalidations: u64,
}

impl Version {
    fn encode(&self) -> String {
        format!("{}/{}", self.epoch, self.revalidations)
    }

    fn decode(version: &str) -> Option<Self> {
        let (epoch, revalidations) = version.split_once('/')?;
        Some(Self { epoch: epoch.to_string(), revalidations: revalidations.parse().ok()? })
    }
}

fn new_epoch() -> u64 {
    let (random, _) = Uuid::new_v4().as_u64_pair();
    (random >> 12).max(1)
}

/// Returns this process's revalidation count once the tags are recorded.
type RecordLocally = Box<dyn Fn(Option<Vec<String>>) -> u64 + Send + Sync>;

const MAX_APPLIED_VERSIONS: usize = 1000;

/// The Redis revalidations already copied into this process's own record, which the
/// in-process caches check. `record` gets the changed tags, or `None` for every tag.
struct LocalCopy {
    applied: parking_lot::Mutex<AppliedVersions>,
    record: RecordLocally,
}

/// Each Redis version with this process's revalidation count when it was applied,
/// oldest first. It turns the count a render started at into a Redis version.
#[derive(Default)]
struct AppliedVersions(VecDeque<(u64, Version)>);

impl AppliedVersions {
    fn latest(&self) -> Option<&Version> {
        self.0.back().map(|(_, version)| version)
    }

    fn push(&mut self, local_revalidations: u64, version: Version) {
        if self.0.len() >= MAX_APPLIED_VERSIONS {
            self.0.pop_front();
        }
        self.0.push_back((local_revalidations, version));
    }

    fn at(&self, local_revalidations: u64) -> Option<&Version> {
        let newer = self.0.partition_point(|(applied_at, _)| *applied_at <= local_revalidations);
        self.0.get(newer.checked_sub(1)?).map(|(_, version)| version)
    }
}

fn record_in_process(changed_tags: Option<Vec<String>>) -> u64 {
    match changed_tags {
        Some(tags) => shared_use_cache::revalidate_tags(tags),
        None => shared_use_cache::revalidate_every_tag(),
    }
    shared_use_cache::revalidations()
}

/// What this process knows about the revalidations of one Redis server.
#[derive(Clone)]
struct ServerRecord {
    local_copy: Arc<LocalCopy>,
    outbox: Arc<Outbox>,
}

static SERVER_RECORDS: LazyLock<parking_lot::Mutex<FxHashMap<String, ServerRecord>>> =
    LazyLock::new(parking_lot::Mutex::default);

fn server_record(url: &str) -> ServerRecord {
    let mut records = SERVER_RECORDS.lock();
    records
        .entry(url.to_string())
        .or_insert_with(|| ServerRecord {
            local_copy: Arc::new(LocalCopy::new(Box::new(record_in_process))),
            outbox: Arc::default(),
        })
        .clone()
}

impl LocalCopy {
    fn new(record: RecordLocally) -> Self {
        Self { applied: parking_lot::Mutex::default(), record }
    }

    fn applied(&self) -> Option<Version> {
        self.applied.lock().latest().cloned()
    }

    fn version_at(&self, local_revalidations: u64) -> Option<Version> {
        self.applied.lock().at(local_revalidations).cloned()
    }

    fn apply(&self, version: Version, changed_tags: Option<Vec<String>>) {
        let mut applied = self.applied.lock();
        let local_revalidations = (self.record)(changed_tags);
        let is_older = applied.latest().is_some_and(|applied| {
            applied.epoch == version.epoch && applied.revalidations > version.revalidations
        });
        if !is_older {
            applied.push(local_revalidations, version);
        }
    }

    fn apply_own(&self, version: Version, tags: Vec<String>) {
        let mut applied = self.applied.lock();
        let added = tags.len() as u64;
        let local_revalidations = (self.record)(Some(tags));
        let is_next = applied.latest().is_some_and(|applied| {
            applied.epoch == version.epoch && applied.revalidations + added == version.revalidations
        });
        if is_next {
            applied.push(local_revalidations, version);
        }
    }
}

/// Tags revalidated here that Redis has not confirmed yet. Nothing is read from
/// Redis before they are delivered, so an outage cannot hide a revalidation from
/// the process that made it.
#[derive(Default)]
pub struct Outbox {
    waiting: parking_lot::Mutex<Waiting>,
    added: Notify,
}

#[derive(Default)]
struct Waiting {
    queued: u64,
    tags: FxHashMap<String, u64>,
    every_tag: bool,
}

pub struct Delivery {
    pub up_to: u64,
    pub tags: Option<Vec<String>>,
}

impl Outbox {
    pub fn queue(&self, tag: String, max_tags: usize) {
        let mut waiting = self.waiting.lock();
        waiting.queued += 1;
        let queued = waiting.queued;
        waiting.tags.insert(tag, queued);
        if waiting.tags.len() > max_tags {
            waiting.every_tag = true;
        }
        if waiting.every_tag {
            waiting.tags.clear();
        }
        self.added.notify_one();
    }

    pub async fn added(&self) {
        self.added.notified().await;
    }

    pub fn next_delivery(&self) -> Option<Delivery> {
        let waiting = self.waiting.lock();
        if waiting.every_tag {
            return Some(Delivery { up_to: waiting.queued, tags: None });
        }
        let tags = (!waiting.tags.is_empty()).then(|| waiting.tags.keys().cloned().collect())?;
        Some(Delivery { up_to: waiting.queued, tags: Some(tags) })
    }

    pub fn confirm(&self, up_to: u64) {
        let mut waiting = self.waiting.lock();
        waiting.tags.retain(|_, queued| *queued > up_to);
        if waiting.queued == up_to {
            waiting.every_tag = false;
        }
    }
}

type StoredEntry = (Vec<u8>, Vec<u8>);

#[derive(Default)]
struct ConnectionSlot {
    open: Option<MultiplexedConnection>,
    failed_at: Option<Instant>,
}

pub struct RedisCacheState {
    url: Option<String>,
    default_ttl_secs: u64,
    record_key: String,
    local_copy: Arc<LocalCopy>,
    outbox: Arc<Outbox>,
    connection: Mutex<ConnectionSlot>,
}

impl RedisCacheState {
    pub fn from_config() -> Self {
        let remote = Config::get().and_then(|config| config.use_cache.remote.as_ref());

        let url = remote.and_then(|remote| match remote.handler.as_str() {
            "test" => Some(TEST_REDIS_URL.to_string()),
            _ => remote.url.clone(),
        });
        let default_ttl_secs =
            remote.map(|remote| remote.default_ttl_secs).unwrap_or(DEFAULT_TTL_SECS);

        Self::new(url, default_ttl_secs)
    }

    fn new(url: Option<String>, default_ttl_secs: u64) -> Self {
        let ServerRecord { local_copy, outbox } = server_record(url.as_deref().unwrap_or_default());
        Self {
            url,
            default_ttl_secs,
            record_key: REVALIDATIONS_KEY.to_string(),
            local_copy,
            outbox,
            connection: Mutex::new(ConnectionSlot::default()),
        }
    }

    async fn connection(&self) -> Result<MultiplexedConnection, RedisCacheError> {
        let Some(url) = self.url.as_deref() else {
            return Err(RedisCacheError::NotConfigured);
        };

        let mut slot = self.connection.lock().await;
        if let Some(connection) = slot.open.as_ref() {
            return Ok(connection.clone());
        }
        if slot.failed_at.is_some_and(|at| at.elapsed() < RECONNECT_BACKOFF) {
            return Err(RedisCacheError::Unreachable);
        }

        let client = redis::Client::open(url)?;
        let connected = time::timeout(REDIS_TIMEOUT, client.get_multiplexed_async_connection())
            .await
            .map_err(|_| RedisCacheError::Timeout)
            .and_then(|result| result.map_err(RedisCacheError::from));
        match connected {
            Ok(connection) => {
                *slot = ConnectionSlot { open: Some(connection.clone()), failed_at: None };
                Ok(connection)
            }
            Err(error) => {
                slot.failed_at = Some(Instant::now());
                Err(error)
            }
        }
    }

    async fn close_connection(&self) {
        self.connection.lock().await.open = None;
    }

    async fn try_query<T: FromRedisValue>(&self, cmd: &redis::Cmd) -> Result<T, RedisCacheError> {
        let mut connection = self.connection().await?;
        match time::timeout(REDIS_TIMEOUT, cmd.query_async(&mut connection)).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(error)) => {
                if error.is_unrecoverable_error() {
                    self.close_connection().await;
                }
                Err(error.into())
            }
            Err(_) => {
                self.close_connection().await;
                Err(RedisCacheError::Timeout)
            }
        }
    }

    /// Runs `cmd` again on a new connection if Redis closed the old one.
    async fn query<T: FromRedisValue>(&self, cmd: &redis::Cmd) -> Result<T, RedisCacheError> {
        match self.try_query(cmd).await {
            Err(RedisCacheError::Redis(error)) if error.is_unrecoverable_error() => {
                self.try_query(cmd).await
            }
            result => result,
        }
    }

    fn script(&self, body: &str, keys: &[&str]) -> redis::Cmd {
        let mut cmd = redis::cmd("EVAL");
        cmd.arg(format!("{SCRIPT_PRELUDE}{body}"))
            .arg(keys.len() + 1)
            .arg(&self.record_key)
            .arg(keys)
            .arg(new_epoch());
        cmd
    }

    async fn version(&self) -> Result<Version, RedisCacheError> {
        self.deliver_revalidations().await?;
        let (epoch, revalidations) = self.query(&self.script(VERSION_SCRIPT, &[])).await?;
        let version = Version { epoch, revalidations };
        self.sync_local_copy(&version).await?;
        Ok(version)
    }

    async fn read(&self, key: &str) -> Result<(Version, Option<RemoteHit>), RedisCacheError> {
        let (version, hit) = self.read_entry(key).await?;
        let hit = hit.and_then(|(tags, value)| {
            Some(RemoteHit {
                tags: serde_json::from_slice(&tags).ok()?,
                value: String::from_utf8(value).ok()?,
            })
        });
        Ok((version, hit))
    }

    pub(crate) async fn read_bytes(&self, key: &str) -> Result<Option<Vec<u8>>, RedisCacheError> {
        let (_, hit) = self.read_entry(key).await?;
        Ok(hit.map(|(_, value)| value))
    }

    async fn read_entry(
        &self,
        key: &str,
    ) -> Result<(Version, Option<StoredEntry>), RedisCacheError> {
        self.deliver_revalidations().await?;
        let (epoch, revalidations, tags, value): (String, u64, Option<Vec<u8>>, Option<Vec<u8>>) =
            self.query(&self.script(READ_SCRIPT, &[key])).await?;
        let version = Version { epoch, revalidations };
        self.sync_local_copy(&version).await?;
        Ok((version, tags.zip(value)))
    }

    async fn write(
        &self,
        key: &str,
        value: &str,
        ttl_ms: u32,
        tags: &[String],
        since: &Version,
    ) -> Result<(), RedisCacheError> {
        let ttl_secs =
            if ttl_ms == 0 { self.default_ttl_secs } else { u64::from(ttl_ms_to_secs(ttl_ms)) };
        self.write_entry(key, value.as_bytes(), ttl_secs, tags, since).await.map(|_| ())
    }

    /// Stores what this process computed from data read when it had recorded
    /// `local_revalidations`. Returns whether it is still current and was stored.
    pub(crate) async fn write_computed(
        &self,
        key: &str,
        value: &[u8],
        ttl_secs: u64,
        tags: &[String],
        local_revalidations: u64,
    ) -> Result<bool, RedisCacheError> {
        match self.local_copy.version_at(local_revalidations) {
            Some(since) => self.write_entry(key, value, ttl_secs, tags, &since).await,
            None => Ok(false),
        }
    }

    async fn write_entry(
        &self,
        key: &str,
        value: &[u8],
        ttl_secs: u64,
        tags: &[String],
        since: &Version,
    ) -> Result<bool, RedisCacheError> {
        let mut cmd = self.script(WRITE_SCRIPT, &[key]);
        cmd.arg(&since.epoch)
            .arg(since.revalidations)
            .arg(serde_json::to_string(tags)?)
            .arg(value)
            .arg(ttl_secs);
        self.query(&cmd).await
    }

    pub(crate) async fn delete(&self, key: &str) -> Result<bool, RedisCacheError> {
        self.query(redis::cmd("DEL").arg(key)).await
    }

    pub(crate) async fn revalidate_tag(&self, tag: String) -> Result<(), RedisCacheError> {
        if self.url.is_none() {
            return Err(RedisCacheError::NotConfigured);
        }
        self.outbox.queue(tag, MAX_REVALIDATED_TAGS);
        if let Err(error) = self.deliver_revalidations().await {
            tracing::warn!("Redis did not confirm a tag revalidation, will retry: {error}");
        }
        Ok(())
    }

    /// A delivery may be repeated if Redis applied it but the reply was lost, which
    /// only invalidates more.
    async fn deliver_revalidations(&self) -> Result<(), RedisCacheError> {
        let Some(Delivery { up_to, tags }) = self.outbox.next_delivery() else { return Ok(()) };
        match tags {
            Some(tags) => {
                let mut cmd = self.script(REVALIDATE_SCRIPT, &[]);
                cmd.arg(serde_json::to_string(&tags)?).arg(MAX_REVALIDATED_TAGS);
                let (epoch, revalidations) = self.query(&cmd).await?;
                self.local_copy.apply_own(Version { epoch, revalidations }, tags);
            }
            None => {
                self.delete(&self.record_key).await?;
            }
        }
        self.outbox.confirm(up_to);
        Ok(())
    }

    async fn changed_tags(
        &self,
        since: &Version,
    ) -> Result<(Version, Option<Vec<String>>), RedisCacheError> {
        let mut cmd = self.script(CHANGES_SCRIPT, &[]);
        cmd.arg(&since.epoch).arg(since.revalidations);
        let (epoch, revalidations, tags) = self.query(&cmd).await?;
        Ok((Version { epoch, revalidations }, tags))
    }

    async fn sync_local_copy(&self, latest: &Version) -> Result<(), RedisCacheError> {
        let (version, changed_tags) = match self.local_copy.applied() {
            Some(applied) if applied == *latest => return Ok(()),
            Some(applied) => self.changed_tags(&applied).await?,
            None => (latest.clone(), None),
        };
        self.local_copy.apply(version, changed_tags);
        Ok(())
    }
}

/// One connection per Redis server, shared by every cache layer stored there.
static LAYER_STORES: LazyLock<parking_lot::Mutex<FxHashMap<String, Arc<RedisCacheState>>>> =
    LazyLock::new(parking_lot::Mutex::default);
static SERVER_RUNTIME: OnceLock<Handle> = OnceLock::new();

pub fn layer_store(url: &str) -> Arc<RedisCacheState> {
    let mut stores = LAYER_STORES.lock();
    Arc::clone(
        stores.entry(url.to_string()).or_insert_with(|| {
            Arc::new(RedisCacheState::new(Some(url.to_string()), DEFAULT_TTL_SECS))
        }),
    )
}

fn layer_stores() -> Vec<Arc<RedisCacheState>> {
    LAYER_STORES.lock().values().cloned().collect()
}

pub fn queue_for_layers(tag: &str) {
    for store in layer_stores() {
        store.outbox.queue(tag.to_string(), MAX_REVALIDATED_TAGS);
    }
    for store in custom_stores() {
        store.queue_revalidation(tag);
    }
}

async fn deliver_for_layers() {
    let deliver = |store: Arc<RedisCacheState>| async move {
        if let Err(error) = store.deliver_revalidations().await {
            tracing::warn!("Redis did not confirm a tag revalidation, will retry: {error}");
        }
    };
    let deliver_custom = |store: Arc<CustomStore>| async move { store.try_delivery().await };
    join!(
        join_all(layer_stores().into_iter().map(deliver)),
        join_all(custom_stores().into_iter().map(deliver_custom)),
    );
}

/// Waits until Redis has every tag queued for the cache layers, or cannot be reached.
/// It runs on the server's runtime because the connections live there.
#[op2]
pub async fn op_use_cache_deliver_revalidations() {
    let Some(runtime) = SERVER_RUNTIME.get() else { return };
    if let Err(error) = runtime.spawn(deliver_for_layers()).await {
        tracing::error!("Delivering tag revalidations to Redis failed: {error}");
    }
}

fn followed_stores() -> Vec<Arc<RedisCacheState>> {
    let mut stores = layer_stores();
    let remote = Config::get()
        .and_then(|config| config.use_cache.remote.as_ref())
        .filter(|layer| super::configured_remote_handler(layer) == Some("redis"));
    if remote.is_some() {
        let state = RedisCacheState::from_config();
        if !stores.iter().any(|store| store.url == state.url) {
            stores.push(Arc::new(state));
        }
    }
    stores
}

struct Follower {
    store: Arc<RedisCacheState>,
    was_reachable: bool,
}

impl Follower {
    async fn sync(&mut self) {
        let result = self.store.version().await;
        if let Err(error) = &result
            && self.was_reachable
        {
            tracing::warn!("Cannot read tag revalidations from Redis: {error}");
        }
        self.was_reachable = result.is_ok();
    }

    async fn run(mut self) {
        loop {
            let _ = time::timeout(SYNC_INTERVAL, self.store.outbox.added()).await;
            self.sync().await;
        }
    }
}

/// Keeps the in-process caches up to date with tags revalidated by other processes.
/// The first sync runs before this returns, so it cannot discard what warmup stores.
pub async fn follow_remote_revalidations() {
    let _ = SERVER_RUNTIME.set(Handle::current());
    let first_syncs = followed_stores().into_iter().map(|store| async move {
        let mut follower = Follower { store, was_reachable: true };
        follower.sync().await;
        follower
    });
    for follower in join_all(first_syncs).await {
        tokio::spawn(follower.run());
    }
    for store in custom_stores() {
        tokio::spawn(store.follow_revalidations());
    }
}

/// Gives revalidations still waiting for Redis a last chance when the server stops.
pub async fn deliver_remote_revalidations() {
    let report = |error: &dyn Display| {
        tracing::error!(
            "Some tag revalidations were never stored, so other instances may serve stale entries: {error}"
        );
    };
    for store in followed_stores() {
        if let Err(error) = store.deliver_revalidations().await {
            report(&error);
        }
    }
    for store in custom_stores() {
        if let Err(error) = store.deliver_revalidations().await {
            report(&error);
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum RedisCacheError {
    #[error("redis cache state is not initialized")]
    StateMissing,
    #[error("redis cache is not configured")]
    NotConfigured,
    #[error("redis: {0}")]
    Redis(#[from] redis::RedisError),
    #[error("redis timeout")]
    Timeout,
    #[error("redis is unreachable")]
    Unreachable,
    #[error("redis cache entry tags: {0}")]
    Tags(#[from] serde_json::Error),
    #[error("invalid redis cache version")]
    InvalidVersion,
}

fn js_error(error: &impl Display) -> JsErrorBox {
    JsErrorBox::generic(error.to_string())
}

#[op2]
#[string]
pub fn op_use_cache_remote_handler() -> Option<String> {
    Config::get()
        .and_then(|config| config.use_cache.remote.as_ref())
        .and_then(|layer| super::configured_remote_handler(layer).map(str::to_string))
}

fn get_redis_state(state: &Rc<RefCell<OpState>>) -> Result<Arc<RedisCacheState>, RedisCacheError> {
    state
        .borrow()
        .try_borrow::<Arc<RedisCacheState>>()
        .cloned()
        .ok_or(RedisCacheError::StateMissing)
}

fn redis_state(state: &Rc<RefCell<OpState>>) -> Result<Arc<RedisCacheState>, JsErrorBox> {
    get_redis_state(state).map_err(|e| js_error(&e))
}

#[op2]
#[serde]
pub async fn op_cache_remote_read(
    state: Rc<RefCell<OpState>>,
    #[string] key: String,
) -> Result<RemoteRead, JsErrorBox> {
    let (version, hit) = redis_state(&state)?.read(&key).await.map_err(|e| js_error(&e))?;
    Ok(RemoteRead { version: version.encode(), since: None, hit })
}

#[op2]
pub async fn op_cache_remote_write(
    state: Rc<RefCell<OpState>>,
    #[string] key: String,
    #[string] value: String,
    #[smi] ttl_ms: u32,
    #[serde] tags: Vec<String>,
    #[string] since: String,
) -> Result<(), JsErrorBox> {
    let since =
        Version::decode(&since).ok_or_else(|| js_error(&RedisCacheError::InvalidVersion))?;
    redis_state(&state)?.write(&key, &value, ttl_ms, &tags, &since).await.map_err(|e| js_error(&e))
}

#[op2]
pub async fn op_cache_remote_delete(
    state: Rc<RefCell<OpState>>,
    #[string] key: String,
) -> Result<(), JsErrorBox> {
    redis_state(&state)?.delete(&key).await.map(|_| ()).map_err(|e| js_error(&e))
}

#[op2]
#[string]
pub async fn op_cache_remote_version(state: Rc<RefCell<OpState>>) -> Result<String, JsErrorBox> {
    let version = redis_state(&state)?.version().await.map_err(|e| js_error(&e))?;
    Ok(version.encode())
}

#[op2]
pub async fn op_cache_remote_revalidate_tag(
    state: Rc<RefCell<OpState>>,
    #[string] tag: String,
) -> Result<(), JsErrorBox> {
    redis_state(&state)?.revalidate_tag(tag).await.map_err(|e| js_error(&e))
}

#[cfg(test)]
#[expect(clippy::expect_used)]
pub mod tests {
    use std::env;

    use super::*;

    const REDIS_URL_VAR: &str = "RARI_TEST_REDIS_URL";

    /// Skips without `RARI_TEST_REDIS_URL`. The server must be a scratch one.
    pub fn instance(record_key: &str) -> Option<RedisCacheState> {
        let Ok(url) = env::var(REDIS_URL_VAR) else {
            assert!(env::var("CI").is_err(), "{REDIS_URL_VAR} must be set in CI");
            tracing::warn!("skipped: {REDIS_URL_VAR} is not set");
            return None;
        };
        Some(RedisCacheState {
            record_key: record_key.to_string(),
            local_copy: Arc::new(LocalCopy::new(Box::new(|_| 0))),
            outbox: Arc::default(),
            ..RedisCacheState::new(Some(url), 60)
        })
    }

    const UNREACHABLE_URL: &str = "redis://127.0.0.1:1";

    fn unreachable(state: RedisCacheState) -> RedisCacheState {
        connected_to(UNREACHABLE_URL.to_string(), state)
    }

    fn reachable(state: RedisCacheState) -> RedisCacheState {
        connected_to(env::var(REDIS_URL_VAR).expect(REDIS_URL_VAR), state)
    }

    fn connected_to(url: String, state: RedisCacheState) -> RedisCacheState {
        RedisCacheState {
            url: Some(url),
            connection: Mutex::new(ConnectionSlot::default()),
            ..state
        }
    }

    fn unique(name: &str) -> String {
        format!("{name}-{}", Uuid::new_v4())
    }

    async fn stored(state: &RedisCacheState, key: &str) -> Option<String> {
        state.read(key).await.expect("read").1.map(|hit| hit.value)
    }

    async fn write(state: &RedisCacheState, key: &str, tag: &str, since: &Version) {
        state.write(key, "\"v\"", 60_000, &[tag.to_string()], since).await.expect("write");
    }

    #[tokio::test]
    async fn a_tag_revalidated_by_one_instance_rejects_entries_of_another() {
        let record = unique("record");
        let (Some(a), Some(b)) = (instance(&record), instance(&record)) else { return };
        let (key, tag) = (unique("key"), unique("tag"));

        let since = a.version().await.expect("version");
        write(&a, &key, &tag, &since).await;
        assert_eq!(stored(&b, &key).await.as_deref(), Some("\"v\""));

        b.revalidate_tag(tag.clone()).await.expect("revalidate");
        assert_eq!(stored(&a, &key).await, None);

        write(&a, &key, &tag, &since).await;
        assert_eq!(stored(&a, &key).await, None, "computed before the revalidation");

        let since = a.version().await.expect("version");
        write(&a, &key, &tag, &since).await;
        b.revalidate_tag(unique("unrelated")).await.expect("revalidate");
        assert!(stored(&b, &key).await.is_some());
    }

    type Recorded = Arc<parking_lot::Mutex<Vec<Option<Vec<String>>>>>;

    fn recording(state: RedisCacheState) -> (RedisCacheState, Recorded) {
        let recorded = Recorded::default();
        let log = Arc::clone(&recorded);
        let local_copy = LocalCopy::new(Box::new(move |changed| {
            let mut log = log.lock();
            log.push(changed);
            log.len() as u64
        }));
        (RedisCacheState { local_copy: Arc::new(local_copy), ..state }, recorded)
    }

    #[tokio::test]
    async fn revalidations_elsewhere_reach_the_in_process_record_once() {
        let record = unique("record");
        let (Some(state), Some(other)) = (instance(&record), instance(&record)) else { return };
        let (state, recorded) = recording(state);
        state.version().await.expect("first sync");
        assert_eq!(*recorded.lock(), [None], "earlier revalidations are unknown");

        for tag in ["a", "b"] {
            other.revalidate_tag(tag.to_string()).await.expect("revalidate");
        }
        state.read("any key").await.expect("sync");
        state.revalidate_tag("own".to_string()).await.expect("revalidate");
        state.version().await.expect("nothing new");

        let changed = |tags: &[&str]| Some(tags.iter().map(ToString::to_string).collect());
        assert_eq!(*recorded.lock(), [None, changed(&["a", "b"]), changed(&["own"])]);
    }

    #[tokio::test]
    async fn losing_the_record_rejects_older_entries_everywhere() {
        let Some(state) = instance(&unique("record")) else { return };
        let (state, recorded) = recording(state);
        let (key, tag) = (unique("key"), unique("tag"));
        let since = state.version().await.expect("version");
        write(&state, &key, &tag, &since).await;

        state.delete(&state.record_key).await.expect("evict the record");

        assert_eq!(stored(&state, &key).await, None);
        assert_eq!(*recorded.lock(), [None, None], "in-process caches start over too");
        write(&state, &key, &tag, &since).await;
        assert_eq!(stored(&state, &key).await, None);
    }

    #[tokio::test]
    async fn a_full_record_rejects_entries_older_than_what_it_forgot() {
        let Some(state) = instance(&unique("record")) else { return };
        let (older, newer, tag) = (unique("older"), unique("newer"), unique("tag"));
        let since = state.version().await.expect("version");
        write(&state, &older, &tag, &since).await;
        state.revalidate_tag(unique("forgotten")).await.expect("revalidate");
        let since = state.version().await.expect("version");
        write(&state, &newer, &tag, &since).await;
        assert!(stored(&state, &older).await.is_some());

        let mut cmd = state.script(REVALIDATE_SCRIPT, &[]);
        cmd.arg(serde_json::to_string(&[unique("overflow")]).expect("tags")).arg(0);
        let _: (String, u64) = state.query(&cmd).await.expect("overflow");

        assert_eq!(stored(&state, &older).await, None);
        assert!(stored(&state, &newer).await.is_some());
    }

    #[tokio::test]
    async fn a_dropped_connection_is_replaced() {
        let record = unique("record");
        let (Some(state), Some(admin)) = (instance(&record), instance(&record)) else { return };
        state.version().await.expect("connect");
        let client: u64 = state.query(redis::cmd("CLIENT").arg("ID")).await.expect("connection id");
        let killed: u64 = admin
            .query(redis::cmd("CLIENT").arg("KILL").arg("ID").arg(client))
            .await
            .expect("kill the connection");
        assert_eq!(killed, 1);
        state.version().await.expect("reconnect");
    }

    #[tokio::test]
    async fn an_unreachable_server_is_an_error_and_is_not_retried_at_once() {
        let state = RedisCacheState::new(Some(UNREACHABLE_URL.to_string()), 60);
        assert!(state.read("key").await.is_err());
        assert!(matches!(state.read("key").await, Err(RedisCacheError::Unreachable)));
    }

    #[tokio::test]
    async fn a_revalidation_redis_did_not_get_is_delivered_before_anything_is_read() {
        let record = unique("record");
        let (Some(a), Some(b)) = (instance(&record), instance(&record)) else { return };
        let (key, tag) = (unique("key"), unique("tag"));
        let since = a.version().await.expect("version");
        write(&a, &key, &tag, &since).await;

        let a = unreachable(a);
        a.revalidate_tag(tag.clone()).await.expect("queued");
        assert!(a.read(&key).await.is_err(), "the entry may be stale");
        assert!(stored(&b, &key).await.is_some(), "no other process can know yet");

        let a = reachable(a);
        assert_eq!(stored(&a, &key).await, None);
        assert_eq!(stored(&b, &key).await, None);
    }
    #[tokio::test]
    async fn an_outbox_that_overflowed_revalidates_every_tag() {
        let Some(state) = instance(&unique("record")) else { return };
        let (key, tag) = (unique("key"), unique("tag"));
        let since = state.version().await.expect("version");
        write(&state, &key, &tag, &since).await;

        state.outbox.queue(tag, 0);

        assert_eq!(stored(&state, &key).await, None);
        assert!(state.outbox.next_delivery().is_none());
    }

    #[tokio::test]
    async fn a_batch_that_overflows_the_record_still_rejects_each_of_its_tags() {
        let Some(state) = instance(&unique("record")) else { return };
        let (key, tag) = (unique("key"), unique("tag"));
        let since = state.version().await.expect("version");
        write(&state, &key, &tag, &since).await;

        let mut cmd = state.script(REVALIDATE_SCRIPT, &[]);
        cmd.arg(serde_json::to_string(&[tag, unique("overflow")]).expect("tags")).arg(1);
        let _: (String, u64) = state.query(&cmd).await.expect("overflow");

        assert_eq!(stored(&state, &key).await, None);
    }

    async fn computed(state: &RedisCacheState, key: &str, tag: &str, revalidations: u64) -> bool {
        let tags = [tag.to_string()];
        state.write_computed(key, b"\xff", 60, &tags, revalidations).await.expect("write")
    }

    #[tokio::test]
    async fn a_value_computed_before_a_revalidation_applied_here_is_not_stored() {
        let record = unique("record");
        let (Some(state), Some(other)) = (instance(&record), instance(&record)) else { return };
        let (state, recorded) = recording(state);
        let (key, tag) = (unique("key"), unique("tag"));
        assert!(!computed(&state, &key, &tag, 0).await, "no version is known yet");
        state.version().await.expect("first sync");
        let before = recorded.lock().len() as u64;
        assert!(computed(&state, &key, &tag, before).await);
        assert_eq!(other.read_bytes(&key).await.expect("read"), Some(b"\xff".to_vec()));

        other.revalidate_tag(tag.clone()).await.expect("revalidate");
        state.version().await.expect("sync");
        let after = recorded.lock().len() as u64;

        assert!(!computed(&state, &key, &tag, before).await);
        assert_eq!(other.read_bytes(&key).await.expect("read"), None);
        assert!(computed(&state, &key, &tag, after).await);
    }

    #[test]
    fn a_local_count_maps_to_the_newest_version_applied_by_then() {
        let version = |revalidations| Version { epoch: "1".to_string(), revalidations };
        let mut applied = AppliedVersions::default();
        assert_eq!(applied.at(5), None);
        applied.push(2, version(10));
        applied.push(4, version(11));

        assert_eq!(applied.at(1), None);
        assert_eq!(applied.at(3), Some(&version(10)));
        assert_eq!(applied.at(4), Some(&version(11)));
        assert_eq!(applied.at(9), Some(&version(11)));

        for count in 5..5 + MAX_APPLIED_VERSIONS as u64 {
            applied.push(count, version(count));
        }
        assert_eq!(applied.at(4), None, "forgotten, so nothing that old can be stored");
    }

    #[test]
    fn a_tag_queued_during_a_delivery_stays_queued() {
        for max_tags in [0, 10] {
            let outbox = Outbox::default();
            outbox.queue("tag".to_string(), max_tags);
            let delivery = outbox.next_delivery().expect("queued");
            outbox.queue("tag".to_string(), max_tags);

            outbox.confirm(delivery.up_to);
            let delivery = outbox.next_delivery().expect("queued again");
            outbox.confirm(delivery.up_to);
            assert!(outbox.next_delivery().is_none());
        }
    }
}
