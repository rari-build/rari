use std::{
    num::NonZeroUsize,
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use deno_core::op2;
use lru::LruCache;
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};

use super::{
    ext::{custom_cache, redis_cache},
    freshness_policy::is_tag_unchanged,
};

const MAX_ENTRIES: usize = 1000;
const MAX_TRACKED_GENERATIONS: usize = 50_000;
const MAX_REVALIDATED_TAGS: usize = 50_000;

struct Entry {
    json: String,
    expires_at: Option<Instant>,
}

struct SharedUseCache {
    entries: LruCache<String, Entry>,
    tag_keys: FxHashMap<String, FxHashSet<String>>,
    key_tags: FxHashMap<String, FxHashSet<String>>,
    generations: FxHashMap<String, u64>,
    epoch: u64,
    revalidations: u64,
    tag_revalidated_at: FxHashMap<String, u64>,
    forgotten_tags_revalidated_at: u64,
}

impl SharedUseCache {
    fn new() -> Self {
        Self {
            entries: LruCache::new(NonZeroUsize::new(MAX_ENTRIES).unwrap_or(NonZeroUsize::MIN)),
            tag_keys: FxHashMap::default(),
            key_tags: FxHashMap::default(),
            generations: FxHashMap::default(),
            epoch: 0,
            revalidations: 0,
            tag_revalidated_at: FxHashMap::default(),
            forgotten_tags_revalidated_at: 0,
        }
    }

    fn get(&mut self, key: &str) -> Option<String> {
        let expired = self
            .entries
            .peek(key)
            .is_some_and(|entry| entry.expires_at.is_some_and(|at| Instant::now() >= at));
        if expired {
            self.entries.pop(key);
            return None;
        }
        self.entries.get(key).map(|entry| entry.json.clone())
    }

    fn set(&mut self, key: String, json: String, ttl_ms: f64) {
        if ttl_ms.is_finite() && ttl_ms <= 0.0 {
            self.entries.pop(&key);
            return;
        }
        let expires_at =
            ttl_ms.is_finite().then(|| Instant::now() + Duration::from_secs_f64(ttl_ms / 1000.0));
        self.entries.put(key, Entry { json, expires_at });
    }

    fn delete(&mut self, key: &str) {
        self.entries.pop(key);
        self.forget_tags(key);
        if self.generations.len() >= MAX_TRACKED_GENERATIONS {
            self.generations.clear();
            self.epoch += 1;
        }
        *self.generations.entry(key.to_string()).or_insert(0) += 1;
    }

    fn generation(&self, key: &str) -> String {
        format!("{}:{}", self.epoch, self.generations.get(key).copied().unwrap_or(0))
    }

    fn revalidate_tag(&mut self, tag: String) {
        if self.tag_revalidated_at.len() >= MAX_REVALIDATED_TAGS {
            self.tag_revalidated_at.clear();
            self.forgotten_tags_revalidated_at = self.revalidations;
        }
        self.revalidations += 1;
        self.tag_revalidated_at.insert(tag, self.revalidations);
    }

    fn revalidate_every_tag(&mut self) {
        self.revalidations += 1;
        self.tag_revalidated_at.clear();
        self.forgotten_tags_revalidated_at = self.revalidations;
    }

    fn is_tag_unchanged_since(&self, tag: &str, revalidations: u64) -> bool {
        let listed_at = self.tag_revalidated_at.get(tag).copied();
        is_tag_unchanged(
            listed_at.is_some(),
            listed_at.unwrap_or_default(),
            self.forgotten_tags_revalidated_at,
            revalidations,
        )
    }

    fn tags_unchanged_since<T: AsRef<str>>(
        &self,
        tags: impl IntoIterator<Item = T>,
        revalidations: u64,
    ) -> bool {
        tags.into_iter().all(|tag| self.is_tag_unchanged_since(tag.as_ref(), revalidations))
    }

    fn register_tags(&mut self, key: &str, tags: Vec<String>) {
        self.forget_tags(key);
        if tags.is_empty() {
            return;
        }
        let tags: FxHashSet<String> = tags.into_iter().collect();
        for tag in &tags {
            self.tag_keys.entry(tag.clone()).or_default().insert(key.to_string());
        }
        self.key_tags.insert(key.to_string(), tags);
    }

    fn forget_tags(&mut self, key: &str) {
        let Some(tags) = self.key_tags.remove(key) else {
            return;
        };
        for tag in tags {
            if let Some(keys) = self.tag_keys.get_mut(&tag) {
                keys.remove(key);
                if keys.is_empty() {
                    self.tag_keys.remove(&tag);
                }
            }
        }
    }

    fn keys_for_tag(&self, tag: &str) -> Vec<String> {
        self.tag_keys.get(tag).map(|keys| keys.iter().cloned().collect()).unwrap_or_default()
    }

    fn active_tags(&self) -> Vec<String> {
        self.tag_keys.keys().cloned().collect()
    }
}

static STORE: LazyLock<Mutex<SharedUseCache>> = LazyLock::new(|| Mutex::new(SharedUseCache::new()));
static REVALIDATIONS: AtomicU64 = AtomicU64::new(0);

fn record_revalidations(record: impl FnOnce(&mut SharedUseCache)) {
    let mut store = STORE.lock();
    record(&mut store);
    REVALIDATIONS.store(store.revalidations, Ordering::SeqCst);
}

pub(crate) fn revalidations() -> u64 {
    REVALIDATIONS.load(Ordering::SeqCst)
}

pub(crate) fn unix_millis() -> u64 {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
}

/// When a cached value started being computed, as this process's revalidation count
/// and as a time that other processes understand.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct ComputedSince {
    pub revalidations: u64,
    pub at_ms: u64,
}

impl ComputedSince {
    pub fn now() -> Self {
        Self { revalidations: revalidations(), at_ms: unix_millis() }
    }
}

pub(crate) fn revalidate_tags(tags: impl IntoIterator<Item = String>) {
    record_revalidations(|store| tags.into_iter().for_each(|tag| store.revalidate_tag(tag)));
}

pub(crate) fn revalidate_every_tag() {
    record_revalidations(SharedUseCache::revalidate_every_tag);
}

pub(crate) fn tags_unchanged_since(tags: &[String], since: u64) -> bool {
    revalidations() == since || STORE.lock().tags_unchanged_since(tags, since)
}

#[op2]
#[string]
pub fn op_use_cache_shared_get(#[string] key: &str) -> Option<String> {
    STORE.lock().get(key)
}

#[op2(fast)]
pub fn op_use_cache_shared_set(#[string] key: String, #[string] json: String, ttl_ms: f64) {
    STORE.lock().set(key, json, ttl_ms);
}

#[op2(fast)]
pub fn op_use_cache_shared_delete(#[string] key: &str) {
    STORE.lock().delete(key);
}

#[op2]
#[string]
pub fn op_use_cache_generation(#[string] key: &str) -> String {
    STORE.lock().generation(key)
}

#[op2(fast)]
#[number]
pub fn op_use_cache_revalidations() -> u64 {
    revalidations()
}

#[op2(fast)]
pub fn op_use_cache_tag_revalidate(#[string] tag: String) {
    redis_cache::queue_for_layers(&tag);
    revalidate_tags([tag]);
}

#[op2]
pub fn op_use_cache_tags_unchanged(
    #[serde] tags: Vec<String>,
    #[number] revalidations: u64,
) -> bool {
    STORE.lock().tags_unchanged_since(tags, revalidations)
}

#[op2]
pub fn op_use_cache_tags_register(
    #[string] key: &str,
    #[serde] tags: Vec<String>,
    #[number] computed_since_ms: u64,
) {
    custom_cache::watch_tags(&tags, computed_since_ms);
    STORE.lock().register_tags(key, tags);
}

#[op2]
#[serde]
pub fn op_use_cache_tag_keys(#[string] tag: &str) -> Vec<String> {
    STORE.lock().keys_for_tag(tag)
}

#[op2]
#[serde]
pub fn op_use_cache_active_tags() -> Vec<String> {
    STORE.lock().active_tags()
}

pub fn ops() -> Vec<deno_core::OpDecl> {
    vec![
        op_use_cache_shared_get(),
        op_use_cache_shared_set(),
        op_use_cache_shared_delete(),
        op_use_cache_generation(),
        op_use_cache_revalidations(),
        op_use_cache_tag_revalidate(),
        redis_cache::op_use_cache_deliver_revalidations(),
        op_use_cache_tags_unchanged(),
        op_use_cache_tags_register(),
        op_use_cache_tag_keys(),
        op_use_cache_active_tags(),
    ]
}

#[cfg(test)]
mod tests {
    use std::thread;

    use super::*;

    #[test]
    fn values_round_trip_and_expire() {
        let mut store = SharedUseCache::new();
        store.set("a".to_string(), "\"x\"".to_string(), f64::INFINITY);
        assert_eq!(store.get("a").as_deref(), Some("\"x\""));

        store.set("a".to_string(), "\"y\"".to_string(), 0.0);
        assert_eq!(store.get("a"), None, "a zero ttl expires at once and drops the old value");

        store.set("b".to_string(), "1".to_string(), 1.0);
        thread::sleep(Duration::from_millis(5));
        assert_eq!(store.get("b"), None);
    }

    #[test]
    fn deleting_bumps_the_generation_and_drops_tags() {
        let mut store = SharedUseCache::new();
        assert_eq!(store.generation("k"), "0:0");
        store.set("k".to_string(), "1".to_string(), f64::INFINITY);
        store.register_tags("k", vec!["posts".to_string(), "posts".to_string()]);
        assert_eq!(store.keys_for_tag("posts"), vec!["k".to_string()]);

        store.delete("k");
        assert_eq!(store.get("k"), None);
        assert_eq!(store.generation("k"), "0:1");
        assert_eq!(store.keys_for_tag("posts"), Vec::<String>::new());
        assert_eq!(store.active_tags(), Vec::<String>::new());
    }

    #[test]
    fn re_registering_replaces_a_keys_tags() {
        let mut store = SharedUseCache::new();
        store.register_tags("k", vec!["a".to_string()]);
        store.register_tags("k", vec!["b".to_string()]);
        assert_eq!(store.keys_for_tag("a"), Vec::<String>::new());
        assert_eq!(store.keys_for_tag("b"), vec!["k".to_string()]);
    }

    #[test]
    fn too_many_generations_start_a_new_epoch() {
        let mut store = SharedUseCache::new();
        for i in 0..MAX_TRACKED_GENERATIONS {
            store.delete(&format!("k{i}"));
        }
        assert_eq!(store.generation("k0"), "0:1");
        store.delete("overflow");
        assert_eq!(store.generation("k0"), "1:0");
        assert_eq!(store.generation("overflow"), "1:1");
    }

    #[test]
    fn a_revalidated_tag_rejects_only_values_that_started_before_it() {
        let mut store = SharedUseCache::new();
        let posts = ["posts"];
        let users = ["users"];
        let both = ["users", "posts"];

        let before = store.revalidations;
        store.revalidate_tag("posts".to_string());
        let after = store.revalidations;

        assert!(!store.tags_unchanged_since(posts, before));
        assert!(!store.tags_unchanged_since(both, before));
        assert!(store.tags_unchanged_since(users, before));
        assert!(store.tags_unchanged_since([] as [&str; 0], before));
        assert!(store.tags_unchanged_since(posts, after));

        store.revalidate_tag("posts".to_string());
        assert!(!store.tags_unchanged_since(posts, after));
    }

    #[test]
    fn revalidating_every_tag_rejects_all_older_tagged_values() {
        let mut store = SharedUseCache::new();
        store.revalidate_tag("posts".to_string());
        let before = store.revalidations;
        store.revalidate_every_tag();
        let after = store.revalidations;

        for tag in ["posts", "never revalidated"] {
            assert!(!store.tags_unchanged_since([tag], before));
            assert!(store.tags_unchanged_since([tag], after));
        }
        assert!(store.tags_unchanged_since([] as [&str; 0], before));
    }

    #[test]
    fn forgetting_revalidated_tags_never_makes_an_older_value_valid() {
        let mut store = SharedUseCache::new();
        let posts = ["posts"];
        let never_revalidated = ["users"];

        let before = store.revalidations;
        store.revalidate_tag("posts".to_string());
        for i in 1..MAX_REVALIDATED_TAGS {
            store.revalidate_tag(format!("tag{i}"));
        }
        assert!(store.tags_unchanged_since(never_revalidated, before));
        let full = store.revalidations;

        store.revalidate_tag("overflow".to_string());
        assert_eq!(store.tag_revalidated_at.len(), 1);
        assert!(!store.tags_unchanged_since(posts, before));
        assert!(!store.tags_unchanged_since(never_revalidated, before));
        assert!(store.tags_unchanged_since(posts, full));
        assert!(!store.tags_unchanged_since(["overflow"], full));
    }
}
