#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::{
    env, fs,
    fs::OpenOptions,
    io::{self, ErrorKind::NotFound, Write},
    path::{Component, Path, PathBuf},
    process,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use sha2::{Digest, Sha256};
use tokio::{fs as async_fs, task};

use crate::server::{
    cache::handler::{CacheError, CacheHandler},
    config::Config,
    host::utils::path_validation::{canonicalize_or_create_dir, resolve_under_base},
};

const BUILD_MANIFEST: &str = "server/manifest.json";
pub const DEFAULT_DIST_ROOT: &str = "dist";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ProductionScope {
    Project,
    Build,
}

#[non_exhaustive]
pub struct DiskCacheLocation {
    pub dev_folder: &'static str,
    pub production_folder: &'static str,
    pub production_scope: ProductionScope,
}

pub struct DiskBackedCache {
    handler: Arc<dyn CacheHandler>,
    cache_dir: PathBuf,
    namespace: &'static str,
    extension: &'static str,
    ttl_secs: u64,
}

impl DiskBackedCache {
    pub fn new(
        handler: Arc<dyn CacheHandler>,
        project_path: &Path,
        location: &DiskCacheLocation,
        namespace: &'static str,
        extension: &'static str,
        ttl_secs: u64,
    ) -> Self {
        let is_production = Config::get().is_some_and(Config::is_production);
        let cache_dir = resolve_cache_dir(project_path, location, is_production);
        Self { handler, cache_dir, namespace, extension, ttl_secs }
    }

    pub fn new_production(
        handler: Arc<dyn CacheHandler>,
        project_path: &Path,
        location: &DiskCacheLocation,
        namespace: &'static str,
        extension: &'static str,
        ttl_secs: u64,
    ) -> Self {
        let cache_dir = resolve_cache_dir(project_path, location, true);
        Self { handler, cache_dir, namespace, extension, ttl_secs }
    }

    #[cfg(test)]
    pub fn at(
        handler: Arc<dyn CacheHandler>,
        cache_dir: PathBuf,
        namespace: &'static str,
        extension: &'static str,
        ttl_secs: u64,
    ) -> Self {
        Self { handler, cache_dir, namespace, extension, ttl_secs }
    }

    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    fn ns(&self, key: &str) -> String {
        format!("{}{key}", self.namespace)
    }

    fn leaf_for_key(&self, key: &str) -> String {
        let digest = Sha256::digest(key.as_bytes());
        format!("{}.{}", hex::encode(&digest[..16]), self.extension)
    }

    fn is_safe_leaf(&self, file_name: &str) -> bool {
        is_safe_leaf(file_name, self.extension)
    }

    async fn ensure_cache_dir(&self) -> io::Result<()> {
        let dir = self.cache_dir.clone();
        task::spawn_blocking(move || {
            let canonical_dir = canonicalize_or_create_dir(&dir)
                .map_err(|e| io::Error::new(io::ErrorKind::PermissionDenied, e.to_string()))?;
            fs::create_dir_all(&canonical_dir)?;
            #[cfg(unix)]
            fs::set_permissions(&canonical_dir, fs::Permissions::from_mode(0o700))?;
            Ok(())
        })
        .await
        .map_err(io::Error::other)?
    }

    pub async fn get(&self, key: &str) -> Option<Vec<u8>> {
        if let Ok(Some(bytes)) = self.handler.get(&self.ns(key)).await {
            return Some(bytes);
        }

        let data = self.read_from_disk(key).await?;

        if let Err(e) = self.handler.set(&self.ns(key), data.clone(), self.ttl_secs).await {
            tracing::debug!("Disk cache write-through to handler failed: {e}");
        }
        Some(data)
    }

    pub async fn read_from_disk(&self, key: &str) -> Option<Vec<u8>> {
        let leaf = self.leaf_for_key(key);
        let (cache_root, extension) = (self.cache_dir.clone(), self.extension);
        task::spawn_blocking(move || fs::read(resolve_disk_path(&cache_root, &leaf, extension)?))
            .await
            .ok()?
            .ok()
    }

    pub async fn insert(&self, key: &str, data: Vec<u8>) -> io::Result<()> {
        let disk = self.write_to_disk(key, data.clone()).await;
        let memory = self
            .handler
            .set(&self.ns(key), data, self.ttl_secs)
            .await
            .map(|_| ())
            .map_err(|e| io::Error::other(e.to_string()));
        disk.and(memory)
    }

    async fn write_to_disk(&self, key: &str, data: Vec<u8>) -> io::Result<()> {
        self.ensure_cache_dir().await?;
        let leaf = self.leaf_for_key(key);
        let (cache_root, extension) = (self.cache_dir.clone(), self.extension);
        task::spawn_blocking(move || {
            let path = resolve_disk_path(&cache_root, &leaf, extension)?;
            write_atomic(&cache_root, &path, &leaf, &data)
        })
        .await
        .map_err(io::Error::other)?
    }

    pub async fn invalidate_memory(&self, key: &str) {
        let _ = self.handler.invalidate(&self.ns(key)).await;
    }

    pub async fn remove(&self, key: &str) -> Result<Option<Vec<u8>>, CacheError> {
        let previous = self.handler.get(&self.ns(key)).await.ok().flatten();
        self.handler.invalidate(&self.ns(key)).await?;

        let leaf = self.leaf_for_key(key);
        let (cache_root, extension) = (self.cache_dir.clone(), self.extension);
        let path = task::spawn_blocking(move || resolve_disk_path(&cache_root, &leaf, extension))
            .await
            .map_err(|e| CacheError::Io(io::Error::other(e)))?
            .map_err(CacheError::Io)?;
        match async_fs::remove_file(&path).await {
            Ok(()) => Ok(previous),
            Err(e) if e.kind() == NotFound => Ok(previous),
            Err(e) => Err(CacheError::Io(e)),
        }
    }

    pub async fn clear(&self) -> Result<(), CacheError> {
        self.handler.clear_prefix(self.namespace).await?;

        let mut entries = match async_fs::read_dir(&self.cache_dir).await {
            Ok(entries) => entries,
            Err(e) if e.kind() == NotFound => return Ok(()),
            Err(e) => return Err(CacheError::Io(e)),
        };

        let mut first_err = None;
        loop {
            let entry = match entries.next_entry().await {
                Ok(Some(entry)) => entry,
                Ok(None) => break,
                Err(e) => {
                    first_err.get_or_insert(CacheError::Io(e));
                    break;
                }
            };
            let name = entry.file_name();
            if self.is_safe_leaf(&name.to_string_lossy())
                && let Err(e) = async_fs::remove_file(entry.path()).await
            {
                first_err.get_or_insert(CacheError::Io(e));
            }
        }
        first_err.map_or(Ok(()), Err)
    }
}

fn is_safe_leaf(file_name: &str, extension: &str) -> bool {
    if file_name.contains("..")
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains('\0')
    {
        return false;
    }
    let Some((stem, ext)) = file_name.split_once('.') else {
        return false;
    };
    ext == extension && !stem.is_empty() && stem.chars().all(|c| c.is_ascii_hexdigit())
}

fn resolve_disk_path(cache_root: &Path, leaf: &str, extension: &str) -> io::Result<PathBuf> {
    if !is_safe_leaf(leaf, extension) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "refusing unsafe cache leaf name"));
    }
    resolve_under_base(cache_root, leaf)
        .map_err(|e| io::Error::new(io::ErrorKind::PermissionDenied, e.to_string()))
}

fn write_atomic(cache_root: &Path, path: &Path, leaf: &str, data: &[u8]) -> io::Result<()> {
    let canonical_root = canonicalize_or_create_dir(cache_root)
        .map_err(|e| io::Error::new(io::ErrorKind::PermissionDenied, e.to_string()))?;
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp_path = canonical_root.join(format!(".{leaf}.tmp-{}-{nanos}", process::id()));
    if !tmp_path.starts_with(&canonical_root) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "refusing temp path outside the cache directory",
        ));
    }

    let write_tmp = || -> io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            opts.mode(0o600);
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(data)?;
        file.sync_all()
    };

    if let Err(e) = write_tmp() {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    fs::rename(&tmp_path, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp_path);
    })
}

fn resolve_cache_dir(
    project_path: &Path,
    location: &DiskCacheLocation,
    is_production: bool,
) -> PathBuf {
    let base = validated_project_base(project_path);
    if is_production {
        let root = env::temp_dir().join(location.production_folder);
        return root.join(production_scope(
            base.as_deref().unwrap_or(project_path),
            location.production_scope,
        ));
    }

    let fallback = env::temp_dir().join(location.production_folder).join(format!(
        "dev-{}",
        hex::encode(&Sha256::digest(project_path.to_string_lossy().as_bytes())[..6])
    ));
    let Some(base) = base else {
        return fallback;
    };
    let cache_dir = base.join("node_modules").join(".cache").join(location.dev_folder);
    if cache_dir.starts_with(&base) { cache_dir } else { fallback }
}

fn production_scope(project_path: &Path, scope: ProductionScope) -> String {
    let project = hex::encode(&Sha256::digest(project_path.to_string_lossy().as_bytes())[..6]);
    match scope {
        ProductionScope::Project => project,
        ProductionScope::Build => {
            let build = build_id(&project_path.join(DEFAULT_DIST_ROOT))
                .unwrap_or_else(|| "unbuilt".to_string());
            format!("{project}-{build}")
        }
    }
}

pub fn build_id(dist_root: &Path) -> Option<String> {
    let manifest = fs::read(dist_root.join(BUILD_MANIFEST)).ok()?;
    Some(hex::encode(&Sha256::digest(&manifest)[..8]))
}

fn validated_project_base(project_path: &Path) -> Option<PathBuf> {
    let has_dots = |path: &Path| path.to_string_lossy().contains("..");
    if has_dots(project_path)
        || project_path.components().any(|c| matches!(c, Component::ParentDir))
    {
        return None;
    }
    fs::canonicalize(project_path).ok().filter(|canonical| !has_dots(canonical))
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use super::*;
    use crate::server::cache::{MemoryConfig, handler::MemoryCacheHandler};

    fn handler() -> Arc<dyn CacheHandler> {
        Arc::new(MemoryCacheHandler::with_config(&MemoryConfig {
            max_entries: 8,
            default_ttl: 0,
            ..Default::default()
        }))
    }

    fn temp_cache_dir(name: &str) -> PathBuf {
        env::temp_dir().join(format!("rari-disk-cache-test-{name}-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn file_names_are_stable_hashes() {
        let cache = DiskBackedCache::at(handler(), temp_cache_dir("names"), "t:", "bin", 60);
        let leaf = cache.leaf_for_key("/blog/post");
        assert_eq!(leaf, cache.leaf_for_key("/blog/post"));
        assert_eq!(leaf, "cfdbd74ea4667f298cbdfe47ea687df6.bin");
        assert!(cache.is_safe_leaf(&leaf));
        assert!(!cache.is_safe_leaf("../escape.bin"));
        assert!(!cache.is_safe_leaf("abcd.webp"));
    }

    fn location(production_scope: ProductionScope) -> DiskCacheLocation {
        DiskCacheLocation {
            dev_folder: "rari-test",
            production_folder: "rari-test-cache",
            production_scope,
        }
    }

    #[test]
    fn project_scoped_production_folders_survive_a_rebuild() {
        let location = location(ProductionScope::Project);
        let a = temp_cache_dir("stable-a");
        let b = temp_cache_dir("stable-b");
        fs::create_dir_all(a.join("dist/server")).expect("create a");
        fs::create_dir_all(&b).expect("create b");

        fs::write(a.join("dist").join(BUILD_MANIFEST), "build one").expect("write a");
        let first = resolve_cache_dir(&a, &location, true);
        fs::write(a.join("dist").join(BUILD_MANIFEST), "build two").expect("rewrite a");
        assert_eq!(first, resolve_cache_dir(&a, &location, true));
        assert_ne!(first, resolve_cache_dir(&b, &location, true));

        let _ = fs::remove_dir_all(&a);
        let _ = fs::remove_dir_all(&b);
    }

    #[test]
    fn production_folders_differ_by_project_and_build() {
        let location = location(ProductionScope::Build);
        let a = temp_cache_dir("project-a");
        let b = temp_cache_dir("project-b");
        fs::create_dir_all(a.join("dist/server")).expect("create a");
        fs::create_dir_all(b.join("dist/server")).expect("create b");
        fs::write(a.join("dist").join(BUILD_MANIFEST), "build one").expect("write a");
        fs::write(b.join("dist").join(BUILD_MANIFEST), "build one").expect("write b");

        let dir_a = resolve_cache_dir(&a, &location, true);
        let dir_b = resolve_cache_dir(&b, &location, true);
        assert_ne!(dir_a, dir_b, "two projects must not share a cache folder");

        fs::write(a.join("dist").join(BUILD_MANIFEST), "build two").expect("rewrite a");
        let dir_a_next = resolve_cache_dir(&a, &location, true);
        assert_ne!(dir_a, dir_a_next, "two builds must not share a cache folder");

        let _ = fs::remove_dir_all(&a);
        let _ = fs::remove_dir_all(&b);
    }

    #[test]
    fn the_production_constructor_matches_the_production_server_folder() {
        let location = location(ProductionScope::Build);
        let project = temp_cache_dir("prewarm");
        fs::create_dir_all(project.join("dist/server")).expect("create project");
        fs::write(project.join("dist").join(BUILD_MANIFEST), "build").expect("write manifest");

        let cache =
            DiskBackedCache::new_production(handler(), &project, &location, "t:", "bin", 60);
        assert_eq!(cache.cache_dir(), resolve_cache_dir(&project, &location, true));
        assert!(cache.cache_dir().starts_with(env::temp_dir().join("rari-test-cache")));

        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn a_project_folder_with_dots_in_its_name_falls_back_to_a_usable_folder() {
        let location = location(ProductionScope::Build);
        let project = temp_cache_dir("my..app");
        fs::create_dir_all(&project).expect("create project");

        let dir = resolve_cache_dir(&project, &location, false);
        assert!(dir.starts_with(env::temp_dir().join("rari-test-cache")));
        let cache = DiskBackedCache::at(handler(), dir.clone(), "t:", "bin", 60);
        cache.insert("key", vec![7]).await.expect("disk write should succeed");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn a_failed_disk_write_still_fills_memory_and_reports_the_error() {
        let blocker = temp_cache_dir("blocker");
        fs::write(&blocker, b"not a directory").expect("write blocker file");
        let cache = DiskBackedCache::at(handler(), blocker.join("cache"), "t:", "bin", 60);

        assert!(cache.insert("key", vec![4, 5]).await.is_err());
        assert_eq!(cache.get("key").await, Some(vec![4, 5]));
        let _ = fs::remove_file(&blocker);
    }

    #[tokio::test]
    async fn entries_survive_a_new_instance_and_can_be_removed() {
        let dir = temp_cache_dir("persist");
        let first = DiskBackedCache::at(handler(), dir.clone(), "t:", "bin", 60);
        first.insert("key", vec![1, 2, 3]).await.expect("insert");

        let second = DiskBackedCache::at(handler(), dir.clone(), "t:", "bin", 60);
        assert_eq!(second.get("key").await, Some(vec![1, 2, 3]));

        second.remove("key").await.expect("remove");
        let third = DiskBackedCache::at(handler(), dir.clone(), "t:", "bin", 60);
        assert_eq!(third.get("key").await, None);

        third.insert("other", vec![9]).await.expect("insert other");
        third.clear().await.expect("clear");
        assert_eq!(
            DiskBackedCache::at(handler(), dir.clone(), "t:", "bin", 60).get("other").await,
            None
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
