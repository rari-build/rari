#![expect(clippy::too_many_lines)]
use std::{future::Future, path::Path, pin::Pin, sync::Arc};

use cow_utils::CowUtils;
use serde_json::Value;
use tokio::fs;

use crate::{
    error::RariError,
    rendering::base::{
        RenderEngine,
        constants::{
            component_registration_script, mark_client_component_script,
            server_action_registration_script,
        },
    },
    rsc::extract_dependencies,
    runtime::JsExecutionRuntime,
    server::{
        config::Config,
        host::utils::component::{
            extract_component_id, has_use_client_directive, has_use_server_directive,
            is_server_action_module,
        },
    },
    utils::path_to_file_url,
};

const DIST_DIR: &str = "dist";
pub const SERVER_MANIFEST_PATH: &str = "dist/server/manifest.json";

#[non_exhaustive]
pub struct ComponentLoader;

impl ComponentLoader {
    pub async fn load_server_manifest_file() -> Result<Option<Value>, RariError> {
        let manifest_path = Path::new(SERVER_MANIFEST_PATH);
        if !fs::try_exists(manifest_path).await.unwrap_or(false) {
            return Ok(None);
        }

        Self::read_manifest(manifest_path).await.map(Some)
    }

    pub async fn load_production_components(
        renderer: &mut RenderEngine,
        manifest: &Value,
    ) -> Result<(), RariError> {
        Self::init_use_cache_build_id(renderer, manifest).await?;
        let components = Self::parse_manifest_components(manifest)?;

        let mut sorted_components: Vec<_> = components.iter().collect();
        sorted_components.sort_by_key(|(id, _)| i32::from(!id.starts_with("components/")));

        for (component_id, component_info) in sorted_components {
            if component_id.starts_with("proxy_") {
                continue;
            }

            let module_specifier = component_info.get("moduleSpecifier").and_then(|s| s.as_str());

            let bundle_path =
                component_info.get("bundlePath").and_then(|p| p.as_str()).ok_or_else(|| {
                    RariError::configuration(format!("Component {component_id} missing bundlePath"))
                })?;

            let component_file = Path::new(DIST_DIR).join(bundle_path);
            if !fs::try_exists(&component_file).await.unwrap_or(false) {
                tracing::error!("Component file not found: {}", component_file.display());
                continue;
            }

            let component_code = fs::read_to_string(&component_file)
                .await
                .map_err(|_e| RariError::io("Failed to read component file".to_string()))?;

            let is_server_action = component_info
                .get("isServerAction")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);

            if let Some(specifier) = module_specifier {
                if let Err(e) =
                    renderer.runtime.add_module_to_loader(specifier, component_code.clone()).await
                {
                    tracing::error!(
                        "Failed to add component {} to module loader: {}",
                        component_id,
                        e
                    );
                    continue;
                }

                if let Err(e) = renderer.runtime.load_and_evaluate_module(component_id).await {
                    tracing::error!(
                        "Failed to load/evaluate component {} as ESM module: {}",
                        component_id,
                        e
                    );
                    continue;
                }

                let (script_name, script, kind) = if is_server_action {
                    (
                        format!("register_action_{}.js", component_id.cow_replace('/', "_")),
                        server_action_registration_script(specifier, component_id),
                        "server action",
                    )
                } else {
                    (
                        format!("register_{}.js", component_id.cow_replace('/', "_")),
                        component_registration_script(specifier, component_id),
                        "component",
                    )
                };

                if let Err(e) = renderer.runtime.broadcast_script(&script_name, &script).await {
                    tracing::error!("Failed to register {} {}: {}", kind, component_id, e);
                }
            } else {
                tracing::error!("Component {} missing moduleSpecifier in manifest.", component_id);
            }
        }

        Ok(())
    }

    pub async fn load_server_actions_from_source(
        renderer: &mut RenderEngine,
    ) -> Result<(), RariError> {
        let src_dir = Path::new("src");
        if !fs::try_exists(src_dir).await.unwrap_or(false) {
            return Ok(());
        }

        Self::scan_for_server_actions(src_dir, renderer).await?;

        Ok(())
    }

    fn scan_for_server_actions<'a>(
        dir: &'a Path,
        renderer: &'a mut RenderEngine,
    ) -> Pin<Box<dyn Future<Output = Result<(), RariError>> + 'a>> {
        Box::pin(async move {
            let mut entries = fs::read_dir(dir).await.map_err(|e| {
                RariError::io(format!("Failed to read directory {}: {}", dir.display(), e))
            })?;

            while let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|e| RariError::io(format!("Failed to read directory entry: {e}")))?
            {
                let path = entry.path();
                let file_type = entry
                    .file_type()
                    .await
                    .map_err(|e| RariError::io(format!("Failed to read file type: {e}")))?;

                if file_type.is_dir() {
                    Self::scan_for_server_actions(&path, renderer).await?;
                } else if path
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s == "ts" || s == "tsx" || s == "js" || s == "jsx")
                    .unwrap_or(false)
                {
                    let Ok(code) = fs::read_to_string(&path).await else {
                        continue;
                    };

                    if has_use_server_directive(&code) {
                        let path_str = path.to_string_lossy();
                        let action_id = match extract_component_id(&path_str) {
                            Ok(id) => id,
                            Err(e) => {
                                tracing::error!(
                                    "Failed to derive server action id for {}: {}",
                                    path.display(),
                                    e
                                );
                                continue;
                            }
                        };

                        let dist_path =
                            Path::new(DIST_DIR).join("server").join(format!("{action_id}.js"));

                        if fs::try_exists(&dist_path).await.unwrap_or(false) {
                            match fs::read_to_string(&dist_path).await {
                                Ok(dist_code) => {
                                    let canonical_path =
                                        fs::canonicalize(&dist_path).await.unwrap_or(dist_path);
                                    let module_specifier = path_to_file_url(&canonical_path);

                                    if let Err(e) = renderer
                                        .runtime
                                        .add_module_to_loader(&module_specifier, dist_code)
                                        .await
                                    {
                                        tracing::error!(
                                            "Failed to add server action module {}: {}",
                                            action_id,
                                            e
                                        );
                                    } else if let Err(e) =
                                        renderer.runtime.load_and_evaluate_module(&action_id).await
                                    {
                                        tracing::error!(
                                            "Failed to load/evaluate server action module {}: {}",
                                            action_id,
                                            e
                                        );
                                    } else if let Err(e) = renderer
                                        .runtime
                                        .broadcast_script(
                                            &format!(
                                                "register_action_{}.js",
                                                action_id.cow_replace('/', "_")
                                            ),
                                            &server_action_registration_script(
                                                &module_specifier,
                                                &action_id,
                                            ),
                                        )
                                        .await
                                    {
                                        tracing::error!(
                                            "Failed to register server action {}: {}",
                                            action_id,
                                            e
                                        );
                                    }
                                }
                                Err(e) => {
                                    tracing::error!(
                                        "Failed to read built server action {:?}: {}",
                                        dist_path,
                                        e
                                    );
                                }
                            }
                        }
                    }
                }
            }

            Ok(())
        })
    }

    pub async fn load_app_router_components(renderer: &mut RenderEngine) -> Result<(), RariError> {
        let server_dir = Path::new(DIST_DIR).join("server");
        if !fs::try_exists(&server_dir).await.unwrap_or(false) {
            return Ok(());
        }

        Self::load_server_components_recursive(&server_dir, &server_dir, renderer, true).await?;
        Self::load_server_components_recursive(&server_dir, &server_dir, renderer, false).await?;

        Ok(())
    }

    fn load_server_components_recursive<'a>(
        dir: &'a Path,
        base_dir: &'a Path,
        renderer: &'a mut RenderEngine,
        server_actions_only: bool,
    ) -> Pin<Box<dyn Future<Output = Result<(), RariError>> + 'a>> {
        Box::pin(async move {
            let mut entries = fs::read_dir(dir).await.map_err(|e| {
                RariError::io(format!("Failed to read directory {}: {}", dir.display(), e))
            })?;

            while let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|e| RariError::io(format!("Failed to read directory entry: {e}")))?
            {
                let path = entry.path();
                let file_type = entry
                    .file_type()
                    .await
                    .map_err(|e| RariError::io(format!("Failed to read file type: {e}")))?;

                if file_type.is_dir() {
                    Self::load_server_components_recursive(
                        &path,
                        base_dir,
                        renderer,
                        server_actions_only,
                    )
                    .await?;
                } else if path.extension().and_then(|s| s.to_str()) == Some("js") {
                    let file_name = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                    if file_name.starts_with("proxy_") {
                        continue;
                    }

                    let component_code = fs::read_to_string(&path).await.map_err(|e| {
                        RariError::io(format!("Failed to read component file: {e}"))
                    })?;

                    if is_server_action_module(&component_code) {
                        if !server_actions_only {
                            continue;
                        }
                        let relative_path = path.strip_prefix(base_dir).unwrap_or(&path);
                        let relative_str = relative_path
                            .to_str()
                            .unwrap_or("unknown")
                            .cow_replace(".js", "")
                            .cow_replace('\\', "/")
                            .into_owned();

                        let canonical_path =
                            fs::canonicalize(&path).await.unwrap_or_else(|_| path.clone());
                        let module_specifier = path_to_file_url(&canonical_path);

                        if let Err(e) = renderer
                            .runtime
                            .add_module_to_loader(&module_specifier, component_code)
                            .await
                        {
                            tracing::error!(
                                "Failed to add server action module {}: {}",
                                relative_str,
                                e
                            );
                        } else if let Err(e) =
                            renderer.runtime.load_and_evaluate_module(&relative_str).await
                        {
                            tracing::error!(
                                "Failed to load/evaluate server action module {}: {}",
                                relative_str,
                                e
                            );
                        } else if let Err(e) = renderer
                            .runtime
                            .broadcast_script(
                                &format!("register_{}.js", relative_str.cow_replace('/', "_")),
                                &server_action_registration_script(
                                    &module_specifier,
                                    &relative_str,
                                ),
                            )
                            .await
                        {
                            tracing::error!(
                                "Failed to register server functions from {}: {}",
                                relative_str,
                                e
                            );
                        }
                        continue;
                    }

                    if server_actions_only {
                        continue;
                    }

                    let relative_path = path.strip_prefix(base_dir).unwrap_or(&path);
                    let relative_str = relative_path
                        .to_str()
                        .unwrap_or("unknown")
                        .cow_replace(".js", "")
                        .cow_replace('\\', "/")
                        .into_owned();

                    let component_id = relative_str.clone();

                    let is_client_component = has_use_client_directive(&component_code);

                    let dependencies = extract_dependencies(&component_code);

                    {
                        let mut registry = renderer.component_registry.lock();
                        let _ = registry.register_component(
                            &component_id,
                            &component_code,
                            component_code.clone(),
                            dependencies.into_iter().collect(),
                        );
                    }

                    let canonical_path =
                        fs::canonicalize(&path).await.unwrap_or_else(|_| path.clone());
                    let module_specifier = path_to_file_url(&canonical_path);

                    if let Err(e) = renderer
                        .runtime
                        .add_module_to_loader(&module_specifier, component_code)
                        .await
                    {
                        tracing::error!("Failed to add component module {}: {}", component_id, e);
                        continue;
                    }

                    if let Err(e) = renderer.runtime.load_and_evaluate_module(&component_id).await {
                        tracing::error!(
                            "Failed to load/evaluate ESM module {}: {}",
                            component_id,
                            e
                        );
                        continue;
                    }

                    let safe_id = component_id.cow_replace('/', "_");
                    if let Err(e) = renderer
                        .runtime
                        .broadcast_script(
                            &format!("register_{safe_id}.js"),
                            &component_registration_script(&module_specifier, &component_id),
                        )
                        .await
                    {
                        tracing::error!("Failed to register component {}: {}", component_id, e);
                        continue;
                    }

                    if is_client_component
                        && let Err(e) = renderer
                            .runtime
                            .broadcast_script(
                                &format!("mark_client_{safe_id}.js"),
                                &mark_client_component_script(&component_id),
                            )
                            .await
                    {
                        tracing::error!(
                            "Failed to mark component {} as client: {}",
                            component_id,
                            e
                        );
                    }
                }
            }

            Ok(())
        })
    }

    async fn read_manifest(manifest_path: &Path) -> Result<serde_json::Value, RariError> {
        let manifest_content = fs::read_to_string(manifest_path)
            .await
            .map_err(|e| RariError::io(format!("Failed to read server manifest: {e}")))?;

        serde_json::from_str(&manifest_content)
            .map_err(|e| RariError::configuration(format!("Failed to parse server manifest: {e}")))
    }

    fn parse_manifest_components(
        manifest: &serde_json::Value,
    ) -> Result<&serde_json::Map<String, serde_json::Value>, RariError> {
        manifest.get("components").and_then(|c| c.as_object()).ok_or_else(|| {
            RariError::configuration("Invalid manifest: missing components".to_string())
        })
    }

    pub async fn load_component_from_manifest(
        component_id: &str,
        component_info: &serde_json::Value,
        renderer: &mut RenderEngine,
    ) -> Result<(), RariError> {
        let bundle_path =
            component_info.get("bundlePath").and_then(|p| p.as_str()).ok_or_else(|| {
                RariError::configuration(format!("Component {component_id} missing bundlePath"))
            })?;

        let component_file = Path::new(DIST_DIR).join(bundle_path);

        if !fs::try_exists(&component_file).await.unwrap_or(false) {
            return Err(RariError::not_found(format!(
                "Component file not found: {}",
                component_file.display()
            )));
        }

        let component_code = fs::read_to_string(&component_file)
            .await
            .map_err(|e| RariError::io(format!("Failed to read component file: {e}")))?;

        renderer
            .register_component(component_id, &component_code)
            .await
            .map_err(|e| RariError::internal(format!("Failed to register component: {e}")))
    }

    /// Loads every client component it can, and returns the ones that failed.
    pub async fn load_ssr_client_components(
        runtime: &Arc<JsExecutionRuntime>,
    ) -> Result<Vec<String>, RariError> {
        Self::load_ssr_client_components_from(Path::new(DIST_DIR), runtime).await
    }

    async fn load_ssr_client_components_from(
        dist_dir: &Path,
        runtime: &Arc<JsExecutionRuntime>,
    ) -> Result<Vec<String>, RariError> {
        let manifest_path = dist_dir.join("ssr").join("manifest.json");
        if !fs::try_exists(&manifest_path).await.unwrap_or(false) {
            return Ok(Vec::new());
        }

        let init_script = r"
            if (!globalThis['~rari']) {
                globalThis['~rari'] = {};
            }
            if (!globalThis['~rari'].ssrModules) {
                globalThis['~rari'].ssrModules = {};
            }
            globalThis['~rari'].failedSsrModules = [];
        ";
        runtime
            .broadcast_script("init_ssr_modules", init_script)
            .await
            .map_err(|e| RariError::internal(format!("Failed to initialize ssrModules: {e}")))?;

        let manifest_content = fs::read_to_string(&manifest_path)
            .await
            .map_err(|e| RariError::io(format!("Failed to read SSR manifest: {e}")))?;

        let manifest: serde_json::Value = serde_json::from_str(&manifest_content)
            .map_err(|e| RariError::internal(format!("Failed to parse SSR manifest: {e}")))?;

        let Some(entries) = manifest.as_object() else {
            return Ok(Vec::new());
        };

        let mut failed: Vec<String> = Vec::new();
        let mut to_import: Vec<(String, String)> = Vec::new();
        for (module_path, info) in entries {
            let bundle_path = info.get("bundlePath").and_then(|v| v.as_str()).unwrap_or_default();

            let component_file = dist_dir.join(bundle_path);
            let Ok(code) = fs::read_to_string(&component_file).await else {
                failed.push(module_path.clone());
                continue;
            };

            let canonical_path =
                fs::canonicalize(&component_file).await.unwrap_or_else(|_| component_file.clone());
            let module_specifier = path_to_file_url(&canonical_path);
            if let Err(e) = runtime.add_module_to_loader(&module_specifier, code).await {
                tracing::error!("Failed to add SSR module {}: {}", module_path, e);
                failed.push(module_path.clone());
                continue;
            }

            to_import.push((module_path.clone(), module_specifier));
        }

        for (module_path, module_specifier) in &to_import {
            let module_path = module_path.as_str();
            let module_path_json = serde_json::to_string(module_path).unwrap_or_default();

            let exports = entries
                .get(module_path)
                .and_then(|v| v.get("exports"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter().filter_map(|v| v.as_str()).map(String::from).collect::<Vec<_>>()
                })
                .unwrap_or_default();

            let register_script = format!(
                r"(async function() {{
                    try {{
                        const mod = await import({specifier});
                        if (!globalThis['~rari'] || !globalThis['~rari'].ssrModules) {{
                            console.error('[rari] SSR: globalThis[~rari].ssrModules not initialized');
                            throw new Error('globalThis[~rari].ssrModules not initialized');
                        }}
                        globalThis['~rari'].ssrModules[{path}] = mod;

                        const exports = {exports_json};
                        for (const exportName of exports) {{
                            const fullId = {path} + '#' + exportName;
                            globalThis['~rari'].ssrModules[fullId] = mod;
                        }}

                        return true;
                    }} catch (e) {{
                        console.error('[rari] SSR: Failed to import module ' + {path} + ':', e?.message || e);
                        globalThis['~rari']?.failedSsrModules?.push({path});
                        throw e instanceof Error ? e : new Error(String(e?.message || e));
                    }}
                }})()",
                specifier = serde_json::to_string(&module_specifier).unwrap_or_default(),
                path = module_path_json,
                exports_json = serde_json::to_string(&exports).unwrap_or_else(|_| "[]".to_string()),
            );

            if let Err(e) = runtime
                .broadcast_script(
                    &format!("ssr_load_{}.js", module_path.cow_replace('/', "_")),
                    &register_script,
                )
                .await
            {
                tracing::error!("Failed to load SSR module {}: {}", module_path, e);
                failed.push(module_path.to_string());
            }
        }

        let failed_imports = runtime
            .execute_script(
                "failed_ssr_modules".to_string(),
                "globalThis['~rari'].failedSsrModules".to_string(),
            )
            .await?;
        failed.extend(
            failed_imports
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|path| path.as_str().map(String::from)),
        );

        Ok(failed)
    }

    pub async fn load_client_reference_manifest(
        runtime: &Arc<JsExecutionRuntime>,
    ) -> Result<(), RariError> {
        let manifest_path =
            Path::new(DIST_DIR).join("server").join("client-reference-manifest.json");
        if !fs::try_exists(&manifest_path).await.unwrap_or(false) {
            return Ok(());
        }

        let manifest_content = fs::read_to_string(&manifest_path)
            .await
            .map_err(|e| RariError::io(format!("Failed to read client reference manifest: {e}")))?;

        let init_script = format!(
            r"(function() {{
                if (!globalThis['~rari']) {{
                    globalThis['~rari'] = {{}};
                }}
                globalThis['~rari'].clientReferenceManifest = {manifest_content};
            }})()"
        );

        runtime.broadcast_script("init_client_reference_manifest", &init_script).await.map_err(
            |e| RariError::internal(format!("Failed to initialize client reference manifest: {e}")),
        )?;

        Ok(())
    }

    async fn init_use_cache_build_id(
        renderer: &RenderEngine,
        manifest: &Value,
    ) -> Result<(), RariError> {
        let build_id = manifest
            .get("useCacheBuildId")
            .and_then(|value| value.as_str())
            .or_else(|| Config::get().and_then(|config| config.use_cache.build_id.as_deref()));

        let Some(build_id) = build_id else {
            return Ok(());
        };

        let build_id_json =
            serde_json::to_string(build_id).unwrap_or_else(|_| "\"development\"".to_string());

        let init_script = format!(
            r"(function() {{
                if (!globalThis['~rari']) {{
                    globalThis['~rari'] = {{}};
                }}
                globalThis['~rari'].useCacheBuildId = {build_id_json};
            }})()"
        );

        renderer.runtime.broadcast_script("init_use_cache_build_id", &init_script).await.map_err(
            |e| RariError::internal(format!("Failed to initialize use cache build id: {e}")),
        )?;

        Ok(())
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{env, fs};

    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    #[tokio::test]
    async fn a_client_component_that_failed_runs_again_only_from_a_new_file() {
        let dist = env::temp_dir().join(format!("rari-ssr-{}", Uuid::new_v4()));
        fs::create_dir_all(dist.join("ssr")).expect("create dist");
        let code = "if (!globalThis.ready) throw new Error('not ready')";
        let build = |name: &str| {
            fs::write(dist.join("ssr").join(name), code).expect("write bundle");
            let manifest = json!({ "src/a.tsx": { "bundlePath": format!("ssr/{name}") } });
            fs::write(dist.join("ssr/manifest.json"), manifest.to_string()).expect("manifest");
        };
        let runtime = Arc::new(JsExecutionRuntime::new(None));
        let load = || ComponentLoader::load_ssr_client_components_from(&dist, &runtime);

        build("first.js");
        let first = load().await.expect("first load");
        runtime.broadcast_script("ready", "globalThis.ready = true").await.expect("ready");
        let same_file = load().await.expect("same file");
        build("second.js");
        let new_file = load().await.expect("new file");
        let _ = fs::remove_dir_all(&dist);

        assert_eq!(first, ["src/a.tsx"]);
        assert_eq!(same_file, ["src/a.tsx"]);
        assert!(new_file.is_empty(), "{new_file:?}");
    }

    #[tokio::test]
    async fn client_components_that_fail_to_load_are_reported_and_the_rest_still_load() {
        let dist = env::temp_dir().join(format!("rari-ssr-{}", Uuid::new_v4()));
        fs::create_dir_all(dist.join("ssr")).expect("create dist");
        fs::write(dist.join("ssr/broken.js"), "window.scrollTo(0, 0)").expect("write broken");
        fs::write(dist.join("ssr/fine.js"), "export const Fine = 'fine'").expect("write fine");
        let manifest = json!({
            "src/broken.tsx": { "bundlePath": "ssr/broken.js", "exports": [] },
            "src/fine.tsx": { "bundlePath": "ssr/fine.js", "exports": ["Fine"] },
            "src/missing.tsx": { "bundlePath": "ssr/missing.js", "exports": [] },
        });
        fs::write(dist.join("ssr/manifest.json"), manifest.to_string()).expect("write manifest");
        let runtime = Arc::new(JsExecutionRuntime::new(None));

        let load = || ComponentLoader::load_ssr_client_components_from(&dist, &runtime);
        let mut failed = load().await.expect("load");
        failed.sort();
        let fine = runtime
            .execute_script(
                "read_fine".to_string(),
                "globalThis['~rari'].ssrModules['src/fine.tsx#Fine'].Fine".to_string(),
            )
            .await;
        fs::write(dist.join("ssr/fixed.js"), "export {}").expect("write fixed");
        let manifest = json!({ "src/broken.tsx": { "bundlePath": "ssr/fixed.js" } });
        fs::write(dist.join("ssr/manifest.json"), manifest.to_string()).expect("write manifest");
        let failed_after_fix = load().await.expect("load again");
        let _ = fs::remove_dir_all(&dist);

        assert_eq!(failed, ["src/broken.tsx", "src/missing.tsx"]);
        assert_eq!(fine.expect("fine loaded"), json!("fine"));
        assert!(failed_after_fix.is_empty(), "{failed_after_fix:?}");
    }
}
