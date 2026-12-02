use std::{path::Path, sync::Arc};

use crate::{
    error::RariError,
    server::cache::{
        MemoryConfig,
        disk::{DiskBackedCache, DiskCacheLocation},
        handler::{CacheError, CacheHandler, MemoryCacheHandler},
    },
};

const OG_TTL_SECS: u64 = 60 * 60 * 24 * 365 * 10;
const KEY_PREFIX: &str = "og:";
const LOCATION: DiskCacheLocation =
    DiskCacheLocation { dev_folder: "rari-og", production_folder: "rari-og-cache" };

pub struct OgImageCache {
    disk: DiskBackedCache,
}

impl OgImageCache {
    pub fn new(memory_capacity: usize, project_path: &Path) -> Self {
        let handler = MemoryCacheHandler::with_config(&MemoryConfig {
            max_entries: memory_capacity.max(1),
            default_ttl: 0,
            ..Default::default()
        });
        Self::with_handler(Arc::new(handler), project_path)
    }

    pub fn with_handler(handler: Arc<dyn CacheHandler>, project_path: &Path) -> Self {
        Self {
            disk: DiskBackedCache::new(
                handler,
                project_path,
                &LOCATION,
                KEY_PREFIX,
                "webp",
                OG_TTL_SECS,
            ),
        }
    }

    pub async fn get(&self, key: &str) -> Option<Vec<u8>> {
        self.disk.get(key).await
    }

    #[expect(clippy::missing_errors_doc)]
    pub async fn insert(&self, key: String, value: Vec<u8>) -> Result<(), RariError> {
        self.disk
            .insert(&key, value)
            .await
            .map_err(|e| RariError::io(format!("Failed to write OG image cache: {e}")))
    }

    #[expect(clippy::missing_errors_doc)]
    pub async fn remove(&self, key: &str) -> Result<Option<Vec<u8>>, CacheError> {
        self.disk.remove(key).await
    }

    #[expect(clippy::missing_errors_doc)]
    pub async fn clear(&self) -> Result<(), CacheError> {
        self.disk.clear().await
    }
}

#[cfg(test)]
#[expect(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::{env::temp_dir, fs as std_fs, path::PathBuf};

    use super::*;
    use crate::server::cache::handler::MemoryCacheHandler;

    fn test_project_path(test_name: &str) -> PathBuf {
        temp_dir().join(format!("rari-test-og-cache-{test_name}"))
    }

    fn fresh_cache(test_name: &str, memory_capacity: usize) -> OgImageCache {
        let handler = Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
            max_entries: memory_capacity.max(1),
            default_ttl: 0,
            ..Default::default()
        }));
        OgImageCache::with_handler(handler, &test_project_path(test_name))
    }

    #[tokio::test]
    async fn test_cache_insert_and_get() {
        let cache = fresh_cache("basic", 5);
        let data = vec![1, 2, 3, 4, 5];

        cache.insert("/test/route".to_string(), data.clone()).await.expect("insert");
        assert_eq!(cache.get("/test/route").await, Some(data));
        cache.clear().await.expect("clear");
    }

    #[tokio::test]
    async fn test_cache_remove() {
        let cache = fresh_cache("remove", 5);
        let data = vec![1, 2, 3, 4, 5];

        cache.insert("/test/route".to_string(), data.clone()).await.expect("insert");
        assert_eq!(cache.remove("/test/route").await.expect("remove"), Some(data));
        assert!(cache.get("/test/route").await.is_none());
    }

    #[tokio::test]
    async fn test_disk_persistence() {
        let cache = fresh_cache("persistence", 1);
        let data = vec![10, 20, 30, 40, 50];

        cache.insert("/route1".to_string(), data.clone()).await.expect("insert");
        cache.insert("/route2".to_string(), vec![1, 2, 3]).await.expect("insert");

        assert_eq!(cache.get("/route1").await, Some(data));
        cache.clear().await.expect("clear");
    }

    #[tokio::test]
    async fn test_handler_round_trip() {
        let cache = fresh_cache("handler-round-trip", 8);
        let payload = b"webp-bytes".to_vec();

        cache.insert("k1".to_string(), payload.clone()).await.expect("insert");
        assert_eq!(cache.get("k1").await, Some(payload));
        cache.clear().await.expect("clear");
    }

    #[tokio::test]
    async fn test_handler_fallback_to_disk() {
        let project_path = test_project_path("fallback-to-disk");
        let _ = std_fs::remove_dir_all(&project_path);

        let handler_a = Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
            max_entries: 8,
            default_ttl: 0,
            ..Default::default()
        }));
        let cache_a = OgImageCache::with_handler(handler_a, &project_path);

        let payload = vec![0xDE, 0xAD, 0xBE, 0xEF];
        cache_a.insert("/persistent".to_string(), payload.clone()).await.expect("insert");
        cache_a.get("/persistent").await.expect("cache_a in-memory hit");
        drop(cache_a);

        let handler_b = Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
            max_entries: 8,
            default_ttl: 0,
            ..Default::default()
        }));
        let cache_b = OgImageCache::with_handler(
            Arc::clone(&handler_b) as Arc<dyn CacheHandler>,
            &project_path,
        );

        let from_disk = cache_b.get("/persistent").await;
        assert_eq!(from_disk, Some(payload.clone()), "expected disk-fallback hit");

        let in_new_handler = handler_b.get("og:/persistent").await.unwrap();
        assert_eq!(in_new_handler, Some(payload.clone()), "write-through to new handler missing");

        cache_b.clear().await.expect("clear");
        let _ = std_fs::remove_dir_all(&project_path);
    }
}
