use std::{
    cell::RefCell,
    env,
    fmt::Display,
    fs::create_dir_all,
    io::Error,
    path::{Path, PathBuf},
    process,
    rc::Rc,
    sync::{Arc, LazyLock, Weak},
    time::{SystemTime, UNIX_EPOCH},
};

use deno_core::{Extension, OpState, extension, op2};
use deno_error::JsErrorBox;
use redb::{ReadableDatabase, ReadableTable, ReadableTableMetadata};
use rustc_hash::FxHashMap;
use tokio::task::{JoinError, spawn_blocking};

use super::{MAX_REVALIDATED_TAGS, RemoteHit, RemoteRead};
use crate::{
    runtime::{ext::ExtensionTrait, freshness_policy::is_tag_unchanged},
    server::config::Config,
};

const DEFAULT_TTL_SECS: u64 = 60;
const EXPIRY_NEVER: u64 = 0;
const ENTRIES_TABLE: &str = "use_cache_remote_entries_v2";
const UNSTAMPED_ENTRIES_TABLE: &str = "use_cache_remote_entries";
const TAGS_TABLE: &str = "use_cache_revalidated_tags";
const COUNTERS_TABLE: &str = "use_cache_revalidation_counters";
const REVALIDATIONS: &str = "revalidations";
const FORGOTTEN_TAGS_REVALIDATED_AT: &str = "forgotten_tags_revalidated_at";

fn test_redb_path() -> PathBuf {
    env::temp_dir().join(format!("rari-use-cache-redb-test-{}.redb", process::id()))
}

const TABLE_DEFINITION: redb::TableDefinition<&str, &[u8]> =
    redb::TableDefinition::new(ENTRIES_TABLE);
const UNSTAMPED_ENTRIES: redb::TableDefinition<&str, &[u8]> =
    redb::TableDefinition::new(UNSTAMPED_ENTRIES_TABLE);
const TAGS: redb::TableDefinition<&str, u64> = redb::TableDefinition::new(TAGS_TABLE);
const COUNTERS: redb::TableDefinition<&str, u64> = redb::TableDefinition::new(COUNTERS_TABLE);

/// redb lets a process open a file once, so its isolates share the handle.
static OPEN_DATABASES: LazyLock<parking_lot::Mutex<FxHashMap<PathBuf, Weak<redb::Database>>>> =
    LazyLock::new(parking_lot::Mutex::default);

extension!(
    rari_redb_cache,
    ops = [
        op_redb_cache_read,
        op_redb_cache_write,
        op_redb_cache_delete,
        op_redb_cache_version,
        op_redb_cache_revalidate_tag
    ],
    options = {},
    state = |state, _options| {
        state.put(Arc::new(RedbCacheState::from_config()));
    },
);

impl ExtensionTrait<()> for rari_redb_cache {
    fn init((): ()) -> Extension {
        Self::init()
    }
}

pub fn extensions(_options: Option<()>, is_snapshot: bool) -> Vec<Extension> {
    vec![rari_redb_cache::build((), is_snapshot)]
}

pub struct RedbCacheState {
    path: Option<PathBuf>,
    default_ttl_secs: u64,
    database: parking_lot::Mutex<Option<Arc<redb::Database>>>,
}

impl RedbCacheState {
    pub fn from_config() -> Self {
        let remote = Config::get().and_then(|config| config.use_cache.remote.as_ref());

        let path = remote.and_then(|remote| match remote.handler.as_str() {
            "test" => Some(test_redb_path()),
            _ => remote.url.as_ref().map(PathBuf::from),
        });
        let default_ttl_secs =
            remote.map(|remote| remote.default_ttl_secs).unwrap_or(DEFAULT_TTL_SECS);

        Self { path, default_ttl_secs, database: parking_lot::Mutex::new(None) }
    }

    fn database(&self) -> Result<Arc<redb::Database>, RedbCacheError> {
        let Some(path) = self.path.as_ref() else {
            return Err(RedbCacheError::NotConfigured);
        };

        let mut guard = self.database.lock();
        if let Some(db) = guard.as_ref() {
            return Ok(Arc::clone(db));
        }

        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            create_dir_all(parent)?;
        }

        let db = shared_database(path)?;
        *guard = Some(Arc::clone(&db));
        Ok(db)
    }
}

fn shared_database(path: &Path) -> Result<Arc<redb::Database>, RedbCacheError> {
    let mut databases = OPEN_DATABASES.lock();
    if let Some(db) = databases.get(path).and_then(Weak::upgrade) {
        return Ok(db);
    }
    let db = open_database(path)?;
    databases.insert(path.to_path_buf(), Arc::downgrade(&db));
    Ok(db)
}

fn open_database(path: &Path) -> Result<Arc<redb::Database>, RedbCacheError> {
    let db = redb::Database::create(path)?;
    let tx = db.begin_write()?;
    tx.delete_table(UNSTAMPED_ENTRIES)?;
    tx.open_table(TABLE_DEFINITION)?;
    tx.open_table(TAGS)?;
    tx.open_table(COUNTERS)?;
    tx.commit()?;
    Ok(Arc::new(db))
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum RedbCacheError {
    #[error("redb cache state is not initialized")]
    StateMissing,
    #[error("redb cache is not configured")]
    NotConfigured,
    #[error("redb: {0}")]
    Op(#[from] redb::Error),
    #[error("redb: {0}")]
    Table(#[from] redb::TableError),
    #[error("redb: {0}")]
    Transaction(#[from] redb::TransactionError),
    #[error("redb: {0}")]
    Commit(#[from] redb::CommitError),
    #[error("redb: {0}")]
    Storage(#[from] redb::StorageError),
    #[error("redb: {0}")]
    Database(#[from] redb::DatabaseError),
    #[error("redb io: {0}")]
    Io(#[from] Error),
    #[error("redb cache entry tags: {0}")]
    Tags(#[from] serde_json::Error),
    #[error("invalid redb cache version")]
    InvalidVersion,
    #[error("redb join: {0}")]
    Join(#[from] JoinError),
}

fn expires_at_ms_from_ttl(ttl_ms: u32, default_ttl_secs: u64) -> Result<u64, RedbCacheError> {
    let ttl_duration_ms =
        if ttl_ms == 0 { default_ttl_secs.saturating_mul(1_000) } else { u64::from(ttl_ms) };

    if ttl_duration_ms == 0 {
        return Ok(EXPIRY_NEVER);
    }

    Ok(now_ms()?.saturating_add(ttl_duration_ms))
}

fn now_ms() -> Result<u64, RedbCacheError> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| RedbCacheError::Io(Error::other(e.to_string())))?
        .as_millis();
    u64::try_from(millis)
        .map_err(|_| RedbCacheError::Io(Error::other("system time millis exceeded u64")))
}

fn encode_entry(expires_at_ms: u64, payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(8 + payload.len());
    buf.extend_from_slice(&expires_at_ms.to_be_bytes());
    buf.extend_from_slice(payload);
    buf
}

fn decode_entry(bytes: &[u8]) -> Option<(u64, &[u8])> {
    if bytes.len() < 8 {
        return None;
    }
    let mut arr = [0u8; 8];
    arr.copy_from_slice(&bytes[..8]);
    Some((u64::from_be_bytes(arr), &bytes[8..]))
}

fn js_error(error: &impl Display) -> JsErrorBox {
    JsErrorBox::generic(error.to_string())
}

fn read_from_database(
    database: &Arc<redb::Database>,
    key: &str,
) -> Result<Option<String>, RedbCacheError> {
    let (expires_at_ms, payload) = {
        let tx = database.begin_read()?;
        let table = match tx.open_table(TABLE_DEFINITION) {
            Ok(table) => table,
            Err(redb::TableError::TableDoesNotExist(_)) => return Ok(None),
            Err(err) => return Err(redb::Error::from(err).into()),
        };

        let Some(raw) = table.get(key)? else {
            return Ok(None);
        };

        let Some((expires_at_ms, payload)) = decode_entry(raw.value()) else {
            return Ok(None);
        };
        (expires_at_ms, payload.to_vec())
    };

    if expires_at_ms != EXPIRY_NEVER && now_ms()? >= expires_at_ms {
        let _ = remove_expired_if_matches(database, key, expires_at_ms, &payload);
        return Ok(None);
    }

    Ok(String::from_utf8(payload).ok())
}

fn delete_key(database: &Arc<redb::Database>, key: &str) -> Result<(), RedbCacheError> {
    let tx = database.begin_write()?;
    {
        let mut table = tx.open_table(TABLE_DEFINITION)?;
        let _ = table.remove(key)?;
    }
    tx.commit()?;
    Ok(())
}

fn remove_expired_if_matches(
    database: &Arc<redb::Database>,
    key: &str,
    expected_expires_at_ms: u64,
    expected_payload: &[u8],
) -> Result<(), RedbCacheError> {
    let tx = database.begin_write()?;
    {
        let mut table = tx.open_table(TABLE_DEFINITION)?;
        let matches = match table.get(key)? {
            Some(raw) => match decode_entry(raw.value()) {
                Some((expires_at_ms, payload)) => {
                    expires_at_ms == expected_expires_at_ms && payload == expected_payload
                }
                None => false,
            },
            None => false,
        };
        if matches {
            let _ = table.remove(key)?;
        }
    }
    tx.commit()?;
    Ok(())
}

fn encode_stamped(value: &str, tags: &[String], since: u64) -> Result<Vec<u8>, RedbCacheError> {
    let tags = serde_json::to_string(tags)?;
    Ok(format!("{since}\n{tags}\n{value}").into_bytes())
}

fn decode_stamped(stamped: &str) -> Option<(u64, RemoteHit)> {
    let mut parts = stamped.splitn(3, '\n');
    let since = parts.next()?.parse().ok()?;
    let tags = serde_json::from_str(parts.next()?).ok()?;
    Some((since, RemoteHit { value: parts.next()?.to_string(), tags }))
}

fn counter(
    counters: &impl ReadableTable<&'static str, u64>,
    name: &'static str,
) -> Result<u64, RedbCacheError> {
    Ok(counters.get(name)?.map_or(0, |count| count.value()))
}

fn revalidations(database: &redb::Database) -> Result<u64, RedbCacheError> {
    let tx = database.begin_read()?;
    counter(&tx.open_table(COUNTERS)?, REVALIDATIONS)
}

fn tags_unchanged_since(
    database: &redb::Database,
    tags: &[String],
    since: u64,
) -> Result<bool, RedbCacheError> {
    let tx = database.begin_read()?;
    tags_unchanged_in(&tx.open_table(TAGS)?, &tx.open_table(COUNTERS)?, tags, since)
}

fn tags_unchanged_in(
    revalidated_tags: &impl ReadableTable<&'static str, u64>,
    counters: &impl ReadableTable<&'static str, u64>,
    tags: &[String],
    since: u64,
) -> Result<bool, RedbCacheError> {
    let forgotten = counter(counters, FORGOTTEN_TAGS_REVALIDATED_AT)?;
    for tag in tags {
        let listed_at = revalidated_tags.get(tag.as_str())?.map(|at| at.value());
        if !is_tag_unchanged(listed_at.is_some(), listed_at.unwrap_or_default(), forgotten, since) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn revalidate_tag(
    database: &redb::Database,
    tag: &str,
    max_tags: usize,
) -> Result<(), RedbCacheError> {
    let tx = database.begin_write()?;
    {
        let mut counters = tx.open_table(COUNTERS)?;
        let mut tags = tx.open_table(TAGS)?;
        let revalidations = counter(&counters, REVALIDATIONS)?;
        if tags.get(tag)?.is_none() && tags.len()? >= u64::try_from(max_tags).unwrap_or(u64::MAX) {
            tags.retain(|_, _| false)?;
            counters.insert(FORGOTTEN_TAGS_REVALIDATED_AT, revalidations)?;
        }
        counters.insert(REVALIDATIONS, revalidations + 1)?;
        tags.insert(tag, revalidations + 1)?;
    }
    tx.commit()?;
    Ok(())
}

/// The version is read before the entry and the tags after it, so a revalidation
/// that finished before this call always rejects the entries it covers.
fn read_stamped(
    database: &Arc<redb::Database>,
    key: &str,
) -> Result<(u64, Option<RemoteHit>), RedbCacheError> {
    let version = revalidations(database)?;
    let stored = read_from_database(database, key)?;
    let Some((since, hit)) = stored.as_deref().and_then(decode_stamped) else {
        return Ok((version, None));
    };
    let is_current = tags_unchanged_since(database, &hit.tags, since)?;
    Ok((version, is_current.then_some(hit)))
}

fn write_stamped(
    database: &Arc<redb::Database>,
    key: &str,
    value: &str,
    tags: &[String],
    since: u64,
    expires_at_ms: u64,
) -> Result<(), RedbCacheError> {
    let encoded = encode_entry(expires_at_ms, &encode_stamped(value, tags, since)?);
    let tx = database.begin_write()?;
    if !tags_unchanged_in(&tx.open_table(TAGS)?, &tx.open_table(COUNTERS)?, tags, since)? {
        return Ok(());
    }
    tx.open_table(TABLE_DEFINITION)?.insert(key, encoded.as_slice())?;
    tx.commit()?;
    Ok(())
}

fn get_redb_state(state: &Rc<RefCell<OpState>>) -> Result<Arc<RedbCacheState>, RedbCacheError> {
    state.borrow().try_borrow::<Arc<RedbCacheState>>().cloned().ok_or(RedbCacheError::StateMissing)
}

async fn run_redb<T, F>(f: F) -> Result<T, JsErrorBox>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, RedbCacheError> + Send + 'static,
{
    spawn_blocking(f).await.map_err(|e| js_error(&e))?.map_err(|e| js_error(&e))
}

#[op2]
#[serde]
pub async fn op_redb_cache_read(
    state: Rc<RefCell<OpState>>,
    #[string] key: String,
) -> Result<RemoteRead, JsErrorBox> {
    let redb_state = get_redb_state(&state).map_err(|e| js_error(&e))?;

    run_redb(move || {
        let (version, hit) = read_stamped(&redb_state.database()?, &key)?;
        Ok(RemoteRead { version: version.to_string(), since: None, hit })
    })
    .await
}

#[op2]
pub async fn op_redb_cache_write(
    state: Rc<RefCell<OpState>>,
    #[string] key: String,
    #[string] value: String,
    #[smi] ttl_ms: u32,
    #[serde] tags: Vec<String>,
    #[string] since: String,
) -> Result<(), JsErrorBox> {
    let redb_state = get_redb_state(&state).map_err(|e| js_error(&e))?;
    let since: u64 = since.parse().map_err(|_| js_error(&RedbCacheError::InvalidVersion))?;
    let expires_at_ms =
        expires_at_ms_from_ttl(ttl_ms, redb_state.default_ttl_secs).map_err(|e| js_error(&e))?;

    run_redb(move || {
        write_stamped(&redb_state.database()?, &key, &value, &tags, since, expires_at_ms)
    })
    .await
}

#[op2]
#[string]
pub async fn op_redb_cache_version(state: Rc<RefCell<OpState>>) -> Result<String, JsErrorBox> {
    let redb_state = get_redb_state(&state).map_err(|e| js_error(&e))?;
    run_redb(move || Ok(revalidations(&*redb_state.database()?)?.to_string())).await
}

#[op2]
pub async fn op_redb_cache_revalidate_tag(
    state: Rc<RefCell<OpState>>,
    #[string] tag: String,
) -> Result<(), JsErrorBox> {
    let redb_state = get_redb_state(&state).map_err(|e| js_error(&e))?;
    run_redb(move || revalidate_tag(&*redb_state.database()?, &tag, MAX_REVALIDATED_TAGS)).await
}

#[op2]
pub async fn op_redb_cache_delete(
    state: Rc<RefCell<OpState>>,
    #[string] key: String,
) -> Result<(), JsErrorBox> {
    let redb_state = get_redb_state(&state).map_err(|e| js_error(&e))?;

    run_redb(move || {
        let database = redb_state.database()?;
        delete_key(&database, &key)
    })
    .await
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{
        fs,
        sync::Barrier,
        thread::{self, sleep},
        time::Duration,
    };

    use redb::ReadableTable;

    use super::*;

    fn test_db_path(test_name: &str) -> PathBuf {
        env::temp_dir().join(format!("rari-test-redb-cache-{test_name}.redb"))
    }

    fn open_temp_db(test_name: &str) -> Arc<redb::Database> {
        let path = test_db_path(test_name);
        if path.exists() {
            let _ = fs::remove_file(&path);
        }
        open_database(&path).expect("create db")
    }

    fn write_to_database(
        database: &Arc<redb::Database>,
        key: &str,
        payload: &[u8],
        expires_at_ms: u64,
    ) -> Result<(), RedbCacheError> {
        let encoded = encode_entry(expires_at_ms, payload);
        let tx = database.begin_write()?;
        {
            let mut table = tx.open_table(TABLE_DEFINITION)?;
            table.insert(key, encoded.as_slice())?;
        }
        tx.commit()?;
        Ok(())
    }

    fn cleanup_expired_all(database: &Arc<redb::Database>) -> Result<usize, RedbCacheError> {
        let now = now_ms()?;
        let mut expired_keys: Vec<String> = Vec::new();
        {
            let tx = database.begin_read()?;
            if let Ok(table) = tx.open_table(TABLE_DEFINITION) {
                for entry in table.iter()? {
                    let (key, value) = entry?;
                    let Some((expires_at_ms, _)) = decode_entry(value.value()) else {
                        continue;
                    };
                    if expires_at_ms != EXPIRY_NEVER && now >= expires_at_ms {
                        expired_keys.push(key.value().to_string());
                    }
                }
            }
        }

        if expired_keys.is_empty() {
            return Ok(0);
        }

        let removed = expired_keys.len();
        let tx = database.begin_write()?;
        {
            let mut table = tx.open_table(TABLE_DEFINITION)?;
            for key in &expired_keys {
                let _ = table.remove(key.as_str())?;
            }
        }
        tx.commit()?;
        Ok(removed)
    }

    #[test]
    fn every_isolate_in_a_process_can_open_the_same_file() {
        let path = test_db_path("two-isolates");
        let _ = fs::remove_file(&path);
        let isolate = || RedbCacheState {
            path: Some(path.clone()),
            default_ttl_secs: 60,
            database: parking_lot::Mutex::new(None),
        };
        let (first, second) = (isolate(), isolate());

        assert!(first.database().is_ok());
        assert!(second.database().is_ok());
    }

    fn stored(db: &Arc<redb::Database>, key: &str) -> Option<String> {
        read_stamped(db, key).expect("read").1.map(|hit| hit.value)
    }

    fn write_tagged(db: &Arc<redb::Database>, key: &str, tag: &str, since: u64) {
        write_stamped(db, key, "\"a\\nb\"", &[tag.to_string()], since, EXPIRY_NEVER)
            .expect("write");
    }

    #[test]
    fn a_revalidated_tag_rejects_entries_computed_before_it() {
        let db = open_temp_db("tag-revalidation");
        let since = revalidations(&db).expect("version");
        write_tagged(&db, "k", "posts", since);
        assert_eq!(stored(&db, "k").as_deref(), Some("\"a\\nb\""));

        revalidate_tag(&db, "posts", MAX_REVALIDATED_TAGS).expect("revalidate");
        assert_eq!(stored(&db, "k"), None);
        write_tagged(&db, "k", "posts", since);
        assert_eq!(stored(&db, "k"), None);

        write_tagged(&db, "k", "posts", revalidations(&db).expect("version"));
        revalidate_tag(&db, "users", MAX_REVALIDATED_TAGS).expect("revalidate");
        assert!(stored(&db, "k").is_some());
    }

    #[test]
    fn a_write_overtaken_by_a_revalidation_keeps_the_newer_entry() {
        let db = open_temp_db("tags-overtaken-write");
        let tags = ["posts".to_string()];
        let tx = db.begin_write().expect("begin");
        let overtaken = {
            let db = Arc::clone(&db);
            thread::spawn(move || write_tagged(&db, "k", "posts", 0))
        };
        sleep(Duration::from_millis(200));

        tx.open_table(COUNTERS).expect("counters").insert(REVALIDATIONS, 1).expect("count");
        tx.open_table(TAGS).expect("tags").insert("posts", 1).expect("tag");
        let newer = encode_entry(EXPIRY_NEVER, &encode_stamped("newer", &tags, 1).expect("encode"));
        tx.open_table(TABLE_DEFINITION)
            .expect("entries")
            .insert("k", newer.as_slice())
            .expect("entry");
        tx.commit().expect("commit");
        overtaken.join().expect("overtaken write");

        assert_eq!(stored(&db, "k").as_deref(), Some("newer"));
    }

    #[test]
    fn opening_an_upgraded_database_drops_the_old_entries_table() {
        let path = test_db_path("old-table");
        let _ = fs::remove_file(&path);
        let db = redb::Database::create(&path).expect("create old db");
        let tx = db.begin_write().expect("begin");
        tx.open_table(UNSTAMPED_ENTRIES)
            .expect("open")
            .insert("k", b"old".as_slice())
            .expect("insert");
        tx.commit().expect("commit");
        drop(db);

        let db = open_database(&path).expect("upgrade");
        let tx = db.begin_read().expect("begin");
        assert!(matches!(
            tx.open_table(UNSTAMPED_ENTRIES),
            Err(redb::TableError::TableDoesNotExist(_))
        ));
    }

    #[test]
    fn revalidated_tags_survive_a_restart() {
        let db = open_temp_db("tags-restart");
        write_tagged(&db, "k", "posts", 0);
        revalidate_tag(&db, "posts", MAX_REVALIDATED_TAGS).expect("revalidate");
        drop(db);

        let db = open_database(&test_db_path("tags-restart")).expect("reopen");
        assert_eq!(revalidations(&db).expect("version"), 1);
        write_tagged(&db, "k", "posts", 0);
        assert_eq!(stored(&db, "k"), None);
    }

    #[test]
    fn a_full_tag_record_rejects_entries_older_than_what_it_forgot() {
        let db = open_temp_db("tags-overflow");
        write_tagged(&db, "older", "posts", 0);
        revalidate_tag(&db, "forgotten", 1).expect("revalidate");
        write_tagged(&db, "newer", "posts", 1);
        assert!(stored(&db, "older").is_some());

        revalidate_tag(&db, "overflow", 1).expect("revalidate");
        assert_eq!(stored(&db, "older"), None);
        assert!(stored(&db, "newer").is_some());
    }

    #[test]
    fn expires_at_ms_from_ttl_default_when_zero() {
        let now = now_ms().expect("system time");
        let expires = expires_at_ms_from_ttl(0, 60).expect("ttl");
        assert!(expires >= now + 59_000);
        assert!(expires <= now + 61_000);
    }

    #[test]
    fn expires_at_ms_from_ttl_never_when_default_zero() {
        let expires = expires_at_ms_from_ttl(0, 0).expect("ttl");
        assert_eq!(expires, EXPIRY_NEVER);
    }

    #[test]
    fn expires_at_ms_from_ttl_explicit_ttl() {
        let now = now_ms().expect("system time");
        let expires = expires_at_ms_from_ttl(5_000, 60).expect("ttl");
        assert!(expires >= now + 4_500);
        assert!(expires <= now + 5_500);
    }

    #[test]
    fn encode_decode_roundtrip() {
        let expires: u64 = 123_456_789;
        let payload = b"hello world";
        let encoded = encode_entry(expires, payload);
        let (got_expires, got_payload) = decode_entry(&encoded).expect("decoded");
        assert_eq!(got_expires, expires);
        assert_eq!(got_payload, payload);
    }

    #[test]
    fn decode_too_short_returns_none() {
        assert!(decode_entry(&[1, 2, 3]).is_none());
        assert!(decode_entry(&[]).is_none());
    }

    #[test]
    fn write_then_read_roundtrip() {
        let db = open_temp_db("write-then-read");
        write_to_database(&db, "k1", b"hello", EXPIRY_NEVER).expect("write");
        let got = read_from_database(&db, "k1").expect("read");
        assert_eq!(got.as_deref(), Some("hello"));
    }

    #[test]
    fn read_missing_key_returns_none() {
        let db = open_temp_db("read-missing");
        let got = read_from_database(&db, "absent").expect("read");
        assert!(got.is_none());
    }

    #[test]
    fn expired_entry_returns_none_and_is_removed() {
        let db = open_temp_db("expired-entry");
        let expires_at = now_ms().expect("now").saturating_add(50);
        write_to_database(&db, "k", b"x", expires_at).expect("write");

        sleep(Duration::from_millis(120));

        let got = read_from_database(&db, "k").expect("read");
        assert!(got.is_none());

        let tx = db.begin_read().expect("tx");
        let table = tx.open_table(TABLE_DEFINITION).expect("table");
        assert!(table.get("k").expect("get").is_none());
    }

    #[test]
    fn refreshed_entry_survives_stale_expiration_cleanup() {
        let db = open_temp_db("stale-expire-vs-refresh");
        let stale_expires = now_ms().expect("now").saturating_sub(10);
        write_to_database(&db, "k", b"stale", stale_expires).expect("write stale");

        let fresh_expires = now_ms().expect("now").saturating_add(60_000);
        write_to_database(&db, "k", b"fresh", fresh_expires).expect("write fresh");

        remove_expired_if_matches(&db, "k", stale_expires, b"stale").expect("stale cleanup");

        let got = read_from_database(&db, "k").expect("read");
        assert_eq!(got.as_deref(), Some("fresh"));
    }

    #[test]
    fn concurrent_set_survives_expiration_cleanup() {
        let db = open_temp_db("concurrent-set-vs-expire");

        for i in 0..40 {
            let key = format!("k{i}");
            let stale_expires = now_ms().expect("now").saturating_sub(1);
            write_to_database(&db, &key, b"stale", stale_expires).expect("write stale");

            let barrier = Arc::new(Barrier::new(2));
            let db_get = Arc::clone(&db);
            let db_set = Arc::clone(&db);
            let barrier_get = Arc::clone(&barrier);
            let barrier_set = Arc::clone(&barrier);
            let key_get = key.clone();
            let key_set = key.clone();

            let getter = thread::spawn(move || {
                barrier_get.wait();
                read_from_database(&db_get, &key_get)
            });
            let setter = thread::spawn(move || {
                barrier_set.wait();
                let fresh_expires = now_ms().expect("now").saturating_add(60_000);
                write_to_database(&db_set, &key_set, b"fresh", fresh_expires)
            });

            getter.join().expect("getter").expect("get");
            setter.join().expect("setter").expect("set");

            let got = read_from_database(&db, &key).expect("final read");
            assert_eq!(got.as_deref(), Some("fresh"), "key {key}");
        }
    }

    #[test]
    fn never_expires_entry_persists_past_ttl_window() {
        let db = open_temp_db("never-expires");
        write_to_database(&db, "k", b"x", EXPIRY_NEVER).expect("write");
        sleep(Duration::from_millis(80));
        let got = read_from_database(&db, "k").expect("read");
        assert_eq!(got.as_deref(), Some("x"));
    }

    #[test]
    fn cleanup_expired_all_removes_only_expired() {
        let db = open_temp_db("cleanup-expired");
        let now = now_ms().expect("now");
        write_to_database(&db, "expired1", b"a", now.saturating_sub(10)).expect("write 1");
        write_to_database(&db, "expired2", b"b", now.saturating_sub(5)).expect("write 2");
        write_to_database(&db, "fresh", b"c", now.saturating_add(60_000)).expect("write 3");
        write_to_database(&db, "forever", b"d", EXPIRY_NEVER).expect("write 4");

        let removed = cleanup_expired_all(&db).expect("cleanup");
        assert_eq!(removed, 2);

        let tx = db.begin_read().expect("tx");
        let table = tx.open_table(TABLE_DEFINITION).expect("table");
        assert!(table.get("expired1").expect("get").is_none());
        assert!(table.get("expired2").expect("get").is_none());
        assert!(table.get("fresh").expect("get").is_some());
        assert!(table.get("forever").expect("get").is_some());
    }
}
