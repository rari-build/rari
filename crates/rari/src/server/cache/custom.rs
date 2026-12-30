use std::{fmt, sync::Arc, time::Duration};

use super::{
    handler::{CacheError, CacheHandler, SetOutcome, async_trait},
    layer_scope,
};
use crate::{
    runtime::{
        ext::{
            custom_cache::{CustomCacheError, CustomStore, custom_store},
            hashed_key,
        },
        shared_use_cache::ComputedSince,
    },
    server::config::{CacheLayerConfig, Config},
};

/// Keeps one cache layer in a store the app provides through `cache.handlers`.
pub struct CustomCacheHandler {
    store: Arc<CustomStore>,
    scope: String,
}

impl fmt::Debug for CustomCacheHandler {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CustomCacheHandler")
            .field("scope", &self.scope)
            .finish_non_exhaustive()
    }
}

impl From<CustomCacheError> for CacheError {
    fn from(error: CustomCacheError) -> Self {
        Self::Backend(error.to_string())
    }
}

impl CustomCacheHandler {
    pub fn for_layer(name: &str, layer: &CacheLayerConfig) -> Option<Self> {
        if let Some(store) = custom_store(&layer.handler) {
            return Some(Self::new(store, layer_scope(name)));
        }
        if Config::get().is_some_and(|config| config.cache.handlers.contains_key(&layer.handler)) {
            tracing::info!(
                "cache.layers.{name}: '{}' is only used in production; using memory",
                layer.handler
            );
        }
        None
    }

    fn new(store: Arc<CustomStore>, scope: String) -> Self {
        store.add_scope(&scope);
        Self { store, scope }
    }

    fn store_key(&self, key: &str) -> String {
        hashed_key(&self.scope, key)
    }
}

#[async_trait]
impl CacheHandler for CustomCacheHandler {
    async fn get(&self, key: &str) -> Result<Option<Vec<u8>>, CacheError> {
        Ok(self.store.read(&self.store_key(key)).await?.map(|(value, _)| value))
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
        let key = self.store_key(key);
        if ttl_secs == 0 {
            self.store.delete(&key).await?;
            return Ok(SetOutcome::default());
        }
        let mut tags = tags.to_vec();
        tags.push(self.scope.clone());
        self.store.write(&key, &value, Duration::from_secs(ttl_secs), tags, since.at_ms).await?;
        Ok(SetOutcome { stored: true, ..SetOutcome::default() })
    }

    fn is_shared(&self) -> bool {
        true
    }

    /// Handlers do not tell whether the entry existed.
    async fn invalidate(&self, key: &str) -> Result<bool, CacheError> {
        self.store.delete(&self.store_key(key)).await?;
        Ok(true)
    }

    async fn invalidate_by_tag(&self, tag: &str) -> Result<(), CacheError> {
        self.store.revalidate_tag(tag).await;
        Ok(())
    }

    async fn clear(&self) -> Result<(), CacheError> {
        self.invalidate_by_tag(&self.scope).await
    }

    /// Clears the whole layer, because the store only has hashed keys.
    async fn clear_prefix(&self, _prefix: &str) -> Result<usize, CacheError> {
        self.clear().await?;
        Ok(0)
    }

    /// The handler interface has no way to list keys.
    fn get_all_keys(&self) -> Vec<String> {
        Vec::new()
    }
}
