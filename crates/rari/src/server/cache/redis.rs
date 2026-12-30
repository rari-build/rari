use std::{fmt, sync::Arc};

use super::{
    handler::{CacheError, CacheHandler, SetOutcome, async_trait},
    layer_scope,
};
use crate::{
    runtime::{
        ext::{
            hashed_key,
            redis_cache::{RedisCacheError, RedisCacheState, layer_store},
        },
        shared_use_cache::ComputedSince,
    },
    server::config::{CacheLayerConfig, Config},
};

/// Keeps one cache layer in Redis, shared by every server running the same build.
/// Each entry also carries a tag for the whole layer, which is how it is cleared.
pub struct RedisCacheHandler {
    store: Arc<RedisCacheState>,
    scope: String,
}

impl fmt::Debug for RedisCacheHandler {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RedisCacheHandler")
            .field("scope", &self.scope)
            .finish_non_exhaustive()
    }
}

impl From<RedisCacheError> for CacheError {
    fn from(error: RedisCacheError) -> Self {
        Self::Backend(error.to_string())
    }
}

impl RedisCacheHandler {
    pub(crate) fn for_layer(name: &str, layer: &CacheLayerConfig) -> Option<Self> {
        if layer.handler != "redis" {
            return None;
        }
        let Some(url) = layer.url.as_deref().map(str::trim).filter(|url| !url.is_empty()) else {
            tracing::warn!("cache.layers.{name}: handler 'redis' needs a url; using memory");
            return None;
        };
        if !Config::get().is_some_and(Config::is_production) {
            tracing::info!("cache.layers.{name}: Redis is only used in production; using memory");
            return None;
        }
        Some(Self::new(layer_store(url), layer_scope(name)))
    }

    fn new(store: Arc<RedisCacheState>, scope: String) -> Self {
        Self { store, scope }
    }

    fn redis_key(&self, key: &str) -> String {
        hashed_key(&self.scope, key)
    }
}

#[async_trait]
impl CacheHandler for RedisCacheHandler {
    async fn get(&self, key: &str) -> Result<Option<Vec<u8>>, CacheError> {
        Ok(self.store.read_bytes(&self.redis_key(key)).await?)
    }

    async fn set(
        &self,
        key: &str,
        value: Vec<u8>,
        ttl_secs: u64,
    ) -> Result<SetOutcome, CacheError> {
        self.set_with_tags(key, value, ttl_secs, &[]).await
    }

    async fn set_with_tags(
        &self,
        key: &str,
        value: Vec<u8>,
        ttl_secs: u64,
        tags: &[String],
    ) -> Result<SetOutcome, CacheError> {
        self.set_computed(key, value, ttl_secs, tags, ComputedSince::now()).await
    }

    async fn set_computed(
        &self,
        key: &str,
        value: Vec<u8>,
        ttl_secs: u64,
        tags: &[String],
        since: ComputedSince,
    ) -> Result<SetOutcome, CacheError> {
        let key = self.redis_key(key);
        if ttl_secs == 0 {
            let replaced = self.store.delete(&key).await?;
            return Ok(SetOutcome { replaced, ..SetOutcome::default() });
        }
        let mut tags = tags.to_vec();
        tags.push(self.scope.clone());
        let stored =
            self.store.write_computed(&key, &value, ttl_secs, &tags, since.revalidations).await?;
        Ok(SetOutcome { stored, ..SetOutcome::default() })
    }

    fn is_shared(&self) -> bool {
        true
    }

    async fn invalidate(&self, key: &str) -> Result<bool, CacheError> {
        Ok(self.store.delete(&self.redis_key(key)).await?)
    }

    async fn invalidate_by_tag(&self, tag: &str) -> Result<(), CacheError> {
        Ok(self.store.revalidate_tag(tag.to_string()).await?)
    }

    async fn clear(&self) -> Result<(), CacheError> {
        self.invalidate_by_tag(&self.scope).await
    }

    /// Clears the whole layer, because Redis only has hashed keys.
    async fn clear_prefix(&self, _prefix: &str) -> Result<usize, CacheError> {
        self.clear().await?;
        Ok(0)
    }

    /// Not known without scanning the whole Redis server.
    fn get_all_keys(&self) -> Vec<String> {
        Vec::new()
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use uuid::Uuid;

    use super::*;
    use crate::runtime::ext::redis_cache::tests::instance;

    struct Servers {
        record: String,
    }

    impl Servers {
        fn new() -> Self {
            Self { record: format!("record-{}", Uuid::new_v4()) }
        }

        async fn start(&self, layer: &str) -> Option<RedisCacheHandler> {
            let store = Arc::new(instance(&self.record)?);
            store.read_bytes("first sync").await.expect("Redis");
            Some(RedisCacheHandler::new(store, format!("rari:cache:{}:{layer}", self.record)))
        }
    }

    async fn store(handler: &RedisCacheHandler, key: &str, tags: &[&str]) -> SetOutcome {
        let tags: Vec<String> = tags.iter().map(ToString::to_string).collect();
        handler.set_with_tags(key, b"\x00\n\xff".to_vec(), 60, &tags).await.expect("set")
    }

    async fn has(handler: &RedisCacheHandler, key: &str) -> bool {
        let value = handler.get(key).await.expect("get");
        assert!(value.as_deref().is_none_or(|value| value == b"\x00\n\xff"));
        value.is_some()
    }

    #[tokio::test]
    async fn servers_share_entries_and_tag_revalidations() {
        let servers = Servers::new();
        let (Some(a), Some(b)) = (servers.start("page").await, servers.start("page").await) else {
            return;
        };
        assert!(store(&a, "tagged", &["posts"]).await.stored);
        assert!(store(&a, "other", &["users"]).await.stored);
        assert!(has(&b, "tagged").await);

        b.invalidate_by_tag("posts").await.expect("revalidate");
        assert!(!has(&a, "tagged").await);
        assert!(has(&a, "other").await);

        assert!(a.invalidate("other").await.expect("invalidate"));
        assert!(!a.invalidate("other").await.expect("invalidate again"));
        assert!(!has(&b, "other").await);
    }

    #[tokio::test]
    async fn clearing_a_layer_keeps_the_others() {
        let servers = Servers::new();
        let (Some(page), Some(layout)) =
            (servers.start("page").await, servers.start("layout").await)
        else {
            return;
        };
        store(&page, "key", &[]).await;
        store(&layout, "key", &[]).await;

        layout.clear_prefix("layout:").await.expect("clear");

        assert!(!has(&layout, "key").await);
        assert!(has(&page, "key").await);
        page.clear().await.expect("clear");
        assert!(!has(&page, "key").await);
    }

    #[tokio::test]
    async fn an_entry_without_a_lifetime_replaces_the_old_one_with_nothing() {
        let Some(handler) = Servers::new().start("page").await else { return };
        store(&handler, "key", &[]).await;
        let outcome = handler.set("key", b"new".to_vec(), 0).await.expect("set");
        assert!(outcome.replaced && !outcome.stored);
        assert!(!has(&handler, "key").await);
    }

    #[test]
    fn redis_never_sees_what_a_key_contains() {
        let store = layer_store("redis://user:password@127.0.0.1:1");
        let handler = RedisCacheHandler::new(store, "rari:cache:build:fetch".to_string());
        let key = handler.redis_key("https://example.com?headers=authorization: secret");
        assert!(key.starts_with("rari:cache:build:fetch:"));
        assert!(!key.contains("secret") && !key.contains("example"));
        assert!(!format!("{handler:?}").contains("password"));
    }

    #[test]
    fn a_layer_without_a_url_is_not_kept_in_redis() {
        let layer =
            CacheLayerConfig { handler: "redis".to_string(), ..CacheLayerConfig::default() };
        assert!(RedisCacheHandler::for_layer("response", &layer).is_none());
    }
}
