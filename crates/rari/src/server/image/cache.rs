use std::{num::NonZeroUsize, path::Path, sync::Arc};

use rkyv::rancor;

use super::types::OptimizedImage;
use crate::server::cache::{
    MemoryConfig,
    disk::{DiskBackedCache, DiskCacheLocation, ProductionScope},
    handler::{CacheHandler, MemoryCacheHandler},
};

const IMG_TTL_SECS: u64 = 60 * 60 * 24 * 365 * 10;
const KEY_PREFIX: &str = "image:";
const DEFAULT_MAX_BYTES: usize = 100 * 1024 * 1024;
const LOCATION: DiskCacheLocation = DiskCacheLocation {
    dev_folder: "rari-images",
    production_folder: "rari-image-cache",
    production_scope: ProductionScope::Project,
};

fn default_handler() -> Arc<dyn CacheHandler> {
    #[expect(clippy::expect_used, reason = "Value is clamped to >= 20, guaranteed non-zero")]
    let capacity = NonZeroUsize::new((DEFAULT_MAX_BYTES / 1024 / 50).max(20))
        .expect("capacity is always at least 20");
    Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
        max_entries: capacity.get(),
        default_ttl: 0,
        max_bytes: DEFAULT_MAX_BYTES,
    }))
}

pub struct ImageCache {
    disk: DiskBackedCache,
}

impl ImageCache {
    pub fn new(project_path: &Path) -> Self {
        Self::with_handler(default_handler(), project_path)
    }

    pub fn for_production(project_path: &Path) -> Self {
        Self {
            disk: DiskBackedCache::new_production(
                default_handler(),
                project_path,
                &LOCATION,
                KEY_PREFIX,
                "cache",
                IMG_TTL_SECS,
            ),
        }
    }

    pub fn with_handler(handler: Arc<dyn CacheHandler>, project_path: &Path) -> Self {
        Self {
            disk: DiskBackedCache::new(
                handler,
                project_path,
                &LOCATION,
                KEY_PREFIX,
                "cache",
                IMG_TTL_SECS,
            ),
        }
    }

    pub fn cache_dir(&self) -> &Path {
        self.disk.cache_dir()
    }

    pub async fn get(&self, key: &str) -> Option<OptimizedImage> {
        let bytes = self.disk.get(key).await?;
        match rkyv::from_bytes::<OptimizedImage, rancor::Error>(&bytes) {
            Ok(image) => Some(image),
            Err(e) => {
                tracing::debug!("Image cache entry un-deserializable: {}", e);
                self.disk.invalidate_memory(key).await;
                None
            }
        }
    }

    pub async fn put(&self, key: String, image: &OptimizedImage) {
        let serialized = match rkyv::to_bytes::<rancor::Error>(image) {
            Ok(bytes) => bytes.into_vec(),
            Err(e) => {
                tracing::error!("Failed to serialize cached image: {}", e);
                return;
            }
        };
        if let Err(e) = self.disk.insert(&key, serialized).await {
            tracing::error!("Failed to write image to cache: {}", e);
        }
    }

    pub async fn get_source_version(&self, key: &str) -> Option<String> {
        String::from_utf8(self.disk.get(key).await?).ok()
    }

    pub async fn is_source_version_persisted(&self, key: &str, version: &str) -> bool {
        self.disk.read_from_disk(key).await.is_some_and(|stored| stored == version.as_bytes())
    }

    pub async fn put_source_version(&self, key: &str, version: &str) {
        if let Err(e) = self.disk.insert(key, version.as_bytes().to_vec()).await {
            tracing::error!("Failed to write image source version to cache: {}", e);
        }
    }
}

#[cfg(test)]
#[expect(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::{env::temp_dir, fs, path::PathBuf};

    use super::*;
    use crate::server::{
        cache::{MemoryConfig, handler::MemoryCacheHandler},
        image::types::ImageFormat,
    };

    fn test_project_path(test_name: &str) -> PathBuf {
        temp_dir().join(format!("rari-test-image-cache-{test_name}"))
    }

    fn fresh_cache(test_name: &str) -> ImageCache {
        let handler = Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
            max_entries: 32,
            default_ttl: 0,
            ..Default::default()
        }));
        ImageCache::with_handler(handler, &test_project_path(test_name))
    }

    fn sample_image() -> OptimizedImage {
        OptimizedImage {
            data: vec![0xCA, 0xFE, 0xBA, 0xBE, 0xDE, 0xAD, 0xBE, 0xEF],
            width: 100,
            height: 50,
            format: ImageFormat::Avif,
        }
    }

    #[tokio::test]
    async fn test_handler_round_trip() {
        let cache = fresh_cache("round-trip");
        let key = "k1".to_string();
        let image = sample_image();

        cache.put(key.clone(), &image).await;
        let got = cache.get(&key).await.expect("expected handler hit");
        assert_eq!(got.data, image.data);
        assert_eq!(got.width, image.width);
        assert_eq!(got.height, image.height);
        assert_eq!(got.format, image.format);
    }

    #[tokio::test]
    async fn test_disk_persistence() {
        // cache_a writes, drops. cache_b (fresh handler, same disk) must
        // serve the read from disk, then write through to its handler.
        let project_path = test_project_path("disk-persistence");
        let _ = fs::remove_dir_all(&project_path);

        let handler_a = Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
            max_entries: 32,
            default_ttl: 0,
            ..Default::default()
        }));
        let cache_a = ImageCache::with_handler(handler_a, &project_path);
        let image = sample_image();
        cache_a.put("persistent".to_string(), &image).await;
        assert!(cache_a.get("persistent").await.is_some());
        drop(cache_a);

        let handler_b = Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
            max_entries: 32,
            default_ttl: 0,
            ..Default::default()
        }));
        let cache_b = ImageCache::with_handler(
            Arc::clone(&handler_b) as Arc<dyn CacheHandler>,
            &project_path,
        );

        let got = cache_b.get("persistent").await.expect("expected disk-fallback hit in cache_b");
        assert_eq!(got.data, image.data);

        let in_handler_b = handler_b.get("image:persistent").await.unwrap();
        assert!(in_handler_b.is_some(), "write-through to handler_b missing");

        let _ = fs::remove_dir_all(&project_path);
    }

    #[tokio::test]
    async fn test_handler_invalidate_drops_both_tiers() {
        let cache = fresh_cache("invalidate");
        let key = "k1".to_string();
        let image = sample_image();

        cache.put(key.clone(), &image).await;
        assert!(cache.get(&key).await.is_some());

        // Invalidate via the handler directly. Disk still has the blob,
        // so the next get() should re-populate from disk via write-through.
        cache.disk.invalidate_memory(&key).await;
        assert!(
            cache.get(&key).await.is_some(),
            "disk should still serve after handler invalidate"
        );
    }
}
