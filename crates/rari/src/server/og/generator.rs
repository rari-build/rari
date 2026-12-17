#![expect(
    clippy::unnecessary_wraps,
    reason = "Generator methods return Result for API consistency with error-handling variants"
)]

use std::{path::PathBuf, string::ToString, sync::Arc, vec::Vec};

use cow_utils::CowUtils;
use rustc_hash::FxHashMap;
use serde_json::{Map, Value};
use tokio::{fs, sync::RwLock, task};

use super::{
    OgImageError,
    cache::OgImageCache,
    layout::LayoutEngine,
    rendering::ImageRenderer,
    resources::{cjk_font, fonts::FontContext},
    types::{JsxChild, JsxElement, OgImageEntry},
};
use crate::{
    error::RariError,
    runtime::JsExecutionRuntime,
    server::{
        cache::handler::CacheError,
        host::utils::component::extract_component_id,
        loader::SERVER_MANIFEST_PATH,
        routing::{match_path::match_route_pattern, types::ParamValue},
    },
    utils::{self, path_to_file_url},
};

#[non_exhaustive]
pub struct GeneratedOgImage {
    pub data: Vec<u8>,
    pub cache_hit: bool,
    pub is_complete: bool,
}

pub struct OgImageGenerator {
    runtime: Arc<JsExecutionRuntime>,
    cache: OgImageCache,
    manifest: Arc<RwLock<FxHashMap<String, OgImageEntry>>>,
    project_path: PathBuf,
    server_manifest: Arc<RwLock<FxHashMap<String, String>>>,
    version: Option<String>,
}

impl OgImageGenerator {
    pub fn new(runtime: Arc<JsExecutionRuntime>, project_path: PathBuf) -> Self {
        Self {
            runtime,
            cache: OgImageCache::new(20, &project_path),
            manifest: Arc::new(RwLock::new(FxHashMap::default())),
            project_path,
            server_manifest: Arc::new(RwLock::new(FxHashMap::default())),
            version: None,
        }
    }

    pub fn with_capacity(
        runtime: Arc<JsExecutionRuntime>,
        project_path: PathBuf,
        cache_capacity: usize,
    ) -> Self {
        Self {
            runtime,
            cache: OgImageCache::new(cache_capacity, &project_path),
            manifest: Arc::new(RwLock::new(FxHashMap::default())),
            project_path,
            server_manifest: Arc::new(RwLock::new(FxHashMap::default())),
            version: None,
        }
    }

    pub fn with_capacity_and_cache(
        runtime: Arc<JsExecutionRuntime>,
        project_path: PathBuf,
        cache: OgImageCache,
    ) -> Self {
        Self {
            runtime,
            cache,
            manifest: Arc::new(RwLock::new(FxHashMap::default())),
            project_path,
            server_manifest: Arc::new(RwLock::new(FxHashMap::default())),
            version: None,
        }
    }

    #[must_use]
    pub fn with_version(mut self, version: Option<String>) -> Self {
        self.version = version;
        self
    }

    pub fn version(&self) -> Option<&str> {
        self.version.as_deref()
    }

    pub fn image_url(&self, base_url: &str, route_path: &str) -> String {
        match self.version() {
            Some(version) => format!("{base_url}/_rari/og{route_path}?v={version}"),
            None => format!("{base_url}/_rari/og{route_path}"),
        }
    }

    pub async fn load_manifest(&self, manifest_path: &str) -> Result<(), OgImageError> {
        let content = fs::read_to_string(manifest_path)
            .await
            .map_err(|e| OgImageError::InternalError(format!("Failed to read manifest: {e}")))?;

        let manifest_data: Value = serde_json::from_str(&content)
            .map_err(|e| OgImageError::InternalError(format!("Failed to parse manifest: {e}")))?;

        let og_images: Vec<OgImageEntry> = manifest_data
            .get("ogImages")
            .and_then(|v| v.as_array())
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|entry| serde_json::from_value::<OgImageEntry>(entry.clone()).ok())
                    .collect()
            })
            .unwrap_or_default();

        self.load_og_entries(&og_images, None).await
    }

    pub async fn load_og_entries(
        &self,
        og_images: &[OgImageEntry],
        server_manifest: Option<&Value>,
    ) -> Result<(), OgImageError> {
        {
            let mut manifest = self.manifest.write().await;
            manifest.clear();

            for entry in og_images {
                if let Some(existing) = manifest.get(&entry.path) {
                    tracing::warn!(
                        "OG image path collision: '{}' is already used by '{}', overwriting with '{}'",
                        entry.path,
                        existing.file_path,
                        entry.file_path
                    );
                }
                manifest.insert(entry.path.clone(), entry.clone());
            }
        }

        if let Some(manifest) = server_manifest {
            self.apply_server_manifest(manifest).await
        } else {
            self.load_server_manifest_from_file(SERVER_MANIFEST_PATH).await
        }
    }

    async fn apply_server_manifest(&self, server_data: &Value) -> Result<(), OgImageError> {
        if let Some(components) = server_data.get("components").and_then(|v| v.as_object()) {
            let mut server_manifest = self.server_manifest.write().await;
            server_manifest.clear();
            for (id, component) in components {
                if let Some(bundle_path) = component.get("bundlePath").and_then(|v| v.as_str()) {
                    server_manifest.insert(id.clone(), bundle_path.to_string());
                }
            }
        }

        Ok(())
    }

    async fn load_server_manifest_from_file(
        &self,
        manifest_path: &str,
    ) -> Result<(), OgImageError> {
        if let Ok(server_content) = fs::read_to_string(manifest_path).await
            && let Ok(server_data) = serde_json::from_str::<Value>(&server_content)
        {
            self.apply_server_manifest(&server_data).await?;
        }

        Ok(())
    }

    pub async fn register_component(&self, path: String, entry: OgImageEntry) {
        let mut manifest = self.manifest.write().await;
        manifest.insert(path, entry);
    }

    pub async fn find_og_image_for_route(&self, route_path: &str) -> Option<OgImageEntry> {
        let manifest = self.manifest.read().await;
        Self::find_matching_entry(&manifest, route_path).map(|(entry, _)| entry.clone())
    }

    pub async fn generate(&self, route_path: &str) -> Result<GeneratedOgImage, OgImageError> {
        const MAX_OG_WIDTH: u32 = 2400;
        const MAX_OG_HEIGHT: u32 = 1260;

        if let Some(cached) = self.cache.get(route_path).await {
            return Ok(GeneratedOgImage { data: cached, cache_hit: true, is_complete: true });
        }

        let manifest = self.manifest.read().await;

        let (entry, params) = Self::find_matching_entry(&manifest, route_path)
            .ok_or_else(|| OgImageError::ComponentNotFound(route_path.to_string()))?;

        let entry = entry.clone();
        drop(manifest);

        let jsx_element = self.execute_og_component(&entry, route_path, &params).await?;

        let width = entry.width.unwrap_or(1200).min(MAX_OG_WIDTH);
        let height = entry.height.unwrap_or(630).min(MAX_OG_HEIGHT);

        let render = move || -> Result<(Vec<u8>, bool), OgImageError> {
            let needs_cjk_font = Self::text_needs_cjk_font(&jsx_element);
            let cjk_font = if needs_cjk_font { cjk_font::load() } else { None };
            let is_complete = !needs_cjk_font || cjk_font.is_some();

            let (computed_layout, font_context) = {
                let mut layout_engine = LayoutEngine::new(FontContext::with_cjk_font(cjk_font));
                let font_context = layout_engine.get_font_context();
                let computed_layout = layout_engine
                    .layout(&jsx_element, utils::u32_to_f32(width), utils::u32_to_f32(height))
                    .map_err(|e| OgImageError::GenerationError(format!("Layout failed: {e}")))?;
                (computed_layout, font_context)
            };

            let mut renderer = ImageRenderer::new(width, height, font_context);
            let image = renderer.render(&computed_layout).map_err(|e| {
                OgImageError::GenerationError(format!("Image generation failed: {e}"))
            })?;

            let webp_data = Self::encode_webp(&image).map_err(|e| {
                OgImageError::GenerationError(format!("Failed to encode WebP: {e}"))
            })?;
            Ok((webp_data, is_complete))
        };
        let (webp_data, is_complete) = task::spawn_blocking(render).await.map_err(|e| {
            OgImageError::GenerationError(format!("OG generation task failed: {e}"))
        })??;

        if is_complete
            && let Err(e) = self.cache.insert(route_path.to_string(), webp_data.clone()).await
        {
            tracing::warn!(error = %e, route_path, "OG cache insert failed");
        }

        Ok(GeneratedOgImage { data: webp_data, cache_hit: false, is_complete })
    }

    fn text_needs_cjk_font(element: &JsxElement) -> bool {
        element.children.iter().any(|child| match child {
            JsxChild::Text(text) => cjk_font::is_needed(text),
            JsxChild::Element(child) => Self::text_needs_cjk_font(child),
        })
    }

    fn find_matching_entry<'a>(
        manifest: &'a FxHashMap<String, OgImageEntry>,
        route_path: &str,
    ) -> Option<(&'a OgImageEntry, FxHashMap<String, ParamValue>)> {
        if let Some(entry) = manifest.get(route_path) {
            return Some((entry, FxHashMap::default()));
        }

        if let Some(entry) = manifest.values().find(|entry| {
            entry
                .additional_paths
                .as_deref()
                .is_some_and(|paths| paths.iter().any(|path| path.as_str() == route_path))
        }) {
            return Some((entry, FxHashMap::default()));
        }

        for (pattern, entry) in manifest {
            if let Some(params) = match_route_pattern(pattern, route_path) {
                return Some((entry, params));
            }
        }

        None
    }

    async fn execute_og_component(
        &self,
        entry: &OgImageEntry,
        route_path: &str,
        params: &FxHashMap<String, ParamValue>,
    ) -> Result<JsxElement, OgImageError> {
        let component_id = extract_component_id(&format!("app/{}", entry.file_path))
            .map_err(|e| OgImageError::ExecutionError(format!("Invalid OG component path: {e}")))?;

        let server_manifest = self.server_manifest.read().await;
        let bundle_path = server_manifest
            .get(&component_id)
            .ok_or_else(|| {
                OgImageError::ExecutionError(format!(
                    "Component '{}' not found in server manifest. Available: {:?}",
                    component_id,
                    server_manifest.keys().filter(|k| k.contains("opengraph")).collect::<Vec<_>>()
                ))
            })?
            .clone();
        drop(server_manifest);

        let module_path = self.project_path.join("dist").join(&bundle_path);
        let module_url = path_to_file_url(&module_path);

        let params_json = serde_json::to_string(params)
            .map_err(|e| OgImageError::InternalError(format!("Failed to serialize params: {e}")))?;

        let wrapper_script = format!(
            r#"
(async function() {{
    const module = await import("{module_url}");

    const ImageComponent = module.default;

    if (!ImageComponent) {{
        throw new Error('No default export found in OG image component');
    }}

    const params = {params_json};

    let result;
    try {{
        result = await ImageComponent({{ params }});
    }} catch (e) {{
        result = ImageComponent({{ params }});
    }}

    if (result && result.toJSON) {{
        const json = result.toJSON();
        if (json.element) {{
            return json.element;
        }}
    }}

    throw new Error('Component did not return an ImageResponse');
}})();
"#
        );

        let result = self
            .runtime
            .execute_script(
                format!("og_image_{}", route_path.cow_replace("/", "_")),
                wrapper_script,
            )
            .await
            .map_err(|e| {
                OgImageError::ExecutionError(format!("Failed to execute component: {e}"))
            })?;

        let jsx_element = Self::parse_serialized_jsx(&result)?;

        Ok(jsx_element)
    }

    fn parse_serialized_jsx(value: &Value) -> Result<JsxElement, OgImageError> {
        if value.is_null() {
            return Err(OgImageError::ExecutionError("Component returned null".to_string()));
        }

        let obj = value.as_object().ok_or_else(|| {
            OgImageError::ExecutionError("Expected object from component".to_string())
        })?;

        let element_type =
            obj.get("elementType").and_then(|v| v.as_str()).unwrap_or("div").to_string();

        let props = obj.get("props").cloned().unwrap_or(Value::Object(Map::default()));

        let children_array =
            obj.get("children").and_then(|v| v.as_array()).map(Vec::as_slice).unwrap_or(&[]);

        let mut children = Vec::new();
        for child_value in children_array {
            if let Some(child_type) = child_value.get("type").and_then(|v| v.as_str()) {
                match child_type {
                    "text" => {
                        if let Some(text) = child_value.get("value").and_then(|v| v.as_str()) {
                            children.push(JsxChild::Text(text.to_string()));
                        }
                    }
                    "element" => {
                        let child_element = Self::parse_serialized_jsx(child_value)?;
                        children.push(JsxChild::Element(Box::new(child_element)));
                    }
                    _ => {}
                }
            }
        }

        Ok(JsxElement { element_type, props, children })
    }

    fn encode_webp(image: &image::RgbaImage) -> Result<Vec<u8>, RariError> {
        use webp::Encoder;

        let encoder = Encoder::from_rgba(image.as_raw(), image.width(), image.height());

        let webp = encoder.encode(80.0);

        Ok(webp.to_vec())
    }

    pub async fn invalidate(&self, route_path: &str) -> Result<(), CacheError> {
        self.cache.remove(route_path).await.map(|_| ())
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use std::env;

    use super::*;
    use crate::server::host::utils::component::extract_component_id;

    #[test]
    fn test_og_component_id_matches_hashed_manifest_keys() {
        assert_eq!(
            extract_component_id("app/opengraph-image.tsx").unwrap(),
            "app/opengraph-image_7c956ddc"
        );
        assert_eq!(
            extract_component_id("app/docs/[...slug]/opengraph-image.tsx").unwrap(),
            "app/docs/____slug_/opengraph-image_ef4094d1"
        );
        assert_eq!(
            extract_component_id("app/blog/[slug]/opengraph-image.tsx").unwrap(),
            "app/blog/_slug_/opengraph-image_2ade8d39"
        );
    }

    #[test]
    fn cjk_detection_ignores_props_and_reads_nested_text() {
        let element = |props: Value, children: Vec<JsxChild>| JsxElement {
            element_type: "div".to_string(),
            props,
            children,
        };

        let props_only = element(
            serde_json::json!({ "data-label": "漢字" }),
            vec![JsxChild::Text("Hello".to_string())],
        );
        assert!(!OgImageGenerator::text_needs_cjk_font(&props_only));

        let nested = element(
            Value::Object(Map::default()),
            vec![JsxChild::Element(Box::new(element(
                Value::Object(Map::default()),
                vec![JsxChild::Text("世界".to_string())],
            )))],
        );
        assert!(OgImageGenerator::text_needs_cjk_font(&nested));
    }

    #[test]
    fn image_urls_carry_the_version_when_there_is_one() {
        let runtime = Arc::new(JsExecutionRuntime::new(None));
        let generator =
            OgImageGenerator::new(runtime, env::temp_dir().join("rari-test-og-version"));
        assert_eq!(
            generator.image_url("https://a.dev", "/blog/post"),
            "https://a.dev/_rari/og/blog/post"
        );

        let generator = generator.with_version(Some("abc123".to_string()));
        assert_eq!(
            generator.image_url("https://a.dev", "/blog/post"),
            "https://a.dev/_rari/og/blog/post?v=abc123"
        );
        assert_eq!(generator.image_url("https://a.dev", "/"), "https://a.dev/_rari/og/?v=abc123");
    }

    #[tokio::test]
    async fn test_find_og_image_for_static_route() {
        let runtime = Arc::new(JsExecutionRuntime::new(None));
        let test_dir = env::temp_dir().join("rari-test-og-static");
        let generator = OgImageGenerator::new(runtime, test_dir);

        let entry = OgImageEntry {
            path: "/blog".to_string(),
            file_path: "blog/opengraph-image.tsx".to_string(),
            width: Some(1200),
            height: Some(630),
            content_type: Some("image/png".to_string()),
            additional_paths: None,
        };

        generator.register_component("/blog".to_string(), entry.clone()).await;

        let found = generator.find_og_image_for_route("/blog").await;
        assert!(found.is_some());
        let found = found.unwrap();
        assert_eq!(found.path, "/blog");
        assert_eq!(found.width, Some(1200));
        assert_eq!(found.height, Some(630));
    }

    #[tokio::test]
    async fn test_find_og_image_for_dynamic_route() {
        let runtime = Arc::new(JsExecutionRuntime::new(None));
        let test_dir = env::temp_dir().join("rari-test-og-dynamic");
        let generator = OgImageGenerator::new(runtime, test_dir);

        let entry = OgImageEntry {
            path: "/blog/[slug]".to_string(),
            file_path: "blog/[slug]/opengraph-image.tsx".to_string(),
            width: Some(1200),
            height: Some(630),
            content_type: Some("image/png".to_string()),
            additional_paths: None,
        };

        generator.register_component("/blog/[slug]".to_string(), entry.clone()).await;

        let found = generator.find_og_image_for_route("/blog/hello-world").await;
        assert!(found.is_some());
        let found = found.unwrap();
        assert_eq!(found.path, "/blog/[slug]");
        assert_eq!(found.width, Some(1200));
        assert_eq!(found.height, Some(630));
    }

    #[tokio::test]
    async fn test_find_og_image_not_found() {
        let runtime = Arc::new(JsExecutionRuntime::new(None));
        let test_dir = env::temp_dir().join("rari-test-og-not-found");
        let generator = OgImageGenerator::new(runtime, test_dir);

        let found = generator.find_og_image_for_route("/nonexistent").await;
        assert!(found.is_none());
    }

    #[tokio::test]
    async fn test_find_og_image_prefers_exact_match() {
        let runtime = Arc::new(JsExecutionRuntime::new(None));
        let test_dir = env::temp_dir().join("rari-test-og-exact-match");
        let generator = OgImageGenerator::new(runtime, test_dir);

        let dynamic_entry = OgImageEntry {
            path: "/blog/[slug]".to_string(),
            file_path: "blog/[slug]/opengraph-image.tsx".to_string(),
            width: Some(1200),
            height: Some(630),
            content_type: Some("image/png".to_string()),
            additional_paths: None,
        };

        let static_entry = OgImageEntry {
            path: "/blog/featured".to_string(),
            file_path: "blog/featured/opengraph-image.tsx".to_string(),
            width: Some(1600),
            height: Some(900),
            content_type: Some("image/png".to_string()),
            additional_paths: None,
        };

        generator.register_component("/blog/[slug]".to_string(), dynamic_entry).await;
        generator.register_component("/blog/featured".to_string(), static_entry).await;

        let found = generator.find_og_image_for_route("/blog/featured").await;
        assert!(found.is_some());
        let found = found.unwrap();
        assert_eq!(found.path, "/blog/featured");
        assert_eq!(found.width, Some(1600));
    }

    #[tokio::test]
    async fn test_find_og_image_with_additional_paths() {
        let runtime = Arc::new(JsExecutionRuntime::new(None));
        let test_dir = env::temp_dir().join("rari-test-og-additional-paths");
        let generator = OgImageGenerator::new(runtime, test_dir);

        let entry = OgImageEntry {
            path: "/about".to_string(),
            file_path: "(marketing)/opengraph-image.tsx".to_string(),
            width: Some(1200),
            height: Some(630),
            content_type: Some("image/png".to_string()),
            additional_paths: Some(vec!["/pricing".to_string()]),
        };

        generator.register_component("/about".to_string(), entry).await;

        let found = generator.find_og_image_for_route("/pricing").await;
        assert!(found.is_some());
        let found = found.unwrap();
        assert_eq!(found.path, "/about");
        assert_eq!(found.file_path, "(marketing)/opengraph-image.tsx");
    }

    #[test]
    fn test_og_image_entry_deserializes_additional_paths() {
        let entry: OgImageEntry = serde_json::from_value(serde_json::json!({
            "path": "/about",
            "filePath": "(marketing)/opengraph-image.tsx",
            "width": 1200,
            "height": 630,
            "contentType": "image/png",
            "additionalPaths": ["/pricing"]
        }))
        .unwrap();

        assert_eq!(entry.additional_paths, Some(vec!["/pricing".to_string()]));
    }

    #[tokio::test]
    async fn test_load_manifest_warns_on_path_collision_and_overwrites() {
        let manifest = serde_json::json!({
            "ogImages": [
                {
                    "path": "/",
                    "filePath": "(marketing)/opengraph-image.tsx",
                    "width": 1200,
                    "height": 630,
                    "contentType": "image/png"
                },
                {
                    "path": "/",
                    "filePath": "(auth)/opengraph-image.tsx",
                    "width": 1600,
                    "height": 900,
                    "contentType": "image/png"
                }
            ]
        });

        let dir = env::temp_dir().join("rari-test-manifest-collision");
        fs::create_dir_all(&dir).await.unwrap();
        let manifest_path = dir.join("routes.json");
        fs::write(&manifest_path, serde_json::to_string(&manifest).unwrap()).await.unwrap();

        let runtime = Arc::new(JsExecutionRuntime::new(None));
        let test_dir = env::temp_dir().join("rari-test-og-load-manifest");
        let generator = OgImageGenerator::new(runtime, test_dir);

        let result = generator.load_manifest(manifest_path.to_str().unwrap()).await;
        assert!(result.is_ok(), "load_manifest should succeed: {result:?}");

        let found = generator.find_og_image_for_route("/").await;
        assert!(found.is_some());
        let found = found.unwrap();
        assert_eq!(found.file_path, "(auth)/opengraph-image.tsx");
        assert_eq!(found.width, Some(1600));
    }
}
