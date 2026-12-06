use std::{
    env,
    fmt::Write,
    path::{Path, PathBuf},
    string::ToString,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use cow_utils::CowUtils;
use parking_lot::Mutex;
use rustc_hash::FxHashSet;
use tokio::fs;

use super::{
    constants::{
        EXTENSION_CHECKS, LOAD_FULL_REACT_VENDORS_SCRIPT, LOAD_RSC_VENDORS_SCRIPT,
        module_registration_script_from_import,
    },
    pipelines::RenderPipelines,
    utils::transform_imports_for_hmr,
};
use crate::{
    error::RariError,
    rendering::base::loader::{RscJsLoader, RscModuleOperation},
    rsc::{self, ComponentRegistry},
    runtime::{JsExecutionRuntime, factory::JsRuntimeInterface},
    server::config::Config,
};

pub struct RscRenderer {
    pub(crate) runtime: Arc<JsExecutionRuntime>,
    pub(crate) timeout_ms: u64,
    pub(crate) initialized: bool,
    pub(crate) component_registry: Arc<Mutex<ComponentRegistry>>,
    pub(crate) pipelines: Arc<RenderPipelines>,
}

impl RscRenderer {
    pub fn new(runtime: Arc<JsExecutionRuntime>) -> Self {
        Self {
            pipelines: Arc::new(RenderPipelines::new(Arc::clone(&runtime))),
            runtime,
            timeout_ms: 30000,
            initialized: false,
            component_registry: Arc::new(Mutex::new(ComponentRegistry::new())),
        }
    }

    #[must_use]
    pub fn with_timeout(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = timeout_ms;
        self
    }

    pub async fn initialize(&mut self) -> Result<(), RariError> {
        if self.initialized {
            return Ok(());
        }

        self.runtime
            .broadcast_script(
                "init_rsc_namespace",
                r"(function() {
                    if (!globalThis['~rsc']) globalThis['~rsc'] = {};
                    if (!globalThis['~rsc'].modules) globalThis['~rsc'].modules = {};
                    if (!globalThis['~rsc'].functions) globalThis['~rsc'].functions = {};
                })()",
            )
            .await?;

        self.runtime.broadcast_script("extension-checks", EXTENSION_CHECKS).await?;

        match self.pipelines.preload_streaming_pipeline().await {
            Ok(true) => {}
            Ok(false) => {
                tracing::warn!("React Fizz module load returned failure");
            }
            Err(e) => {
                tracing::warn!(
                    "Failed to load React Fizz renderer, falling back to custom HTML renderer: {e}"
                );
            }
        }

        self.initialized = true;

        Ok(())
    }

    pub async fn ensure_rsc_pipeline(&self) -> Result<(), RariError> {
        self.pipelines.ensure_rsc_pipeline().await
    }

    pub async fn ensure_streaming_pipeline(&self) -> Result<(), RariError> {
        self.pipelines.ensure_streaming_pipeline().await
    }

    pub async fn resync_slot(&self, runtime: Arc<dyn JsRuntimeInterface>) -> Result<(), RariError> {
        if let Some(config) = Config::get() {
            runtime
                .execute_script(
                    "resync_inject_image_size_config".to_string(),
                    config.images.runtime_size_config_inject_script(),
                )
                .await
                .map_err(|e| {
                    RariError::internal(format!("resync: inject imageSizeConfig failed: {e}"))
                })?;
        }

        let vendors = runtime
            .execute_script(
                "<resync_load_react_server>".to_string(),
                LOAD_RSC_VENDORS_SCRIPT.to_string(),
            )
            .await
            .map_err(|e| RariError::internal(format!("resync: load RSC vendors failed: {e}")))?;
        if vendors.as_bool() == Some(false) {
            let _ = runtime
                .execute_script(
                    "resync_setup_react_vendors".to_string(),
                    LOAD_FULL_REACT_VENDORS_SCRIPT.to_string(),
                )
                .await?;
        }

        for (name, script) in RenderPipelines::streaming_scripts() {
            runtime
                .execute_script(format!("resync_{name}"), script.to_string())
                .await
                .map_err(|e| RariError::internal(format!("resync: {name} failed: {e}")))?;
        }

        let components: Vec<(String, String, Vec<String>)> = {
            let registry = self.component_registry.lock();
            registry
                .get_loaded_component_ids()
                .into_iter()
                .filter_map(|id| {
                    let component = registry.get_component(&id)?;
                    Some((
                        id,
                        component.transformed_source.clone(),
                        component.dependencies.iter().cloned().collect(),
                    ))
                })
                .collect()
        };

        for (component_id, transformed_source, dependencies) in components {
            let module_specifier_js = format!("file:///rari_component/{component_id}.js");
            runtime.add_module_to_loader(&module_specifier_js, transformed_source).await?;

            let dependencies_json =
                serde_json::to_string(&dependencies).unwrap_or_else(|_| "[]".to_string());
            let register_exports_script = RscJsLoader::create_module_operation_script(
                &component_id,
                RscModuleOperation::Register { dependencies_json },
            );
            runtime
                .execute_script(
                    format!("resync_register_exports_{component_id}.js"),
                    register_exports_script,
                )
                .await?;

            let load_script = RscJsLoader::create_module_operation_script(
                &component_id,
                RscModuleOperation::Load { module_specifier: module_specifier_js },
            );
            runtime.execute_script(format!("resync_load_{component_id}.js"), load_script).await?;
        }

        Ok(())
    }

    pub async fn register_component(
        &self,
        component_id: &str,
        component_code: &str,
    ) -> Result<(), RariError> {
        let dependencies = rsc::extract_dependencies(component_code);

        for dep in &dependencies {
            let dep_owned = dep.clone();
            if let Err(e) = self.register_dependency_if_needed(dep_owned).await {
                tracing::error!(
                    "[rari] RSC: Failed to register dependency '{dep}' for component '{component_id}': {e}"
                );
            }
        }

        self.register_component_without_loading(component_id, component_code).await?;

        self.load_all_components().await?;

        Ok(())
    }

    pub async fn clear_component_module_cache(
        &mut self,
        component_id: &str,
    ) -> Result<(), RariError> {
        {
            let mut registry = self.component_registry.lock();
            registry.remove_component(component_id);
            registry.mark_component_not_loaded(component_id);
        }

        self.runtime.clear_module_loader_caches(component_id).await?;

        self.runtime.invalidate_component(component_id).await?;

        Ok(())
    }

    fn is_react_component_file(content: &str) -> bool {
        let has_jsx =
            content.contains('<') && content.contains('>') && !content.contains("</script>");
        let has_react_import = content.contains("import")
            && (content.contains("from 'react'")
                || content.contains("from \"react\"")
                || content.contains("React"));
        let has_client_directive =
            content.contains("'use client'") || content.contains("\"use client\"");
        let has_component_export = content.contains("export default function")
            || content.contains("export default async function");

        has_jsx || has_client_directive || (has_react_import && has_component_export)
    }

    async fn register_dependency_if_needed(&self, dep: String) -> Result<(), RariError> {
        let mut stack: Vec<String> = vec![dep];
        let mut visited: FxHashSet<String> = FxHashSet::default();

        let base_path = env::current_dir().unwrap_or_default();
        let src_dir = base_path.join("src");
        let extensions = [".ts", ".tsx", ".js", ".jsx"];

        while let Some(current) = stack.pop() {
            if !visited.insert(current.clone()) {
                continue;
            }

            if !current.starts_with("./") && !current.starts_with("../") {
                continue;
            }

            let clean_dep = current.trim_start_matches("./").trim_start_matches("../");

            let mut resolved_path_candidates: Vec<PathBuf> = Vec::new();
            if current.starts_with("../") {
                let up_count = current.matches("../").count();
                let remaining_path = current.cow_replacen("../", "", up_count).into_owned();
                if up_count == 1 {
                    resolved_path_candidates.push(src_dir.join(&remaining_path));
                } else if up_count == 2 {
                    resolved_path_candidates.push(base_path.join(&remaining_path));
                }
            } else if current.starts_with("./") {
                resolved_path_candidates.push(src_dir.join("components").join(clean_dep));
                resolved_path_candidates.push(src_dir.join(clean_dep));
            }

            let mut potential_paths: Vec<PathBuf> = Vec::new();
            for base_path_candidate in &resolved_path_candidates {
                for ext in &extensions {
                    potential_paths.push(base_path_candidate.with_extension(&ext[1..]));
                }
                for ext in &extensions {
                    potential_paths.push(base_path_candidate.join(format!("index{ext}")));
                }
            }

            for potential_path in &potential_paths {
                if potential_path.exists() {
                    if let Ok(content) = fs::read_to_string(potential_path).await {
                        let dep_component_id = potential_path
                            .file_stem()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .to_string();

                        let path_components: Vec<&str> = potential_path
                            .strip_prefix(base_path.join("src"))
                            .unwrap_or(potential_path)
                            .components()
                            .filter_map(|c| c.as_os_str().to_str())
                            .collect();

                        let unique_dep_id = if path_components.len() > 1 {
                            format!(
                                "{}_{}",
                                path_components[0..path_components.len() - 1].join("_"),
                                dep_component_id
                            )
                        } else {
                            dep_component_id.clone()
                        };

                        let already_registered = {
                            let registry = self.component_registry.lock();
                            registry.is_component_registered(&unique_dep_id)
                        };

                        if !already_registered && Self::is_react_component_file(&content) {
                            let sub_dependencies = rsc::extract_dependencies(&content);
                            for sub_dep in sub_dependencies {
                                stack.push(sub_dep);
                            }
                            self.register_component_without_loading(&unique_dep_id, &content)
                                .await?;
                        }
                    }
                    break;
                }
            }
        }

        Ok(())
    }

    async fn register_component_without_loading(
        &self,
        component_id: &str,
        component_code: &str,
    ) -> Result<(), RariError> {
        let transformed_module_code = component_code.to_string();

        let dependencies = rsc::extract_dependencies(component_code);

        {
            let mut registry = self.component_registry.lock();
            let _ = registry.register_component(
                component_id,
                component_code,
                transformed_module_code.clone(),
                dependencies.clone().into_iter().collect(),
            );
        }

        let timestamp =
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        let module_specifier = format!("file:///rari_component/{component_id}.js?v={timestamp}");

        if let Err(e) = self
            .runtime
            .add_module_to_loader(&module_specifier, transformed_module_code.clone())
            .await
        {
            return Err(RariError::js_execution(format!(
                "Failed to add self-registering module for component '{component_id}' to loader: {e}"
            )));
        }

        let dependencies_json =
            serde_json::to_string(&dependencies.into_iter().collect::<Vec<_>>())
                .unwrap_or_else(|_| "[]".to_string());
        let register_exports_script = RscJsLoader::create_module_operation_script(
            component_id,
            RscModuleOperation::Register { dependencies_json },
        );

        self.runtime
            .broadcast_script(
                &format!("register_exports_{component_id}.js"),
                &register_exports_script,
            )
            .await?;

        Ok(())
    }

    async fn load_all_components(&self) -> Result<(), RariError> {
        let components_to_load = {
            let registry = self.component_registry.lock();
            registry.get_unloaded_components_in_order()
        };

        if components_to_load.is_empty() {
            return Ok(());
        }

        for component_id in &components_to_load {
            let (transformed_source, dependencies) = {
                let registry = self.component_registry.lock();
                let component = registry.get_component(component_id).ok_or_else(|| {
                    RariError::not_found(format!("Component not found: {component_id}"))
                })?;

                (component.transformed_source.clone(), component.dependencies.clone())
            };

            let module_specifier_js = format!("file:///rari_component/{component_id}.js");

            self.runtime.add_module_to_loader(&module_specifier_js, transformed_source).await?;

            let dependencies_json =
                serde_json::to_string(&dependencies.into_iter().collect::<Vec<_>>())
                    .unwrap_or_else(|_| "[]".to_string());
            let register_exports_script = RscJsLoader::create_module_operation_script(
                component_id,
                RscModuleOperation::Register { dependencies_json },
            );

            self.runtime
                .broadcast_script(
                    &format!("register_exports_{component_id}.js"),
                    &register_exports_script,
                )
                .await?;
        }

        for component_id in &components_to_load {
            let module_specifier_js = format!("file:///rari_component/{component_id}.js");

            let load_script = RscJsLoader::create_module_operation_script(
                component_id,
                RscModuleOperation::Load { module_specifier: module_specifier_js },
            );

            match self
                .runtime
                .broadcast_script(&format!("load_{component_id}.js"), &load_script)
                .await
            {
                Ok(()) => {
                    let verify_script = Self::create_component_verification_script(component_id);
                    self.execute_verification_script(component_id, verify_script).await?;

                    let mut registry = self.component_registry.lock();
                    registry.mark_component_loaded(component_id);
                }
                Err(e) => {
                    return Err(RariError::js_execution(format!(
                        "Failed to load self-registering module for component '{component_id}': {e}"
                    )));
                }
            }
        }

        Ok(())
    }

    fn create_component_verification_script(component_id: &str) -> String {
        let hashed_component_id = format!("Component_{}", rsc::hash_string(component_id));
        RscJsLoader::create_component_verification_script(component_id, &hashed_component_id)
    }

    async fn execute_verification_script(
        &self,
        component_id: &str,
        verify_script: String,
    ) -> Result<(), RariError> {
        let checked_script = format!(
            r"(function() {{
                const result = {verify_script};
                if (!result || result.success !== true) {{
                    throw new Error(String(result?.details || result?.error || 'verification failed'));
                }}
                return true;
            }})()"
        );

        self.runtime
            .broadcast_script(&format!("verify_{component_id}.js"), &checked_script)
            .await
            .map_err(|e| {
                RariError::js_execution(format!(
                    "Component verification failed for '{component_id}': {e}"
                ))
            })
    }

    pub fn component_exists(&self, component_id: &str) -> bool {
        let registry = self.component_registry.lock();
        registry.get_component(component_id).is_some()
    }

    pub fn register_client_component(
        &self,
        component_id: &str,
        file_path: &str,
        export_name: &str,
    ) {
        let mut registry = self.component_registry.lock();
        registry.register_client_reference(component_id, file_path, export_name);
    }

    pub fn list_components(&self) -> Vec<String> {
        let registry = self.component_registry.lock();
        registry.list_component_ids()
    }

    pub async fn ensure_component_loaded(&self, component_id: &str) -> Result<(), RariError> {
        self.ensure_component_loaded_with_force(component_id, false).await
    }

    #[expect(clippy::too_many_lines)]
    pub async fn ensure_component_loaded_with_force(
        &self,
        component_id: &str,
        force_reload: bool,
    ) -> Result<(), RariError> {
        let is_loaded = {
            let registry = self.component_registry.lock();
            registry.is_component_loaded(component_id)
        };
        if is_loaded && !force_reload {
            return Ok(());
        }

        let is_registered = {
            let registry = self.component_registry.lock();
            registry.is_component_registered(component_id)
        };

        if !is_registered {
            let dist_path = Path::new("dist/server").join(format!("{component_id}.js"));

            if dist_path.exists() {
                let component_code = fs::read_to_string(&dist_path).await.map_err(|e| {
                    RariError::io(format!(
                        "Failed to read component file {}: {}",
                        dist_path.display(),
                        e
                    ))
                })?;

                let dependencies = rsc::extract_dependencies(&component_code);

                {
                    let mut registry = self.component_registry.lock();
                    registry
                        .register_component(
                            component_id,
                            &component_code,
                            component_code.clone(),
                            dependencies.into_iter().collect(),
                        )
                        .map_err(|e| {
                            RariError::internal(format!("Failed to register component: {e}"))
                        })?;
                }
            } else {
                tracing::error!("Component file not found: {}", dist_path.display());
                return Err(RariError::not_found(format!(
                    "Component not registered and file not found: {component_id}"
                )));
            }
        }

        let (transformed_source, dependencies) = {
            let registry = self.component_registry.lock();
            let component = registry.get_component(component_id).ok_or_else(|| {
                RariError::not_found(format!("Component not registered: {component_id}"))
            })?;
            (component.transformed_source.clone(), component.dependencies.clone())
        };

        let timestamp =
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();

        let module_specifier_js = if force_reload {
            format!("file:///rari_component/{component_id}.js")
        } else {
            format!("file:///rari_component/{component_id}.js?v={timestamp}")
        };

        self.runtime.add_module_to_loader(&module_specifier_js, transformed_source.clone()).await?;

        let needs_initial_load = !force_reload;

        if needs_initial_load {
            self.runtime.load_and_evaluate_module(component_id).await.map_err(|e| {
                RariError::js_execution(format!(
                    "Failed to load/evaluate ES module for component '{component_id}' (specifier: '{module_specifier_js}'): {e}"
                ))
            })?;

            let register_from_import_script =
                module_registration_script_from_import(&module_specifier_js, component_id);

            self.runtime
                .broadcast_script(
                    &format!("load_from_import_{component_id}.js"),
                    &register_from_import_script,
                )
                .await
                .map_err(|e| {
                    RariError::js_execution(format!(
                        "Failed to register module namespace for component '{component_id}': {e}"
                    ))
                })?;

            self.component_registry.lock().mark_component_initially_loaded(component_id);
        } else {
            // HMR reload: Skip V8 ES module system entirely to avoid "Module already evaluated" crashes
        }

        let dependencies_json =
            serde_json::to_string(&dependencies.into_iter().collect::<Vec<_>>())
                .unwrap_or_else(|_| "[]".to_string());
        let register_exports_script = RscJsLoader::create_module_operation_script(
            component_id,
            RscModuleOperation::Register { dependencies_json },
        );

        self.runtime
            .broadcast_script(
                &format!("register_exports_{component_id}.js"),
                &register_exports_script,
            )
            .await?;

        if force_reload {
            let mut transformed_source_safe = transformed_source.clone();

            if transformed_source_safe.contains("export default async function") {
                transformed_source_safe = transformed_source_safe
                    .cow_replace("export default async function", "async function")
                    .into_owned();
            } else if transformed_source_safe.contains("export default function") {
                transformed_source_safe = transformed_source_safe
                    .cow_replace("export default function", "function")
                    .into_owned();
            } else {
                transformed_source_safe =
                    transformed_source_safe.cow_replace("export default ", "").into_owned();
            }

            transformed_source_safe = transformed_source_safe
                .cow_replace("export const metadata =", "const metadata =")
                .cow_replace("export const ", "const ")
                .cow_replace("export function ", "function ")
                .cow_replace("export async function ", "async function ")
                .cow_replace("export {", "// export {")
                .cow_replace("export *", "// export *")
                .into_owned();

            transformed_source_safe = transformed_source_safe
                .cow_replace("\"use module\";", "")
                .cow_replace("'use module';", "")
                .into_owned();

            let import_transformed_source = transform_imports_for_hmr(&transformed_source_safe);
            let mut eval_safe_source = import_transformed_source;

            let _ = write!(
                eval_safe_source,
                r"

globalThis.{component_id} = {component_id};
if (!globalThis['~rsc']) globalThis['~rsc'] = {{}};
globalThis['~rsc'].functions = globalThis['~rsc'].functions || {{}};
globalThis['~rsc'].functions['{component_id}'] = {component_id};
"
            );

            let execution_result = self
                .runtime
                .broadcast_script(&format!("direct_execution_{component_id}.js"), &eval_safe_source)
                .await;

            if let Err(e) = execution_result {
                tracing::error!(
                    "HMR wrapper script execution failed for component '{}': {:?}",
                    component_id,
                    e
                );
                return Err(e);
            }
        }

        let post_register_script = RscJsLoader::create_module_operation_script(
            component_id,
            RscModuleOperation::PostRegister,
        );
        self.runtime
            .broadcast_script(&format!("post_register_{component_id}.js"), &post_register_script)
            .await?;

        let verify_script = Self::create_component_verification_script(component_id);
        self.execute_verification_script(component_id, verify_script).await?;
        {
            let mut registry = self.component_registry.lock();
            registry.mark_component_loaded(component_id);
        }
        Ok(())
    }
}
