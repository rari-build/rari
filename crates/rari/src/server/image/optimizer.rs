#![expect(clippy::too_many_lines)]
use std::{
    collections::HashSet,
    fs::Metadata,
    io,
    path::{Path, PathBuf},
    sync::{
        Arc, PoisonError, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use cow_utils::CowUtils;
use futures::stream::{self, StreamExt};
use image::{DynamicImage, imageops::FilterType};
use reqwest::{Client, header::LOCATION, redirect::Policy};
use rustc_hash::FxHashMap;
use sha2::{Digest, Sha256};
use tokio::{
    fs,
    io::AsyncReadExt,
    sync::{OnceCell, Semaphore},
    task,
};
use url::Url;

use super::{
    ImageError,
    cache::ImageCache,
    config::{ImageConfig, LocalPattern, RemotePattern},
    types::{
        BLUR_PLACEHOLDER_QUALITY, BLUR_PLACEHOLDER_WIDTH, DEFAULT_IMAGE_QUALITY, ImageFormat,
        OptimizeParams, OptimizedImage,
    },
};
use crate::{
    error::RariError,
    server::{
        cache::disk::build_id, config::Config, host::utils::path_validation::validate_safe_path,
    },
    utils,
};

const MAX_SOURCE_IMAGE_SIZE: usize = 10 * 1024 * 1024;
const MAX_STATIC_IMAGE_SOURCE_MAP_SIZE: usize = 10 * 1024 * 1024;
const MAX_OUTPUT_WIDTH: u32 = 3840;
const MAX_OUTPUT_HEIGHT: u32 = 2160;
const AVIF_ENCODING_SPEED: u8 = 6;
const DEFAULT_CONCURRENCY: usize = 4;
const ASSET_HASH_LEN: usize = 8;
const ENCODER_VERSION: &str = env!("CARGO_PKG_VERSION");

type Variant = (String, u32, ImageFormat, u8);

type SourceMap = serde_json::Map<String, serde_json::Value>;
type SourceMapCell = OnceCell<Option<SourceMap>>;

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct SourceVersion {
    pub hash: String,
    pub is_build_output: bool,
}

impl SourceVersion {
    fn of(bytes: &[u8], is_build_output: bool) -> Self {
        Self { hash: content_version(bytes), is_build_output }
    }

    pub fn is_named_by(&self, url: &str) -> bool {
        let pathname = url.split_once('?').map_or(url, |(path, _)| path);
        self.is_build_output
            && Path::new(pathname)
                .file_stem()
                .and_then(|stem| stem.to_str())
                .and_then(|stem| stem.rsplit_once('-'))
                .is_some_and(|(_, hash)| {
                    hash.len() == ASSET_HASH_LEN && self.hash.starts_with(hash)
                })
    }
}

struct LocalImage {
    path: PathBuf,
    is_build_output: bool,
}

#[derive(Debug, Clone)]
struct Source {
    bytes: Bytes,
    version: SourceVersion,
}

struct PreparedSource {
    version: SourceVersion,
    loaded: OnceCell<Source>,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct BatchCounts {
    optimized: usize,
    cached: usize,
    failed: usize,
}

impl BatchCounts {
    fn merge(self, other: &Self) -> Self {
        Self {
            optimized: self.optimized + other.optimized,
            cached: self.cached + other.cached,
            failed: self.failed + other.failed,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct ChangeSignal {
    len: u64,
    inode: u64,
    changed: (i64, i64),
}

impl ChangeSignal {
    #[cfg(unix)]
    #[expect(clippy::unnecessary_wraps, reason = "Other platforms have no change time")]
    fn read(metadata: &Metadata) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;

        Some(Self {
            len: metadata.len(),
            inode: metadata.ino(),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }

    #[cfg(not(unix))]
    fn read(_metadata: &Metadata) -> Option<Self> {
        None
    }
}

struct LocalFingerprint {
    signal: ChangeSignal,
    hash: String,
}

fn content_version(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn encode_url_path_segments(path: &str) -> String {
    let had_leading_slash = path.starts_with('/');
    let encoded = path
        .trim_start_matches('/')
        .split('/')
        .map(|segment| urlencoding::encode(segment).into_owned())
        .collect::<Vec<_>>()
        .join("/");
    if had_leading_slash { format!("/{encoded}") } else { encoded }
}

fn decode_url_path_segments(path: &str) -> String {
    let had_leading_slash = path.starts_with('/');
    let decoded = path
        .trim_start_matches('/')
        .split('/')
        .map(|segment| {
            urlencoding::decode(segment)
                .map(std::borrow::Cow::into_owned)
                .unwrap_or_else(|_| segment.to_string())
        })
        .collect::<Vec<_>>()
        .join("/");
    if had_leading_slash { format!("/{decoded}") } else { decoded }
}

#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct PreloadImage {
    pub url: String,
    pub width: u32,
    pub srcset_widths: Vec<u32>,
    pub sizes: Option<String>,
    pub quality: u8,
    pub format: ImageFormat,
}

pub struct ImageOptimizer {
    cache: Arc<ImageCache>,
    config: ImageConfig,
    http_client: Client,
    project_path: PathBuf,
    processing_semaphore: Arc<Semaphore>,
    concurrency: usize,
    preload_images: Arc<RwLock<Vec<PreloadImage>>>,
    local_fingerprints: RwLock<FxHashMap<PathBuf, LocalFingerprint>>,
    remote_scope: String,
    emitted_assets: SourceMapCell,
}

impl ImageOptimizer {
    pub fn new(config: ImageConfig, project_path: &Path) -> Self {
        let cache = Arc::new(ImageCache::new(project_path));
        Self::with_cache(config, project_path, cache)
    }

    pub fn for_production(config: ImageConfig, project_path: &Path) -> Self {
        let cache = Arc::new(ImageCache::for_production(project_path));
        Self::build(config, project_path, cache, true)
    }

    pub fn with_cache(config: ImageConfig, project_path: &Path, cache: Arc<ImageCache>) -> Self {
        let is_production = Config::get().is_some_and(Config::is_production);
        Self::build(config, project_path, cache, is_production)
    }

    fn build(
        config: ImageConfig,
        project_path: &Path,
        cache: Arc<ImageCache>,
        is_production: bool,
    ) -> Self {
        let remote_scope = if is_production {
            build_id(&Self::dist_root(&config, project_path))
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
        } else {
            String::new()
        };

        #[expect(clippy::expect_used, reason = "Infallible operation with valid inputs")]
        let http_client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("Failed to create HTTP client");

        let mut concurrency = config.optimization_concurrency.unwrap_or(DEFAULT_CONCURRENCY);
        if concurrency == 0 {
            tracing::warn!("optimization_concurrency is 0, clamping to 1");
            concurrency = 1;
        }
        let processing_semaphore = Arc::new(Semaphore::new(concurrency));

        Self {
            cache,
            config,
            http_client,
            project_path: project_path.to_path_buf(),
            processing_semaphore,
            concurrency,
            preload_images: Arc::new(RwLock::new(Vec::new())),
            local_fingerprints: RwLock::new(FxHashMap::default()),
            remote_scope,
            emitted_assets: SourceMapCell::new(),
        }
    }

    fn out_dir(config: &ImageConfig, project_path: &Path) -> PathBuf {
        let path = Path::new(&config.out_dir);
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            let relative = config.out_dir.trim_matches(|c| c == '/' || c == '\\');
            project_path.join(relative)
        }
    }

    fn dist_root(config: &ImageConfig, project_path: &Path) -> PathBuf {
        let out = Self::out_dir(config, project_path);
        if out.file_name().and_then(|name| name.to_str()) == Some("client") {
            match out.parent() {
                Some(parent) => parent.to_path_buf(),
                None => out,
            }
        } else {
            out
        }
    }

    fn out_dir_path(&self) -> PathBuf {
        Self::out_dir(&self.config, &self.project_path)
    }

    fn dist_root_path(&self) -> PathBuf {
        Self::dist_root(&self.config, &self.project_path)
    }

    fn default_quality(&self) -> u8 {
        if self.config.quality_allowlist.is_empty()
            || self.config.quality_allowlist.contains(&DEFAULT_IMAGE_QUALITY)
        {
            DEFAULT_IMAGE_QUALITY
        } else {
            *self.config.quality_allowlist.first().unwrap_or(&DEFAULT_IMAGE_QUALITY)
        }
    }

    fn all_configured_widths(config: &ImageConfig) -> Vec<u32> {
        let defaults = ImageConfig::default();
        let device = if config.device_sizes.is_empty() {
            defaults.device_sizes.as_slice()
        } else {
            config.device_sizes.as_slice()
        };
        let image = if config.image_sizes.is_empty() {
            defaults.image_sizes.as_slice()
        } else {
            config.image_sizes.as_slice()
        };

        let mut sizes: Vec<u32> = device
            .iter()
            .chain(image.iter())
            .copied()
            .filter(|&width| width > 0 && width <= MAX_OUTPUT_WIDTH)
            .collect();
        if sizes.is_empty() {
            sizes = defaults
                .device_sizes
                .iter()
                .chain(defaults.image_sizes.iter())
                .copied()
                .filter(|&width| width > 0 && width <= MAX_OUTPUT_WIDTH)
                .collect();
        }
        sizes.sort_unstable();
        sizes.dedup();
        sizes
    }

    fn nearest_configured_width(target: u32, sizes: &[u32]) -> u32 {
        sizes
            .iter()
            .copied()
            .find(|&size| size >= target)
            .or_else(|| sizes.last().copied())
            .unwrap_or(target)
    }

    fn fixed_layout_preoptimize_widths(width: u32, config: &ImageConfig) -> Vec<u32> {
        let sizes = Self::all_configured_widths(config);
        let mut widths = vec![
            Self::nearest_configured_width(width, &sizes),
            Self::nearest_configured_width(width.saturating_mul(2), &sizes),
        ];
        widths.sort_unstable();
        widths.dedup();
        widths
    }

    pub fn get_preload_links(&self) -> Vec<String> {
        let preload_images = self.preload_images.read().unwrap_or_else(PoisonError::into_inner);
        preload_images.iter().map(Self::format_preload_link).collect()
    }

    fn format_preload_link(img: &PreloadImage) -> String {
        let encoded_url = urlencoding::encode(&img.url);
        let ext = img.format.extension();
        let href =
            format!("/_rari/image?url={}&w={}&q={}&f={}", encoded_url, img.width, img.quality, ext);
        if img.srcset_widths.len() <= 1 {
            return format!(r#"<link rel="preload" as="image" href="{href}" />"#);
        }
        let imagesrcset = img
            .srcset_widths
            .iter()
            .map(|w| {
                format!("/_rari/image?url={}&w={w}&q={}&f={} {w}w", encoded_url, img.quality, ext)
            })
            .collect::<Vec<_>>()
            .join(", ");
        let imagesizes = img.sizes.as_deref().unwrap_or("100vw");
        format!(
            r#"<link rel="preload" as="image" href="{href}" imagesrcset="{imagesrcset}" imagesizes="{imagesizes}" />"#
        )
    }

    pub fn clear_preload_images(&self) {
        let mut preload_images =
            self.preload_images.write().unwrap_or_else(PoisonError::into_inner);
        preload_images.clear();
    }

    pub async fn preoptimize_local_images(&self) -> Result<usize, ImageError> {
        self.preoptimize_local_images_internal(false).await
    }

    pub async fn preoptimize_local_images_preview(&self) -> Result<usize, ImageError> {
        self.preoptimize_local_images_internal(true).await
    }

    async fn preoptimize_local_images_internal(&self, dry_run: bool) -> Result<usize, ImageError> {
        let mut total = 0usize;

        if !self.config.preoptimize_manifest.is_empty() {
            total += self.preoptimize_from_manifest(dry_run).await?;
        }

        if self.config.local_patterns.is_empty() {
            if total == 0 {
                tracing::debug!("No local_patterns configured, skipping local scan");
            }
            return Ok(total);
        }

        let source_map_urls = match self.collect_source_map_image_urls().await {
            Ok(urls) => urls,
            Err(error) => {
                tracing::warn!(
                    "Failed to collect static image source map URLs for pre-optimization: {error}; falling back to asset scan"
                );
                Vec::new()
            }
        };
        let mut image_paths = Vec::new();

        let public_root = self.project_path.join("public");
        image_paths.extend(self.scan_image_dir(&public_root, None).await?);

        if source_map_urls.is_empty() {
            let assets_dir = self.config.assets_dir.trim_matches('/').to_string();
            let assets_url_prefix = format!("/{assets_dir}");
            let assets_root = self.out_dir_path().join(&assets_dir);
            image_paths
                .extend(self.scan_image_dir(&assets_root, Some(assets_url_prefix.as_str())).await?);
        } else {
            image_paths.extend(source_map_urls);
        }

        if !self.config.preoptimize_manifest.is_empty() {
            let covered: HashSet<&str> = self
                .config
                .preoptimize_manifest
                .iter()
                .map(|variant| variant.src.as_str())
                .collect();
            image_paths.retain(|url| !covered.contains(url.as_str()));
        }

        if image_paths.is_empty() {
            if total == 0 {
                tracing::debug!("No local images found for pre-optimization");
            }
            return Ok(total);
        }

        image_paths.sort_unstable();
        image_paths.dedup();

        tracing::debug!("Found {} local images to scan", image_paths.len());
        for path in &image_paths {
            tracing::debug!("  - {}", path);
        }

        total += self.optimize_image_urls_internal(image_paths, dry_run).await?;
        Ok(total)
    }

    async fn scan_image_dir(
        &self,
        root_dir: &Path,
        forced_prefix: Option<&str>,
    ) -> Result<Vec<String>, ImageError> {
        let mut image_paths = Vec::new();

        match fs::try_exists(root_dir).await {
            Ok(false) => return Ok(image_paths),
            Err(e) => {
                tracing::warn!("Failed to check image scan directory {:?}: {}", root_dir, e);
                return Ok(image_paths);
            }
            Ok(true) => {}
        }

        tracing::debug!("Scanning image directory: {:?}", root_dir);

        let mut dirs_to_scan = vec![root_dir.to_path_buf()];

        while let Some(current_dir) = dirs_to_scan.pop() {
            let mut entries = match fs::read_dir(&current_dir).await {
                Ok(entries) => entries,
                Err(e) => {
                    tracing::warn!("Failed to read directory {:?}: {}", current_dir, e);
                    continue;
                }
            };

            loop {
                let entry = match entries.next_entry().await {
                    Ok(Some(entry)) => entry,
                    Ok(None) => break,
                    Err(e) => {
                        tracing::warn!(
                            "Failed to read directory entry in {:?}: {}",
                            current_dir,
                            e
                        );
                        break;
                    }
                };
                let path = entry.path();

                let file_type = match entry.file_type().await {
                    Ok(file_type) => file_type,
                    Err(e) => {
                        tracing::warn!("Failed to read file type for {:?}: {}", path, e);
                        continue;
                    }
                };

                if file_type.is_symlink() {
                    continue;
                }

                #[expect(
                    clippy::filetype_is_file,
                    reason = "We specifically want only regular files, not FIFOs, sockets, or devices"
                )]
                if file_type.is_dir() {
                    dirs_to_scan.push(path);
                } else if file_type.is_file() {
                    let extension = path.extension().and_then(|s| s.to_str()).unwrap_or("");

                    if !matches!(
                        extension.cow_to_lowercase().as_ref(),
                        "jpg" | "jpeg" | "png" | "webp" | "avif" | "gif"
                    ) {
                        continue;
                    }

                    let Ok(relative) = path.strip_prefix(root_dir) else {
                        continue;
                    };
                    let relative_url =
                        relative.to_string_lossy().cow_replace('\\', "/").into_owned();
                    let encoded_relative = encode_url_path_segments(&relative_url);
                    let url_path = match forced_prefix {
                        Some(prefix) => format!("{prefix}/{encoded_relative}"),
                        None => format!("/{encoded_relative}"),
                    };

                    if self.matches_local_patterns(&url_path) {
                        image_paths.push(url_path);
                    }
                }
            }
        }

        Ok(image_paths)
    }

    async fn preoptimize_from_manifest(&self, dry_run: bool) -> Result<usize, ImageError> {
        let formats = if self.config.formats.is_empty() {
            vec![ImageFormat::Avif]
        } else {
            self.config.formats.clone()
        };

        let default_quality = self.default_quality();

        let mut tasks = Vec::new();
        let mut preload_list = Vec::new();

        for variant in &self.config.preoptimize_manifest {
            if let Err(e) = self.validate_url(&variant.src) {
                tracing::debug!("Skipping {} - validation failed: {}", variant.src, e);
                continue;
            }

            let quality = variant.quality.unwrap_or(default_quality);

            if !self.config.quality_allowlist.is_empty()
                && !self.config.quality_allowlist.contains(&quality)
            {
                tracing::debug!(
                    "Skipping {} - quality {} not in allowlist {:?}",
                    variant.src,
                    quality,
                    self.config.quality_allowlist
                );
                continue;
            }

            let should_preload = variant.preload.unwrap_or(false);
            let declared_width = variant.width;

            let widths: Vec<u32> = if let Some(width) = declared_width {
                Self::fixed_layout_preoptimize_widths(width, &self.config)
            } else {
                Self::all_configured_widths(&self.config)
            };

            for &width in &widths {
                for &format in &formats {
                    tasks.push((variant.src.clone(), width, format, quality));
                }
            }

            if should_preload && !widths.is_empty() && !formats.is_empty() {
                let format = formats[0];
                if let Some(declared) = declared_width {
                    preload_list.push(PreloadImage {
                        url: variant.src.clone(),
                        width: widths[0],
                        srcset_widths: widths.clone(),
                        sizes: Some(format!("{declared}px")),
                        quality,
                        format,
                    });
                } else {
                    for &width in &widths {
                        preload_list.push(PreloadImage {
                            url: variant.src.clone(),
                            width,
                            srcset_widths: Vec::new(),
                            sizes: None,
                            quality,
                            format,
                        });
                    }
                }
            }
        }

        if tasks.is_empty() {
            tracing::debug!("No images to pre-optimize from manifest");
            return Ok(0);
        }

        if dry_run {
            tracing::info!("Starting local image pre-optimization preview (dry-run)...");
            tracing::info!("Using preoptimize manifest with {} image variants", tasks.len());
            tracing::info!("[DRY RUN] Would process {} image variants:", tasks.len());
            for (url, width, format, q) in &tasks {
                tracing::info!(
                    "  - {} (width={}, quality={}, ext={}, format={:?})",
                    url,
                    width,
                    q,
                    format.extension(),
                    format
                );
            }
            if !preload_list.is_empty() {
                tracing::info!(
                    "[DRY RUN] Would register {} images for preloading",
                    preload_list.len()
                );
            }
            return Ok(tasks.len());
        }

        if !preload_list.is_empty() {
            let mut preload_images =
                self.preload_images.write().unwrap_or_else(PoisonError::into_inner);
            preload_images.extend(preload_list);
            tracing::debug!("Registered {} images for preloading", preload_images.len());
        }

        tracing::debug!("Using preoptimize manifest with {} image variants", tasks.len());
        Ok(self.optimize_batch(tasks).await.optimized)
    }

    async fn optimize_image_urls_internal(
        &self,
        urls: Vec<String>,
        dry_run: bool,
    ) -> Result<usize, ImageError> {
        let sizes = Self::all_configured_widths(&self.config);

        let formats = if self.config.formats.is_empty() {
            vec![ImageFormat::Avif]
        } else {
            self.config.formats.clone()
        };

        let quality = self.default_quality();

        let mut tasks = Vec::new();
        for url in &urls {
            for &width in &sizes {
                for &format in &formats {
                    tasks.push((url.clone(), width, format, quality));
                }
            }
        }

        tracing::debug!("Generated {} optimization tasks", tasks.len());

        if dry_run {
            tracing::info!("Starting local image pre-optimization preview (dry-run)...");
            tracing::info!("Found {} local images to pre-optimize", urls.len());
            tracing::info!("Pre-optimizing for {} sizes: {:?}", sizes.len(), sizes);
            tracing::info!("Pre-optimizing with quality: {}", quality);
            tracing::info!("[DRY RUN] Would process {} image variants:", tasks.len());
            for (url, width, format, q) in &tasks {
                tracing::info!(
                    "  - {} (width={}, quality={}, ext={}, format={:?})",
                    url,
                    width,
                    q,
                    format.extension(),
                    format
                );
            }
            return Ok(tasks.len());
        }

        Ok(self.optimize_batch(tasks).await.optimized)
    }

    fn variant_params(url: &str, width: u32, format: ImageFormat, quality: u8) -> OptimizeParams {
        OptimizeParams {
            url: url.to_string(),
            w: Some(width),
            q: quality,
            f: Some(format.extension().to_string()),
            blur: None,
        }
    }

    async fn optimize_batch(&self, variants: Vec<Variant>) -> BatchCounts {
        let mut by_url: FxHashMap<String, Vec<Variant>> = FxHashMap::default();
        for variant in variants {
            by_url.entry(variant.0.clone()).or_default().push(variant);
        }

        let source_map = &SourceMapCell::new();
        let has_started = &AtomicBool::new(false);
        let counts = stream::iter(by_url)
            .map(|(url, variants)| async move {
                match self.prepare_source(&url, source_map).await {
                    Ok(source) => self.optimize_source(source, variants, has_started).await,
                    Err(error) => {
                        tracing::warn!("Failed to pre-optimize {url}: {error}");
                        BatchCounts { failed: variants.len(), ..BatchCounts::default() }
                    }
                }
            })
            .buffer_unordered(self.concurrency)
            .fold(BatchCounts::default(), |total, counts| async move { total.merge(&counts) })
            .await;

        if counts.failed > 0 {
            tracing::warn!("Pre-optimization completed with {} errors", counts.failed);
        }
        if counts.optimized > 0 {
            tracing::info!(
                "Pre-optimized {} image variants ({} already cached)",
                counts.optimized,
                counts.cached
            );
        } else {
            tracing::debug!("{} image variants are already cached", counts.cached);
        }
        counts
    }

    async fn optimize_source(
        &self,
        source: PreparedSource,
        variants: Vec<Variant>,
        has_started: &AtomicBool,
    ) -> BatchCounts {
        let source = &source;
        let is_freshly_loaded = source.loaded.initialized();
        stream::iter(variants)
            .map(|(url, width, format, quality)| async move {
                let params = Self::variant_params(&url, width, format, quality);
                if self.cached_version(&params, &source.version).await.is_some() {
                    if is_freshly_loaded {
                        self.publish_remote_version(&url, &source.version.hash).await;
                    }
                    return BatchCounts { cached: 1, ..BatchCounts::default() };
                }
                if !has_started.swap(true, Ordering::Relaxed) {
                    tracing::info!("Starting image pre-optimization...");
                }
                match self.optimize_with(params, Some(source)).await {
                    Ok((_, true, _)) => BatchCounts { cached: 1, ..BatchCounts::default() },
                    Ok((_, false, _)) => BatchCounts { optimized: 1, ..BatchCounts::default() },
                    Err(error) => {
                        tracing::warn!(
                            "Failed to pre-optimize {} (width={}, quality={}, ext={}, format={:?}): {}",
                            url,
                            width,
                            quality,
                            format.extension(),
                            format,
                            error
                        );
                        BatchCounts { failed: 1, ..BatchCounts::default() }
                    }
                }
            })
            .buffer_unordered(self.concurrency)
            .fold(BatchCounts::default(), |total, counts| async move { total.merge(&counts) })
            .await
    }

    async fn prepare_source(
        &self,
        url: &str,
        source_map: &SourceMapCell,
    ) -> Result<PreparedSource, ImageError> {
        if let Some(version) = self.known_source_version(url, source_map).await {
            return Ok(PreparedSource { version, loaded: OnceCell::new() });
        }
        let source = self.fetch_source(url).await?;
        Ok(PreparedSource {
            version: source.version.clone(),
            loaded: OnceCell::new_with(Some(source)),
        })
    }

    async fn fetch_source(&self, url: &str) -> Result<Source, ImageError> {
        self.validate_url(url)?;
        if url.starts_with('/') {
            let local = self.resolve_local_image(url, &SourceMapCell::new()).await?;
            let bytes = Self::read_image_bytes_capped(&local.path, "local file").await?;
            let version = SourceVersion::of(&bytes, local.is_build_output);
            return Ok(Source { bytes: Bytes::from(bytes), version });
        }

        let bytes = self.fetch_remote_image(url).await?;
        let version = SourceVersion::of(&bytes, false);
        Ok(Source { bytes: Bytes::from(bytes), version })
    }

    async fn publish_remote_version(&self, url: &str, hash: &str) {
        if url.starts_with('/') {
            return;
        }
        let key = self.remote_version_key(url);
        let remembered = self.cache.get_source_version(&key).await;
        if remembered.as_deref() == Some(hash)
            && self.cache.is_source_version_persisted(&key, hash).await
        {
            return;
        }
        if let Some(previous) = remembered.filter(|previous| previous != hash) {
            self.cache.put_source_version(&self.previous_version_key(url), &previous).await;
        }
        self.cache.put_source_version(&key, hash).await;
    }

    async fn previous_remote_version(&self, url: &str) -> Option<SourceVersion> {
        if url.starts_with('/') {
            return None;
        }
        let hash = self.cache.get_source_version(&self.previous_version_key(url)).await?;
        Some(SourceVersion { hash, is_build_output: false })
    }

    async fn last_good_variant(
        &self,
        params: &OptimizeParams,
    ) -> Option<(OptimizedImage, bool, SourceVersion)> {
        let version = self.previous_remote_version(&params.url).await?;
        let image = self.cached_version(params, &version).await?;
        Some((image, true, version))
    }

    async fn last_good_blur(&self, url: &str) -> Option<(String, SourceVersion)> {
        let version = self.previous_remote_version(url).await?;
        let data_url = self.cached_blur(url, &version.hash).await?;
        Some((data_url, version))
    }

    async fn known_source_version(
        &self,
        url: &str,
        source_map: &SourceMapCell,
    ) -> Option<SourceVersion> {
        if url.starts_with('/') {
            self.validate_url(url).ok()?;
            let local = self.resolve_local_image(url, source_map).await.ok()?;
            let hash = self.local_source_hash(&local.path).await?;
            Some(SourceVersion { hash, is_build_output: local.is_build_output })
        } else {
            let hash = self.cache.get_source_version(&self.remote_version_key(url)).await?;
            Some(SourceVersion { hash, is_build_output: false })
        }
    }

    pub fn minimum_cache_ttl(&self) -> u64 {
        self.config.minimum_cache_ttl
    }

    async fn local_source_hash(&self, path: &Path) -> Option<String> {
        let signal = ChangeSignal::read(&fs::metadata(path).await.ok()?);

        {
            let known = self.local_fingerprints.read().unwrap_or_else(PoisonError::into_inner);
            if let Some(entry) = known.get(path)
                && signal == Some(entry.signal)
            {
                return Some(entry.hash.clone());
            }
        }

        let bytes = Self::read_image_bytes_capped(path, "local file").await.ok()?;
        let hash = content_version(&bytes);
        if let Some(signal) = signal {
            self.local_fingerprints
                .write()
                .unwrap_or_else(PoisonError::into_inner)
                .insert(path.to_path_buf(), LocalFingerprint { signal, hash: hash.clone() });
        }
        Some(hash)
    }

    fn remote_version_key(&self, url: &str) -> String {
        format!("source:{}:{}", self.remote_scope, content_version(url.as_bytes()))
    }

    fn previous_version_key(&self, url: &str) -> String {
        format!("previous:{}:{}", self.remote_scope, content_version(url.as_bytes()))
    }

    async fn cached_version(
        &self,
        params: &OptimizeParams,
        version: &SourceVersion,
    ) -> Option<OptimizedImage> {
        self.cache.get(&Self::generate_cache_key(params, &version.hash)).await
    }

    async fn cached_variant(
        &self,
        params: &OptimizeParams,
        prepared: Option<&PreparedSource>,
    ) -> Option<(OptimizedImage, SourceVersion)> {
        let version = match prepared {
            Some(source) => source.version.clone(),
            None => self.known_source_version(&params.url, &SourceMapCell::new()).await?,
        };
        let image = self.cached_version(params, &version).await?;
        Some((image, version))
    }

    fn matches_local_patterns(&self, path: &str) -> bool {
        if self.config.local_patterns.is_empty() {
            return false;
        }

        for pattern in &self.config.local_patterns {
            if Self::matches_local_pattern(path, pattern) {
                return true;
            }
        }

        false
    }

    pub async fn optimize(
        &self,
        params: OptimizeParams,
    ) -> Result<(OptimizedImage, bool, SourceVersion), ImageError> {
        self.optimize_with(params, None).await
    }

    async fn optimize_with(
        &self,
        params: OptimizeParams,
        prepared: Option<&PreparedSource>,
    ) -> Result<(OptimizedImage, bool, SourceVersion), ImageError> {
        if let Some(w) = params.w
            && w > MAX_OUTPUT_WIDTH
        {
            return Err(ImageError::InvalidParams(format!(
                "Width {w} exceeds maximum allowed ({MAX_OUTPUT_WIDTH})"
            )));
        }

        if !self.config.quality_allowlist.is_empty()
            && !self.config.quality_allowlist.contains(&params.q)
            && !Self::is_blur_placeholder_request(&params)
        {
            return Err(ImageError::InvalidParams(format!(
                "Quality {} not in allowlist",
                params.q
            )));
        }

        if let Some((cached, version)) = self.cached_variant(&params, prepared).await {
            return Ok((cached, true, version));
        }

        let _permit = self.processing_semaphore.acquire().await.map_err(|e| {
            ImageError::ProcessingError(format!("Failed to acquire processing permit: {e}"))
        })?;

        if let Some((cached, version)) = self.cached_variant(&params, prepared).await {
            return Ok((cached, true, version));
        }

        let fetched = match prepared {
            Some(source) => {
                source.loaded.get_or_try_init(|| self.fetch_source(&params.url)).await.cloned()
            }
            None => self.fetch_source(&params.url).await,
        };
        let Source { bytes, version } = match fetched {
            Ok(source) => source,
            Err(error) => return self.last_good_variant(&params).await.ok_or(error),
        };
        if let Some(cached) = self.cached_version(&params, &version).await {
            self.publish_remote_version(&params.url, &version.hash).await;
            return Ok((cached, true, version));
        }
        let cache_key = Self::generate_cache_key(&params, &version.hash);

        let params_clone = params.clone();
        let config_clone = self.config.clone();
        let optimized = task::spawn_blocking(move || {
            Self::process_image_blocking(&bytes, &params_clone, &config_clone)
        })
        .await
        .map_err(|e| ImageError::ProcessingError(format!("Image processing task failed: {e}")))??;

        self.cache.put(cache_key, &optimized).await;
        self.publish_remote_version(&params.url, &version.hash).await;

        Ok((optimized, false, version))
    }

    pub async fn is_cached(&self, params: &OptimizeParams) -> bool {
        self.cached_variant(params, None).await.is_some()
    }

    pub async fn get_blur_data_url(&self, url: &str) -> Option<(String, SourceVersion)> {
        let version = self.known_source_version(url, &SourceMapCell::new()).await?;
        let data_url = self.cached_blur(url, &version.hash).await?;
        Some((data_url, version))
    }

    async fn cached_blur(&self, url: &str, version: &str) -> Option<String> {
        let cached = self.cache.get(&Self::blur_cache_key(url, version)).await?;
        String::from_utf8(cached.data).ok()
    }

    pub async fn ensure_blur_data_url(
        &self,
        url: &str,
    ) -> Result<(String, SourceVersion), ImageError> {
        if let Some(existing) = self.get_blur_data_url(url).await {
            return Ok(existing);
        }

        let _permit = self.processing_semaphore.acquire().await.map_err(|e| {
            ImageError::ProcessingError(format!("Failed to acquire processing permit: {e}"))
        })?;

        if let Some(existing) = self.get_blur_data_url(url).await {
            return Ok(existing);
        }

        let Source { bytes, version } = match self.fetch_source(url).await {
            Ok(source) => source,
            Err(error) => return self.last_good_blur(url).await.ok_or(error),
        };
        let data_url = self.cache_blur_data_url_from_source(url, &version.hash, bytes).await?;
        Ok((data_url, version))
    }

    pub fn blur_placeholder_params(url: impl Into<String>) -> OptimizeParams {
        OptimizeParams {
            url: url.into(),
            w: Some(BLUR_PLACEHOLDER_WIDTH),
            q: BLUR_PLACEHOLDER_QUALITY,
            f: Some("jpeg".to_string()),
            blur: None,
        }
    }

    fn is_blur_placeholder_request(params: &OptimizeParams) -> bool {
        params.w == Some(BLUR_PLACEHOLDER_WIDTH)
            && params.q == BLUR_PLACEHOLDER_QUALITY
            && params.f.as_deref() == Some("jpeg")
    }

    fn blur_cache_key(url: &str, version: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"blur:");
        hasher.update(url.as_bytes());
        Self::hash_version(&mut hasher, version);
        format!("blur-{}", hex::encode(hasher.finalize()))
    }

    async fn cache_blur_data_url_from_source(
        &self,
        url: &str,
        version: &str,
        source: Bytes,
    ) -> Result<String, ImageError> {
        if let Some(existing) = self.cached_blur(url, version).await {
            self.publish_remote_version(url, version).await;
            return Ok(existing);
        }

        let data_url =
            task::spawn_blocking(move || Self::generate_blur_data_url(&source)).await.map_err(
                |e| ImageError::ProcessingError(format!("Blur generation task failed: {e}")),
            )??;

        self.cache
            .put(
                Self::blur_cache_key(url, version),
                &OptimizedImage {
                    data: data_url.as_bytes().to_vec(),
                    width: BLUR_PLACEHOLDER_WIDTH,
                    height: 1,
                    format: ImageFormat::Jpeg,
                },
            )
            .await;
        self.publish_remote_version(url, version).await;

        Ok(data_url)
    }

    fn generate_blur_data_url(source: &[u8]) -> Result<String, ImageError> {
        use base64::{Engine as _, engine::general_purpose::STANDARD};

        let img = image::load_from_memory(source)
            .map_err(|e| ImageError::ProcessingError(format!("Failed to decode image: {e}")))?;

        if img.width() > MAX_OUTPUT_WIDTH * 2 || img.height() > MAX_OUTPUT_HEIGHT * 2 {
            return Err(ImageError::InvalidParams(format!(
                "Source image too large: {}x{} (max {}x{})",
                img.width(),
                img.height(),
                MAX_OUTPUT_WIDTH * 2,
                MAX_OUTPUT_HEIGHT * 2
            )));
        }

        let tiny = if img.width() > BLUR_PLACEHOLDER_WIDTH {
            img.resize(BLUR_PLACEHOLDER_WIDTH, u32::MAX, FilterType::Triangle)
        } else {
            img
        };
        let jpeg = Self::encode_jpeg(&tiny, BLUR_PLACEHOLDER_QUALITY)?;
        Ok(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)))
    }

    fn hash_version(hasher: &mut Sha256, version: &str) {
        for part in [ENCODER_VERSION, version] {
            hasher.update(b"\0");
            hasher.update(part.as_bytes());
        }
    }

    fn generate_cache_key(params: &OptimizeParams, version: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(params.url.as_bytes());
        hasher.update(params.w.unwrap_or(0).to_le_bytes());
        hasher.update([params.q]);

        let format_str = params.f.as_deref().unwrap_or("avif");
        hasher.update(format_str.as_bytes());
        Self::hash_version(&mut hasher, version);

        hex::encode(hasher.finalize())
    }

    fn validate_url(&self, url_str: &str) -> Result<(), ImageError> {
        if url_str.starts_with('/') {
            if self.config.local_patterns.is_empty() {
                return Err(ImageError::UnauthorizedDomain(format!(
                    "Local path not allowed: {url_str}. Configure localPatterns in your image config to allow local paths."
                )));
            }

            let mut allowed = false;
            for pattern in &self.config.local_patterns {
                if Self::matches_local_pattern(url_str, pattern) {
                    allowed = true;
                    break;
                }
            }
            if !allowed {
                return Err(ImageError::UnauthorizedDomain(format!(
                    "Local path not allowed: {url_str}. Configure localPatterns in your image config to allow local paths."
                )));
            }
            return Ok(());
        }

        self.validate_remote_url(url_str).map(|_| ())
    }

    fn matches_local_pattern(path: &str, pattern: &LocalPattern) -> bool {
        if !Self::pathname_matches(path, &pattern.pathname) {
            return false;
        }

        if let Some(ref search) = pattern.search {
            if let Some(query_start) = path.find('?') {
                let query = &path[query_start..];
                if query != search {
                    return false;
                }
            } else if !search.is_empty() {
                return false;
            }
        }

        true
    }

    fn pathname_matches(path: &str, pattern: &str) -> bool {
        let path_without_query = if let Some(idx) = path.find('?') { &path[..idx] } else { path };

        if let Some(prefix) = pattern.strip_suffix("/**") {
            path_without_query == prefix
                || (path_without_query.starts_with(prefix)
                    && path_without_query.as_bytes().get(prefix.len()) == Some(&b'/'))
        } else if pattern.contains('*') {
            Self::glob_match(path_without_query, pattern)
        } else {
            path_without_query == pattern
        }
    }

    fn glob_match(text: &str, pattern: &str) -> bool {
        let pattern_parts: Vec<&str> = pattern.split('*').collect();
        if pattern_parts.len() == 1 {
            return text == pattern;
        }

        let mut pos = 0;
        for (i, part) in pattern_parts.iter().enumerate() {
            if i == 0 {
                if !text.starts_with(part) {
                    return false;
                }
                pos = part.len();
            } else if i == pattern_parts.len() - 1 {
                if !text[pos..].ends_with(part) {
                    return false;
                }
            } else if let Some(idx) = text[pos..].find(part) {
                pos += idx + part.len();
            } else {
                return false;
            }
        }
        true
    }

    fn matches_pattern(url: &Url, pattern: &RemotePattern) -> bool {
        if let Some(ref protocol) = pattern.protocol
            && url.scheme() != protocol
        {
            return false;
        }

        if let Some(host) = url.host_str() {
            if !Self::hostname_matches(host, &pattern.hostname) {
                return false;
            }
        } else {
            return false;
        }

        if let Some(ref port) = pattern.port
            && url.port().map(|p| p.to_string()) != Some(port.clone())
        {
            return false;
        }

        if let Some(ref pathname) = pattern.pathname
            && !Self::pathname_matches(url.path(), pathname)
        {
            return false;
        }

        if let Some(ref search) = pattern.search {
            if let Some(query) = url.query() {
                let full_query = format!("?{query}");
                if &full_query != search {
                    return false;
                }
            } else if !search.is_empty() {
                return false;
            }
        }

        true
    }

    fn hostname_matches(host: &str, pattern: &str) -> bool {
        if let Some(domain) = pattern.strip_prefix("*.") {
            host.ends_with(domain) || host == &domain[1..]
        } else {
            host == pattern
        }
    }

    fn validate_remote_url(&self, url: &str) -> Result<Url, ImageError> {
        let parsed = Url::parse(url)
            .map_err(|e| ImageError::InvalidUrl(format!("Invalid URL '{url}': {e}")))?;

        match parsed.scheme() {
            "http" | "https" => {}
            other => {
                return Err(ImageError::InvalidUrl(format!("Unsupported URL scheme '{other}'")));
            }
        }

        let host = parsed
            .host_str()
            .ok_or_else(|| ImageError::InvalidUrl(format!("URL '{url}' is missing a host")))?;

        let host_lower = host.cow_to_ascii_lowercase();

        if host_lower == "localhost"
            || host_lower == "127.0.0.1"
            || host_lower == "::1"
            || host_lower == "0.0.0.0"
            || host_lower.starts_with("127.")
        {
            return Err(ImageError::UnauthorizedDomain(format!(
                "Loopback host '{host}' is not allowed"
            )));
        }

        if let Some(host_enum) = parsed.host() {
            match host_enum {
                url::Host::Ipv4(ip) => {
                    let octets = ip.octets();
                    if octets[0] == 10
                        || octets[0] == 127
                        || (octets[0] == 172 && (octets[1] >= 16 && octets[1] <= 31))
                        || (octets[0] == 192 && octets[1] == 168)
                        || (octets[0] == 169 && octets[1] == 254)
                        || (octets[0] == 100 && (octets[1] >= 64 && octets[1] <= 127))
                        || octets[0] == 0
                    {
                        return Err(ImageError::UnauthorizedDomain(format!(
                            "Private or reserved IP address '{host}' is not allowed"
                        )));
                    }
                }
                url::Host::Ipv6(ip) => {
                    let segments = ip.segments();

                    let is_private_ipv4 = |octets: [u8; 4]| -> bool {
                        octets[0] == 10
                            || octets[0] == 127
                            || (octets[0] == 172 && (octets[1] >= 16 && octets[1] <= 31))
                            || (octets[0] == 192 && octets[1] == 168)
                            || (octets[0] == 169 && octets[1] == 254)
                            || (octets[0] == 100 && (octets[1] >= 64 && octets[1] <= 127))
                            || octets[0] == 0
                    };

                    if let Some(ipv4) = ip.to_ipv4_mapped() {
                        let octets = ipv4.octets();
                        if is_private_ipv4(octets) {
                            return Err(ImageError::UnauthorizedDomain(format!(
                                "Private or reserved IPv6 address '{host}' is not allowed"
                            )));
                        }
                    } else if segments[0] == 0x2002 {
                        let octets = [
                            (segments[1] >> 8) as u8,
                            (segments[1] & 0xff) as u8,
                            (segments[2] >> 8) as u8,
                            (segments[2] & 0xff) as u8,
                        ];
                        if is_private_ipv4(octets) {
                            return Err(ImageError::UnauthorizedDomain(format!(
                                "Private or reserved IPv6 address '{host}' is not allowed"
                            )));
                        }
                    } else if segments[0] == 0x2001 && segments[1] == 0x0000 {
                        let server_octets = [
                            (segments[2] >> 8) as u8,
                            (segments[2] & 0xff) as u8,
                            (segments[3] >> 8) as u8,
                            (segments[3] & 0xff) as u8,
                        ];
                        if is_private_ipv4(server_octets) {
                            return Err(ImageError::UnauthorizedDomain(format!(
                                "Private or reserved IPv6 address '{host}' is not allowed"
                            )));
                        }

                        let client_octets = [
                            utils::u16_to_u8((segments[6] >> 8) ^ 0xff),
                            utils::u16_to_u8((segments[6] & 0xff) ^ 0xff),
                            utils::u16_to_u8((segments[7] >> 8) ^ 0xff),
                            utils::u16_to_u8((segments[7] & 0xff) ^ 0xff),
                        ];
                        if is_private_ipv4(client_octets) {
                            return Err(ImageError::UnauthorizedDomain(format!(
                                "Private or reserved IPv6 address '{host}' is not allowed"
                            )));
                        }
                    } else if ip.is_loopback()
                        || (segments[0] & 0xfe00) == 0xfc00
                        || (segments[0] & 0xffc0) == 0xfe80
                    {
                        return Err(ImageError::UnauthorizedDomain(format!(
                            "Private or reserved IPv6 address '{host}' is not allowed"
                        )));
                    }
                }
                url::Host::Domain(domain) => {
                    let domain_lower = domain.cow_to_ascii_lowercase();
                    if domain_lower.ends_with(".local")
                        || domain_lower.ends_with(".internal")
                        || domain_lower.ends_with(".localhost")
                        || domain_lower == "metadata.google.internal"
                    {
                        return Err(ImageError::UnauthorizedDomain(format!(
                            "Internal domain '{host}' is not allowed"
                        )));
                    }
                }
            }
        }

        if self.config.remote_patterns.is_empty() {
            return Err(ImageError::UnauthorizedDomain(format!(
                "No remote image domains are configured; rejecting host '{host}'"
            )));
        }

        let mut allowed = false;
        for pattern in &self.config.remote_patterns {
            if Self::matches_pattern(&parsed, pattern) {
                allowed = true;
                break;
            }
        }

        if !allowed {
            return Err(ImageError::UnauthorizedDomain(format!(
                "Host '{host}' is not allowed for remote images"
            )));
        }

        Ok(parsed)
    }

    async fn make_validated_request(&self, url: &str) -> Result<reqwest::Response, ImageError> {
        let validated_url = self.validate_remote_url(url)?;
        self.http_client
            .get(validated_url)
            .send()
            .await
            .map_err(|e| ImageError::FetchError(e.to_string()))
    }

    async fn read_file_bytes_capped(
        path: &Path,
        max_size: usize,
        context: &str,
    ) -> Result<Vec<u8>, ImageError> {
        let metadata = fs::metadata(path).await.map_err(|e| {
            ImageError::FetchError(format!("Failed to stat {context} {}: {e}", path.display()))
        })?;
        if !metadata.is_file() {
            return Err(ImageError::FetchError(format!(
                "Refusing to read non-regular {context} {}",
                path.display()
            )));
        }

        let file = fs::File::open(path).await.map_err(|e| {
            ImageError::FetchError(format!("Failed to read {context} {}: {e}", path.display()))
        })?;
        let mut bytes = Vec::new();
        file.take(max_size as u64 + 1).read_to_end(&mut bytes).await.map_err(|e| {
            ImageError::FetchError(format!("Failed to read {context} {}: {e}", path.display()))
        })?;

        if bytes.len() > max_size {
            return Err(ImageError::InvalidParams(format!(
                "Image too large: at least {} bytes (max {max_size} bytes)",
                bytes.len(),
            )));
        }

        Ok(bytes)
    }

    async fn read_image_bytes_capped(path: &Path, context: &str) -> Result<Vec<u8>, ImageError> {
        Self::read_file_bytes_capped(path, MAX_SOURCE_IMAGE_SIZE, context).await
    }

    async fn load_static_image_source_map(&self) -> Result<Option<SourceMap>, ImageError> {
        let map_path =
            match validate_safe_path(&self.dist_root_path(), "server/static-image-sources.json")
                .await
            {
                Ok(path) => path,
                Err(RariError::NotFound(_, _)) => return Ok(None),
                Err(e) => {
                    return Err(ImageError::FetchError(format!(
                        "Failed to resolve static image source map: {}",
                        e.message()
                    )));
                }
            };

        let map_bytes = match Self::read_file_bytes_capped(
            &map_path,
            MAX_STATIC_IMAGE_SOURCE_MAP_SIZE,
            "static image source map",
        )
        .await
        {
            Ok(bytes) => bytes,
            Err(ImageError::InvalidParams(_)) => {
                return Err(ImageError::FetchError(format!(
                    "static image source map too large (max {MAX_STATIC_IMAGE_SOURCE_MAP_SIZE} bytes)"
                )));
            }
            Err(error) => return Err(error),
        };
        let map: SourceMap = serde_json::from_slice(&map_bytes).map_err(|e| {
            ImageError::FetchError(format!("Failed to parse static image source map: {e}"))
        })?;

        Ok(Some(map))
    }

    async fn collect_source_map_image_urls(&self) -> Result<Vec<String>, ImageError> {
        let Some(map) = self.load_static_image_source_map().await? else {
            return Ok(Vec::new());
        };

        let mut urls = Vec::new();
        for url in map.keys() {
            if self.matches_local_patterns(url) {
                urls.push(url.clone());
            }
        }

        if !urls.is_empty() {
            tracing::debug!(
                "Falling back to {} URLs from static image source map for pre-optimization",
                urls.len()
            );
        }

        Ok(urls)
    }

    async fn resolve_local_image_under_root(
        url: &str,
        root: &Path,
        root_label: &str,
    ) -> Result<Option<PathBuf>, ImageError> {
        match validate_safe_path(root, url).await {
            Ok(path) => Ok(Some(path)),
            Err(RariError::NotFound(_, _)) => Ok(None),
            Err(RariError::BadRequest(message, _)) => Err(ImageError::InvalidUrl(format!(
                "Path traversal detected for {root_label}: {message}"
            ))),
            Err(e) => Err(ImageError::FetchError(format!(
                "Failed to resolve local image under {root_label}: {}",
                e.message()
            ))),
        }
    }

    async fn resolve_mapped_static_image(
        &self,
        url: &str,
        source_map: &SourceMapCell,
    ) -> Result<Option<PathBuf>, ImageError> {
        let map = source_map.get_or_try_init(|| self.load_static_image_source_map()).await?;
        let Some(map) = map else {
            return Ok(None);
        };

        let Some(source_value) = map.get(url) else {
            return Ok(None);
        };
        let Some(source_path) = source_value.as_str() else {
            return Ok(None);
        };

        let path = PathBuf::from(source_path);
        if !path.is_absolute() {
            return Ok(None);
        }

        let canonical_project = fs::canonicalize(&self.project_path).await.map_err(|e| {
            ImageError::FetchError(format!("Failed to canonicalize project directory: {e}"))
        })?;
        let canonical_candidate = match fs::canonicalize(&path).await {
            Ok(path) => path,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => {
                return Err(ImageError::FetchError(format!(
                    "Failed to canonicalize mapped static image {}: {}",
                    path.display(),
                    e
                )));
            }
        };
        let Ok(relative) = canonical_candidate.strip_prefix(&canonical_project) else {
            return Err(ImageError::InvalidUrl(
                "Path traversal detected: mapped static image escapes project directory"
                    .to_string(),
            ));
        };
        let relative = relative.to_string_lossy();

        match validate_safe_path(&self.project_path, relative.as_ref()).await {
            Ok(path) => Ok(Some(path)),
            Err(RariError::NotFound(_, _)) => Ok(None),
            Err(RariError::BadRequest(message, _)) => Err(ImageError::InvalidUrl(format!(
                "Path traversal detected: mapped static image escapes project directory ({message})"
            ))),
            Err(e) => Err(ImageError::FetchError(format!(
                "Failed to resolve mapped static image: {}",
                e.message()
            ))),
        }
    }

    async fn is_emitted_asset(&self, pathname: &str) -> bool {
        self.emitted_assets
            .get_or_try_init(|| self.load_static_image_source_map())
            .await
            .is_ok_and(|map| map.as_ref().is_some_and(|map| map.contains_key(pathname)))
    }

    async fn resolve_local_image(
        &self,
        url: &str,
        source_map: &SourceMapCell,
    ) -> Result<LocalImage, ImageError> {
        let source_file = |path| LocalImage { path, is_build_output: false };
        let pathname = url.split_once('?').map_or(url, |(path, _)| path);
        let fs_pathname = decode_url_path_segments(pathname);

        let public_root = self.project_path.join("public");
        if let Some(path) =
            Self::resolve_local_image_under_root(&fs_pathname, &public_root, "public").await?
        {
            return Ok(source_file(path));
        }

        let assets_dir = self.config.assets_dir.trim_matches('/');
        let assets_prefix = format!("/{assets_dir}");
        if (fs_pathname == assets_prefix || fs_pathname.starts_with(&format!("{assets_prefix}/")))
            && let Some(path) =
                Self::resolve_local_image_under_root(&fs_pathname, &self.out_dir_path(), "dist")
                    .await?
        {
            let is_build_output = self.is_emitted_asset(pathname).await;
            return Ok(LocalImage { path, is_build_output });
        }

        if let Some(relative) = fs_pathname.strip_prefix("/src/")
            && let Some(path) = Self::resolve_local_image_under_root(
                relative,
                &self.project_path.join("src"),
                "src",
            )
            .await?
        {
            return Ok(source_file(path));
        }

        if let Some(path) = self.resolve_mapped_static_image(pathname, source_map).await? {
            return Ok(source_file(path));
        }

        Err(ImageError::FetchError(format!(
            "Local image not found for {url}. Checked public/, dist/, src/, and static import source map."
        )))
    }

    async fn fetch_remote_image(&self, url: &str) -> Result<Vec<u8>, ImageError> {
        let mut current_url = url.to_string();
        let mut redirect_count = 0;

        let redact_url = |value: &str| {
            Url::parse(value)
                .map(|u| {
                    let host = u.host_str().unwrap_or("");
                    match u.port() {
                        Some(port) => {
                            format!("{}://{}:{}{}", u.scheme(), host, port, u.path())
                        }
                        None => format!("{}://{}{}", u.scheme(), host, u.path()),
                    }
                })
                .unwrap_or_else(|_| "<invalid url>".to_string())
        };

        loop {
            let response = self.make_validated_request(&current_url).await?;

            if response.status().is_redirection() {
                if redirect_count >= self.config.max_redirects {
                    return Err(ImageError::FetchError(format!(
                        "Too many redirects (max {})",
                        self.config.max_redirects
                    )));
                }

                let location =
                    response.headers().get(LOCATION).and_then(|v| v.to_str().ok()).ok_or_else(
                        || ImageError::FetchError("Redirect without Location header".to_string()),
                    )?;

                let redirect_url = if location.starts_with("http://")
                    || location.starts_with("https://")
                {
                    location.to_string()
                } else {
                    let base = Url::parse(&current_url)
                        .map_err(|e| ImageError::InvalidUrl(format!("Invalid base URL: {e}")))?;
                    base.join(location)
                        .map_err(|e| ImageError::InvalidUrl(format!("Invalid redirect URL: {e}")))?
                        .to_string()
                };

                tracing::debug!(
                    "Following validated redirect: {} -> {}",
                    redact_url(&current_url),
                    redact_url(&redirect_url)
                );
                current_url = redirect_url;
                redirect_count += 1;
                continue;
            }

            if !response.status().is_success() {
                return Err(ImageError::FetchError(format!(
                    "HTTP {}: {}",
                    response.status(),
                    redact_url(&current_url)
                )));
            }

            if let Some(content_length) = response.content_length()
                && utils::u64_to_usize(content_length) > MAX_SOURCE_IMAGE_SIZE
            {
                return Err(ImageError::InvalidParams(format!(
                    "Image too large: {content_length} bytes (max {MAX_SOURCE_IMAGE_SIZE} bytes)"
                )));
            }

            let mut bytes = if let Some(content_length) = response.content_length() {
                let capacity = utils::u64_to_usize(content_length).min(MAX_SOURCE_IMAGE_SIZE);
                Vec::with_capacity(capacity)
            } else {
                Vec::new()
            };
            let mut stream = response.bytes_stream();

            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(|e| ImageError::FetchError(e.to_string()))?;
                if bytes.len() + chunk.len() > MAX_SOURCE_IMAGE_SIZE {
                    return Err(ImageError::InvalidParams(format!(
                        "Image too large (max {MAX_SOURCE_IMAGE_SIZE} bytes)"
                    )));
                }
                bytes.extend_from_slice(&chunk);
            }

            return Ok(bytes);
        }
    }

    fn determine_format_from_param(format_str: Option<&str>) -> ImageFormat {
        match format_str {
            Some("webp") => ImageFormat::WebP,
            Some("jpeg" | "jpg") => ImageFormat::Jpeg,
            Some("png") => ImageFormat::Png,
            _ => ImageFormat::Avif,
        }
    }

    fn process_image_blocking(
        source: &[u8],
        params: &OptimizeParams,
        _config: &ImageConfig,
    ) -> Result<OptimizedImage, ImageError> {
        let img = image::load_from_memory(source)
            .map_err(|e| ImageError::ProcessingError(format!("Failed to decode image: {e}")))?;

        if img.width() > MAX_OUTPUT_WIDTH * 2 || img.height() > MAX_OUTPUT_HEIGHT * 2 {
            return Err(ImageError::InvalidParams(format!(
                "Source image too large: {}x{} (max {}x{})",
                img.width(),
                img.height(),
                MAX_OUTPUT_WIDTH * 2,
                MAX_OUTPUT_HEIGHT * 2
            )));
        }

        let processed = if let Some(width) = params.w {
            let target_width = width.min(MAX_OUTPUT_WIDTH);
            if target_width < img.width() {
                img.resize(target_width, u32::MAX, FilterType::Lanczos3)
            } else {
                img
            }
        } else if img.width() > MAX_OUTPUT_WIDTH || img.height() > MAX_OUTPUT_HEIGHT {
            let scale = (utils::u32_to_f32(MAX_OUTPUT_WIDTH) / utils::u32_to_f32(img.width()))
                .min(utils::u32_to_f32(MAX_OUTPUT_HEIGHT) / utils::u32_to_f32(img.height()));
            let new_width = utils::f32_to_u32(utils::u32_to_f32(img.width()) * scale);
            img.resize(new_width, u32::MAX, FilterType::Lanczos3)
        } else {
            img
        };

        let format = Self::determine_format_from_param(params.f.as_deref());

        let data = match format {
            ImageFormat::Avif => Self::encode_avif(&processed, params.q)?,
            ImageFormat::WebP => Self::encode_webp(&processed, params.q)?,
            ImageFormat::Jpeg => Self::encode_jpeg(&processed, params.q)?,
            ImageFormat::Png => Self::encode_png(&processed)?,
            ImageFormat::Gif => {
                return Err(ImageError::ProcessingError("GIF encoding not supported".to_string()));
            }
        };

        Ok(OptimizedImage { data, format, width: processed.width(), height: processed.height() })
    }

    fn encode_avif(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, ImageError> {
        use std::io::Cursor;

        use image::codecs::avif::AvifEncoder;

        let mut buffer = Vec::new();
        let mut cursor = Cursor::new(&mut buffer);

        let encoder =
            AvifEncoder::new_with_speed_quality(&mut cursor, AVIF_ENCODING_SPEED, quality);
        img.write_with_encoder(encoder)
            .map_err(|e| ImageError::ProcessingError(format!("AVIF encoding failed: {e}")))?;

        Ok(buffer)
    }

    fn encode_webp(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, ImageError> {
        let mut buffer = Vec::new();
        let encoder = webp::Encoder::from_image(img)
            .map_err(|e| ImageError::ProcessingError(format!("WebP encoding failed: {e}")))?;

        let encoded = encoder.encode(f32::from(quality));
        buffer.extend_from_slice(&encoded);

        Ok(buffer)
    }

    fn encode_jpeg(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, ImageError> {
        use std::io::Cursor;

        use image::codecs::jpeg::JpegEncoder;

        let mut buffer = Vec::new();
        let mut cursor = Cursor::new(&mut buffer);

        let encoder = JpegEncoder::new_with_quality(&mut cursor, quality);
        img.write_with_encoder(encoder)
            .map_err(|e| ImageError::ProcessingError(format!("JPEG encoding failed: {e}")))?;

        Ok(buffer)
    }

    fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, ImageError> {
        use std::io::Cursor;

        use image::codecs::png::PngEncoder;

        let mut buffer = Vec::new();
        let mut cursor = Cursor::new(&mut buffer);

        let encoder = PngEncoder::new(&mut cursor);
        img.write_with_encoder(encoder)
            .map_err(|e| ImageError::ProcessingError(format!("PNG encoding failed: {e}")))?;

        Ok(buffer)
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{
        env, fs,
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    use tokio::time;

    use super::*;
    use crate::server::image::config::{ImageVariant, LocalPattern};

    static TEST_ID: AtomicU64 = AtomicU64::new(0);

    fn test_project(name: &str) -> PathBuf {
        let id = TEST_ID.fetch_add(1, Ordering::Relaxed);
        let dir = env::temp_dir()
            .join(format!("rari-image-optimizer-{name}-{id}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create test project");
        dir
    }

    fn tiny_png() -> Vec<u8> {
        vec![
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0xc9, 0xfe, 0x92,
            0xef, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ]
    }

    #[test]
    fn generate_blur_data_url_from_png() {
        let data_url = ImageOptimizer::generate_blur_data_url(&tiny_png()).expect("blur");
        assert!(data_url.starts_with("data:image/jpeg;base64,"));
        assert!(data_url.len() > "data:image/jpeg;base64,".len());
    }

    #[test]
    fn blur_placeholder_request_bypasses_quality_allowlist() {
        let params = ImageOptimizer::blur_placeholder_params("/assets/hero.jpg");
        assert!(ImageOptimizer::is_blur_placeholder_request(&params));
        assert!(!ImageOptimizer::is_blur_placeholder_request(&OptimizeParams {
            url: "/assets/hero.jpg".to_string(),
            w: Some(600),
            q: BLUR_PLACEHOLDER_QUALITY,
            f: Some("jpeg".to_string()),
            blur: None,
        }));
    }

    fn assets_config() -> ImageConfig {
        ImageConfig {
            local_patterns: vec![LocalPattern { pathname: "/assets/**".to_string(), search: None }],
            formats: vec![ImageFormat::Png],
            quality_allowlist: vec![75],
            ..ImageConfig::default()
        }
    }

    fn expected_scan_variant_count(config: &ImageConfig, url_count: usize) -> usize {
        let format_count = if config.formats.is_empty() { 1 } else { config.formats.len() };
        url_count * ImageOptimizer::all_configured_widths(config).len() * format_count
    }

    #[test]
    fn fixed_layout_preoptimize_includes_1x_and_2x_snapped_widths() {
        let config = ImageConfig {
            device_sizes: vec![640, 750, 828, 1080, 1200, 1920],
            image_sizes: vec![16, 32, 48, 64, 96, 128, 256, 384, 400, 600],
            ..ImageConfig::default()
        };
        assert_eq!(
            ImageOptimizer::fixed_layout_preoptimize_widths(1200, &config),
            vec![1200, 1920]
        );
        assert_eq!(ImageOptimizer::fixed_layout_preoptimize_widths(400, &config), vec![400, 828]);
    }

    #[test]
    fn all_configured_widths_drops_sizes_above_output_cap() {
        let config = ImageConfig {
            device_sizes: vec![640, 1200, 4096],
            image_sizes: vec![16, 384],
            ..ImageConfig::default()
        };
        assert_eq!(ImageOptimizer::all_configured_widths(&config), vec![16, 384, 640, 1200]);
    }

    #[test]
    fn all_configured_widths_fills_empty_list_from_defaults() {
        let config = ImageConfig {
            device_sizes: vec![640, 1200],
            image_sizes: vec![],
            ..ImageConfig::default()
        };
        let widths = ImageOptimizer::all_configured_widths(&config);
        assert!(widths.contains(&640));
        assert!(widths.contains(&1200));
        assert!(widths.contains(&16));
        assert!(widths.contains(&384));
        assert!(!widths.contains(&750));

        let both_empty =
            ImageConfig { device_sizes: vec![], image_sizes: vec![], ..ImageConfig::default() };
        assert_eq!(
            ImageOptimizer::all_configured_widths(&both_empty),
            ImageOptimizer::all_configured_widths(&ImageConfig::default())
        );
    }

    #[test]
    fn fixed_layout_preload_link_emits_single_responsive_preload() {
        let link = ImageOptimizer::format_preload_link(&PreloadImage {
            url: "/hero.jpg".to_string(),
            width: 1200,
            srcset_widths: vec![1200, 1920],
            sizes: Some("1200px".to_string()),
            quality: 75,
            format: ImageFormat::Avif,
        });
        assert!(link.contains(r#"rel="preload""#));
        assert!(link.contains("imagesrcset="));
        assert!(link.contains("1200w"));
        assert!(link.contains("1920w"));
        assert!(link.contains(r#"imagesizes="1200px""#));
        assert_eq!(link.matches("rel=\"preload\"").count(), 1);
    }

    fn expected_manifest_variant_count(config: &ImageConfig) -> usize {
        let format_count = if config.formats.is_empty() { 1 } else { config.formats.len() };
        let mut total = 0usize;
        for variant in &config.preoptimize_manifest {
            let width_count = if let Some(width) = variant.width {
                ImageOptimizer::fixed_layout_preoptimize_widths(width, config).len()
            } else {
                ImageOptimizer::all_configured_widths(config).len()
            };
            total += width_count * format_count;
        }
        total
    }

    #[test]
    fn pathname_matches_requires_path_segment_boundary() {
        assert!(ImageOptimizer::pathname_matches("/assets", "/assets/**"));
        assert!(ImageOptimizer::pathname_matches("/assets/hero.png", "/assets/**"));
        assert!(!ImageOptimizer::pathname_matches("/assets-private/hero.png", "/assets/**"));
        assert!(ImageOptimizer::pathname_matches("/src/app/hero.png", "/src/**"));
        assert!(!ImageOptimizer::pathname_matches("/src-private/hero.png", "/src/**"));
    }

    #[test]
    fn local_pattern_rejects_assets_private_prefix() {
        let pattern = LocalPattern { pathname: "/assets/**".to_string(), search: None };
        assert!(ImageOptimizer::matches_local_pattern("/assets/hero.png", &pattern));
        assert!(!ImageOptimizer::matches_local_pattern("/assets-private/hero.png", &pattern));
    }

    #[test]
    fn encodes_and_decodes_path_segments_like_static_imports() {
        assert_eq!(encode_url_path_segments("/assets/100%-hash.png"), "/assets/100%25-hash.png");
        assert_eq!(encode_url_path_segments("/assets/my photo.png"), "/assets/my%20photo.png");
        assert_eq!(decode_url_path_segments("/assets/100%25-hash.png"), "/assets/100%-hash.png");
        assert_eq!(decode_url_path_segments("/assets/my%20photo.png"), "/assets/my photo.png");
        assert_eq!(
            decode_url_path_segments(&encode_url_path_segments("/assets/写真.png")),
            "/assets/写真.png"
        );
    }

    #[test]
    fn out_dir_path_preserves_absolute_configured_paths() {
        let project = test_project("out-dir-abs");
        let absolute_out = env::temp_dir()
            .join(format!("rari-image-abs-out-{}", TEST_ID.fetch_add(1, Ordering::Relaxed)));
        let config =
            ImageConfig { out_dir: absolute_out.to_string_lossy().into_owned(), ..assets_config() };
        let optimizer = ImageOptimizer::new(config, &project);
        assert_eq!(optimizer.out_dir_path(), absolute_out);

        let relative = ImageOptimizer::new(
            ImageConfig { out_dir: "build-output".to_string(), ..assets_config() },
            &project,
        );
        assert_eq!(relative.out_dir_path(), project.join("build-output"));
    }

    fn public_config() -> ImageConfig {
        ImageConfig {
            local_patterns: vec![LocalPattern { pathname: "/**".to_string(), search: None }],
            formats: vec![ImageFormat::Png],
            quality_allowlist: vec![75],
            ..ImageConfig::default()
        }
    }

    fn write_build(project: &Path, build_time: &str) {
        let server = project.join("dist/server");
        fs::create_dir_all(&server).expect("server dir");
        fs::write(server.join("manifest.json"), build_time).expect("write manifest");
    }

    fn png_of_width(width: u32) -> Vec<u8> {
        ImageOptimizer::encode_png(&DynamicImage::new_rgb8(width, 1)).expect("encode png")
    }

    #[tokio::test]
    async fn a_rebuild_reuses_variants_until_the_image_changes() {
        let project = test_project("rebuild");
        fs::create_dir_all(project.join("public")).expect("public");
        let image = project.join("public/hero.png");
        fs::write(&image, png_of_width(2)).expect("write image");
        let variants = expected_scan_variant_count(&public_config(), 1);

        write_build(&project, "build one");
        let first = ImageOptimizer::for_production(public_config(), &project);
        assert_eq!(first.preoptimize_local_images().await.expect("first build"), variants);

        write_build(&project, "build two");
        let second = ImageOptimizer::for_production(public_config(), &project);
        assert_eq!(second.preoptimize_local_images().await.expect("second build"), 0);

        fs::write(&image, png_of_width(3)).expect("edit image");
        write_build(&project, "build three");
        let third = ImageOptimizer::for_production(public_config(), &project);
        assert_eq!(third.preoptimize_local_images().await.expect("third build"), variants);

        let _ = fs::remove_dir_all(third.cache.cache_dir());
        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn only_build_output_named_by_its_content_is_immutable() {
        let project = test_project("content-addressed");
        let public = project.join("public/assets");
        let assets = project.join("dist/client/assets");
        fs::create_dir_all(&public).expect("public");
        fs::create_dir_all(&assets).expect("assets");
        let hash = content_version(&tiny_png())[..ASSET_HASH_LEN].to_string();
        fs::write(assets.join(format!("my photo-{hash}.png")), tiny_png()).expect("hashed");
        fs::write(assets.join("photo-deadbeef.png"), tiny_png()).expect("mismatched");
        fs::write(public.join(format!("hero-{hash}.png")), tiny_png()).expect("public");
        fs::write(assets.join(format!("copied-{hash}.png")), tiny_png()).expect("copied");
        let server = project.join("dist/server");
        fs::create_dir_all(&server).expect("server");
        fs::write(
            server.join("static-image-sources.json"),
            format!(
                r#"{{"/assets/my%20photo-{hash}.png":"/src/a.png","/assets/photo-deadbeef.png":"/src/b.png"}}"#
            ),
        )
        .expect("source map");

        let optimizer = ImageOptimizer::new(public_config(), &project);
        for (url, expected) in [
            (format!("/assets/my%20photo-{hash}.png"), true),
            ("/assets/photo-deadbeef.png".to_string(), false),
            (format!("/assets/hero-{hash}.png"), false),
            (format!("/assets/copied-{hash}.png"), false),
        ] {
            let params = ImageOptimizer::variant_params(&url, 16, ImageFormat::Png, 75);
            let (.., optimized) = optimizer.optimize(params.clone()).await.expect("optimize");
            let (.., cached) = optimizer.optimize(params).await.expect("cached");
            let (_, blur) = optimizer.ensure_blur_data_url(&url).await.expect("blur");
            for version in [optimized, cached, blur] {
                assert_eq!(version.is_named_by(&url), expected, "{url}");
            }
        }

        let _ = fs::remove_dir_all(&project);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_edit_that_keeps_size_and_modified_time_is_noticed() {
        let project = test_project("same-mtime");
        let image = project.join("hero.png");
        fs::write(&image, b"one").expect("write");
        let modified = fs::metadata(&image).and_then(|m| m.modified()).expect("modified");

        let optimizer = ImageOptimizer::new(public_config(), &project);
        let before = optimizer.local_source_hash(&image).await;
        time::sleep(Duration::from_millis(20)).await;
        fs::write(&image, b"two").expect("edit");
        let file = fs::File::options().write(true).open(&image).expect("open");
        file.set_modified(modified).expect("restore modified time");

        assert_ne!(before, optimizer.local_source_hash(&image).await);
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn remote_scope_follows_the_build_output_of_a_nested_root() {
        let project = test_project("remote-scope");
        let server = project.join("frontend/dist/server");
        fs::create_dir_all(&server).expect("server dir");
        let scope = || {
            let config = ImageConfig {
                out_dir: "frontend/dist/client".to_string(),
                ..ImageConfig::default()
            };
            ImageOptimizer::for_production(config, &project).remote_scope
        };

        assert_ne!(scope(), scope(), "without a manifest, runs must not share markers");
        fs::write(server.join("manifest.json"), "one").expect("write manifest");
        let first = scope();
        assert_eq!(first, scope());
        fs::write(server.join("manifest.json"), "two").expect("rewrite manifest");
        assert_ne!(first, scope());

        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn one_download_covers_every_variant_of_a_remote_image() {
        let project = test_project("one-download");
        let optimizer = ImageOptimizer::new(public_config(), &project);
        let variants: Vec<Variant> = [16, 32, 64]
            .map(|width| ("https://cdn.invalid/hero.png".to_string(), width, ImageFormat::Png, 75))
            .to_vec();
        let downloaded = || {
            let version = SourceVersion::of(&tiny_png(), false);
            let source = Source { bytes: Bytes::from(tiny_png()), version: version.clone() };
            PreparedSource { version, loaded: OnceCell::new_with(Some(source)) }
        };
        let has_started = AtomicBool::new(false);

        let first = optimizer.optimize_source(downloaded(), variants.clone(), &has_started).await;
        assert_eq!(first, BatchCounts { optimized: 3, cached: 0, failed: 0 });
        let second = optimizer.optimize_source(downloaded(), variants, &has_started).await;
        assert_eq!(second, BatchCounts { optimized: 0, cached: 3, failed: 0 });

        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn a_remote_version_is_published_only_once_it_is_usable() {
        let project = test_project("publish");
        let optimizer = ImageOptimizer::new(public_config(), &project);
        let url = "https://cdn.invalid/hero.png";
        let key = optimizer.remote_version_key(url);
        let cached = ImageOptimizer::variant_params(url, 16, ImageFormat::Png, 75);
        let uncached = ImageOptimizer::variant_params(url, 32, ImageFormat::Png, 75);
        let has_started = AtomicBool::new(false);
        let downloaded = |bytes: Vec<u8>| {
            let version = SourceVersion::of(&bytes, false);
            let source = Source { bytes: Bytes::from(bytes), version: version.clone() };
            PreparedSource { version, loaded: OnceCell::new_with(Some(source)) }
        };

        let good = downloaded(tiny_png());
        optimizer.optimize_with(cached.clone(), Some(&good)).await.expect("optimize");
        assert_eq!(
            optimizer.cache.get_source_version(&key).await.as_ref(),
            Some(&good.version.hash)
        );

        let broken = downloaded(b"not an image".to_vec());
        assert!(optimizer.optimize_with(uncached, Some(&broken)).await.is_err());
        let bytes = Bytes::from_static(b"not an image");
        let blur =
            optimizer.cache_blur_data_url_from_source(url, &broken.version.hash, bytes).await;
        assert!(blur.is_err());
        assert!(optimizer.is_cached(&cached).await);

        optimizer.cache.put_source_version(&key, "stale").await;
        let variants = vec![(url.to_string(), 16, ImageFormat::Png, 75)];
        let counts = optimizer.optimize_source(good, variants, &has_started).await;
        assert_eq!(counts, BatchCounts { optimized: 0, cached: 1, failed: 0 });
        assert!(optimizer.is_cached(&cached).await);

        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn a_remote_version_missing_from_disk_is_written_again() {
        let project = test_project("republish");
        fs::create_dir_all(&project).expect("project");
        let optimizer = ImageOptimizer::new(public_config(), &project);
        let url = "https://cdn.invalid/hero.png";
        let key = optimizer.remote_version_key(url);
        let cache_dir = optimizer.cache.cache_dir();

        fs::create_dir_all(cache_dir.parent().expect("parent")).expect("cache parent");
        fs::write(cache_dir, "blocks the cache folder").expect("block");
        optimizer.publish_remote_version(url, "version").await;
        assert_eq!(optimizer.cache.get_source_version(&key).await.as_deref(), Some("version"));
        assert!(!optimizer.cache.is_source_version_persisted(&key, "version").await);

        fs::remove_file(cache_dir).expect("unblock");
        optimizer.publish_remote_version(url, "version").await;
        let restarted = ImageOptimizer::new(public_config(), &project);
        assert_eq!(restarted.cache.get_source_version(&key).await.as_deref(), Some("version"));

        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn a_marker_written_by_another_process_replaces_the_one_in_memory() {
        let project = test_project("other-process");
        fs::create_dir_all(&project).expect("project");
        let server = ImageOptimizer::new(public_config(), &project);
        let url = "https://cdn.invalid/hero.png";
        let key = server.remote_version_key(url);
        server.publish_remote_version(url, "old").await;

        ImageOptimizer::new(public_config(), &project).publish_remote_version(url, "new").await;
        assert!(server.cache.is_source_version_persisted(&key, "new").await);
        assert_eq!(server.cache.get_source_version(&key).await.as_deref(), Some("old"));

        server.publish_remote_version(url, "new").await;
        assert_eq!(server.cache.get_source_version(&key).await.as_deref(), Some("new"));
        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn cached_sizes_of_the_previous_version_survive_an_unreachable_origin() {
        let project = test_project("last-good");
        let optimizer = ImageOptimizer::new(public_config(), &project);
        let url = "https://cdn.invalid/hero.png";
        let params = ImageOptimizer::variant_params(url, 16, ImageFormat::Png, 75);
        let old = SourceVersion::of(&tiny_png(), false);
        let image = OptimizedImage { data: vec![1], width: 1, height: 1, format: ImageFormat::Png };
        optimizer.cache.put(ImageOptimizer::generate_cache_key(&params, &old.hash), &image).await;
        optimizer
            .cache_blur_data_url_from_source(url, &old.hash, Bytes::from(tiny_png()))
            .await
            .expect("blur");

        optimizer.publish_remote_version(url, "new").await;
        assert!(!optimizer.is_cached(&params).await);

        let (served, cache_hit, version) = optimizer.optimize(params).await.expect("last good");
        assert_eq!((served.data, cache_hit, version), (vec![1], true, old.clone()));
        let (_, blur_version) = optimizer.ensure_blur_data_url(url).await.expect("last good blur");
        assert_eq!(blur_version, old);

        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn a_missing_image_does_not_stop_the_rest_of_the_batch() {
        let project = test_project("batch");
        fs::create_dir_all(project.join("public")).expect("public");
        fs::write(project.join("public/hero.png"), tiny_png()).expect("write image");
        let optimizer = ImageOptimizer::new(public_config(), &project);
        let variants = ["/hero.png", "/missing.png"]
            .iter()
            .flat_map(|url| [16, 32].map(|width| ((*url).to_string(), width, ImageFormat::Png, 75)))
            .collect();

        let counts = optimizer.optimize_batch(variants).await;
        assert_eq!(counts, BatchCounts { optimized: 2, cached: 0, failed: 2 });
        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn an_edited_local_image_is_served_fresh_by_a_running_server() {
        let project = test_project("dev-edit");
        fs::create_dir_all(project.join("public")).expect("public");
        let image = project.join("public/hero.png");
        fs::write(&image, png_of_width(2)).expect("write image");

        let optimizer = ImageOptimizer::new(public_config(), &project);
        let params = ImageOptimizer::variant_params("/hero.png", 640, ImageFormat::Png, 75);
        let (before, ..) = optimizer.optimize(params.clone()).await.expect("optimize");
        let blur_before = optimizer.ensure_blur_data_url("/hero.png").await.expect("blur");
        assert!(optimizer.optimize(params.clone()).await.expect("cached").1);

        fs::write(&image, png_of_width(8)).expect("edit image");
        let (after, cache_hit, _) = optimizer.optimize(params).await.expect("optimize edit");
        assert!(!cache_hit);
        assert_eq!((before.width, after.width), (2, 8));
        let blur_after = optimizer.ensure_blur_data_url("/hero.png").await.expect("blur edit");
        assert_ne!(blur_before, blur_after);
    }

    #[tokio::test]
    async fn remote_versions_are_rechecked_per_build_but_variants_are_shared() {
        let project = test_project("remote");
        let url = "https://cdn.example/hero.png";
        let params = ImageOptimizer::variant_params(url, 640, ImageFormat::Png, 75);
        let version = content_version(&tiny_png());

        write_build(&project, "build one");
        let first = ImageOptimizer::for_production(public_config(), &project);
        first.cache.put_source_version(&first.remote_version_key(url), &version).await;
        let image = OptimizedImage { data: vec![1], width: 1, height: 1, format: ImageFormat::Png };
        first.cache.put(ImageOptimizer::generate_cache_key(&params, &version), &image).await;
        assert!(first.is_cached(&params).await);

        write_build(&project, "build two");
        let second = ImageOptimizer::for_production(public_config(), &project);
        assert!(!second.is_cached(&params).await);
        second.cache.put_source_version(&second.remote_version_key(url), &version).await;
        assert!(second.is_cached(&params).await);

        let _ = fs::remove_dir_all(second.cache.cache_dir());
        let _ = fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn fetch_resolves_encoded_dist_asset_without_source_map() {
        let project = test_project("dist-encoded");
        let assets = project.join("dist").join("client").join("assets");
        fs::create_dir_all(&assets).expect("assets dir");

        let unicode_url = format!("/assets/{}-abc12345.png", urlencoding::encode("写真"));
        let cases = [
            ("100%-abc12345.png", "/assets/100%25-abc12345.png"),
            ("my photo-abc12345.png", "/assets/my%20photo-abc12345.png"),
            ("写真-abc12345.png", unicode_url.as_str()),
        ];

        for (file_name, encoded_url) in cases {
            fs::write(assets.join(file_name), tiny_png()).expect("write png");
            let optimizer = ImageOptimizer::new(assets_config(), &project);
            let source = optimizer
                .fetch_source(encoded_url)
                .await
                .expect("encoded dist asset should resolve");
            assert_eq!(source.bytes, tiny_png());
        }

        assert!(
            !project.join("dist/server/static-image-sources.json").exists(),
            "source map must be absent for dist-only coverage"
        );
    }

    #[tokio::test]
    async fn fetch_rejects_non_regular_local_path() {
        let project = test_project("non-regular");
        let public = project.join("public");
        fs::create_dir_all(public.join("trap.png")).expect("dir disguised as image");

        let optimizer = ImageOptimizer::new(
            ImageConfig {
                local_patterns: vec![LocalPattern { pathname: "/**".to_string(), search: None }],
                ..ImageConfig::default()
            },
            &project,
        );

        let err = optimizer.fetch_source("/trap.png").await.expect_err("directory must fail");
        assert!(err.to_string().contains("non-regular"), "unexpected error: {err}");
    }

    #[tokio::test]
    async fn scan_emits_encoded_urls_for_special_filenames() {
        let project = test_project("scan-encode");
        let assets = project.join("dist").join("client").join("assets");
        fs::create_dir_all(&assets).expect("assets dir");
        fs::write(assets.join("100%-deadbeef.png"), tiny_png()).expect("write");
        fs::write(assets.join("cool pic-deadbeef.png"), tiny_png()).expect("write");

        let optimizer = ImageOptimizer::new(assets_config(), &project);
        let count =
            optimizer.preoptimize_local_images_preview().await.expect("preoptimize preview");
        assert!(count > 0);

        let encoded_percent = "/assets/100%25-deadbeef.png";
        let encoded_space = "/assets/cool%20pic-deadbeef.png";
        assert!(optimizer.fetch_source(encoded_percent).await.is_ok());
        assert!(optimizer.fetch_source(encoded_space).await.is_ok());
    }

    #[tokio::test]
    async fn scan_includes_gif_files() {
        let project = test_project("scan-gif");
        let assets = project.join("dist").join("client").join("assets");
        fs::create_dir_all(&assets).expect("assets dir");
        fs::write(assets.join("frame.gif"), tiny_png()).expect("write gif");
        fs::write(assets.join("notes.txt"), b"skip").expect("write txt");

        let optimizer = ImageOptimizer::new(assets_config(), &project);
        let count =
            optimizer.preoptimize_local_images_preview().await.expect("preoptimize preview");
        assert!(count > 0, "gif assets should be included in the local scan");

        let txt_only = test_project("scan-txt-only");
        let txt_assets = txt_only.join("dist").join("client").join("assets");
        fs::create_dir_all(&txt_assets).expect("assets dir");
        fs::write(txt_assets.join("notes.txt"), b"skip").expect("write txt");
        let txt_optimizer = ImageOptimizer::new(assets_config(), &txt_only);
        let txt_count =
            txt_optimizer.preoptimize_local_images_preview().await.expect("preoptimize preview");
        assert_eq!(txt_count, 0, "non-image files must not be scanned");
    }

    #[tokio::test]
    async fn scan_falls_back_to_source_map_urls_when_asset_roots_missing() {
        let project = test_project("scan-source-map-only");
        let server_dir = project.join("dist").join("server");
        fs::create_dir_all(&server_dir).expect("server dir");

        let source = project.join("photo.png");
        fs::write(&source, tiny_png()).expect("write source");

        let map = serde_json::json!({
            "/assets/photo-deadbeef.png": source.to_string_lossy(),
        });
        fs::write(server_dir.join("static-image-sources.json"), map.to_string())
            .expect("write source map");

        let optimizer = ImageOptimizer::new(assets_config(), &project);
        let count =
            optimizer.preoptimize_local_images_preview().await.expect("preoptimize preview");
        assert!(count > 0, "source-map URLs should be preoptimized when scan roots are absent");
    }

    #[tokio::test]
    async fn scan_prefers_source_map_over_walking_all_assets() {
        let project = test_project("scan-source-map-prefer");
        let assets = project.join("dist").join("client").join("assets");
        let server_dir = project.join("dist").join("server");
        fs::create_dir_all(&assets).expect("assets dir");
        fs::create_dir_all(&server_dir).expect("server dir");

        let used_source = project.join("used.png");
        fs::write(&used_source, tiny_png()).expect("write used source");
        fs::write(assets.join("unused-texture-deadbeef.avif"), tiny_png()).expect("write unused");

        let map = serde_json::json!({
            "/assets/used-deadbeef.png": used_source.to_string_lossy(),
        });
        fs::write(server_dir.join("static-image-sources.json"), map.to_string())
            .expect("write source map");

        let config = assets_config();
        let optimizer = ImageOptimizer::new(config.clone(), &project);
        let count =
            optimizer.preoptimize_local_images_preview().await.expect("preoptimize preview");
        assert_eq!(
            count,
            expected_scan_variant_count(&config, 1),
            "dry-run count must equal mapped URL × sizes × formats (unused assets must not inflate)"
        );

        let optimized = optimizer.preoptimize_local_images().await.expect("preoptimize mapped URL");
        assert_eq!(
            optimized,
            expected_scan_variant_count(&config, 1),
            "mapped URL must be fully pre-optimized for every size × format"
        );
        assert!(
            optimizer.fetch_source("/assets/used-deadbeef.png").await.is_ok(),
            "mapped URL must resolve via source map after pre-optimize"
        );
    }

    #[tokio::test]
    async fn scan_unions_source_map_when_manifest_is_non_empty() {
        let project = test_project("scan-manifest-union");
        let public = project.join("public");
        let server_dir = project.join("dist").join("server");
        fs::create_dir_all(&public).expect("public");
        fs::create_dir_all(&server_dir).expect("server dir");
        fs::write(public.join("hero.png"), tiny_png()).expect("write public");

        let used_source = project.join("talk.png");
        fs::write(&used_source, tiny_png()).expect("write talk source");
        let map = serde_json::json!({
            "/assets/talk-deadbeef.png": used_source.to_string_lossy(),
        });
        fs::write(server_dir.join("static-image-sources.json"), map.to_string())
            .expect("write source map");

        let config = ImageConfig {
            local_patterns: vec![
                LocalPattern { pathname: "/assets/**".to_string(), search: None },
                LocalPattern { pathname: "/**".to_string(), search: None },
            ],
            preoptimize_manifest: vec![ImageVariant {
                src: "/hero.png".to_string(),
                width: Some(640),
                quality: None,
                preload: None,
            }],
            ..ImageConfig::default()
        };
        let optimizer = ImageOptimizer::new(config.clone(), &project);

        let count =
            optimizer.preoptimize_local_images_preview().await.expect("preoptimize preview");
        let expected =
            expected_manifest_variant_count(&config) + expected_scan_variant_count(&config, 1);
        assert_eq!(
            count, expected,
            "dry-run count must equal manifest variants + static-import URL × sizes × formats"
        );

        let optimized = optimizer
            .preoptimize_local_images()
            .await
            .expect("preoptimize manifest + static-import");
        assert_eq!(
            optimized, expected,
            "manifest and static-import URLs must both be fully pre-optimized"
        );
        assert!(optimizer.fetch_source("/hero.png").await.is_ok());
        assert!(optimizer.fetch_source("/assets/talk-deadbeef.png").await.is_ok());
    }

    #[tokio::test]
    async fn fetch_continues_when_out_dir_is_missing() {
        let project = test_project("missing-out-dir");
        let public = project.join("public");
        fs::create_dir_all(&public).expect("public");
        fs::write(public.join("hero.png"), tiny_png()).expect("write public image");

        let optimizer = ImageOptimizer::new(
            ImageConfig {
                out_dir: "does-not-exist".to_string(),
                local_patterns: vec![LocalPattern { pathname: "/**".to_string(), search: None }],
                formats: vec![ImageFormat::Png],
                quality_allowlist: vec![75],
                ..ImageConfig::default()
            },
            &project,
        );

        let source = optimizer
            .fetch_source("/hero.png")
            .await
            .expect("missing out_dir must not abort local fetch before public/ fallback completes");
        assert_eq!(source.bytes, tiny_png());
    }
}
