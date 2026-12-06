use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use parking_lot::Mutex;

use super::{
    constants::{
        LOAD_FULL_REACT_VENDORS_SCRIPT, LOAD_RSC_VENDORS_SCRIPT, component_registration_script,
    },
    pipelines::RenderPipelines,
};
use crate::{
    error::RariError,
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
                })()",
            )
            .await?;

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

        for (name, script) in RenderPipelines::streaming_scripts()? {
            runtime
                .execute_script(format!("resync_{name}"), script.to_string())
                .await
                .map_err(|e| RariError::internal(format!("resync: {name} failed: {e}")))?;
        }

        let components: Vec<(String, String)> = {
            let registry = self.component_registry.lock();
            registry
                .get_loaded_component_ids()
                .into_iter()
                .filter_map(|id| {
                    let component = registry.get_component(&id)?;
                    Some((id, component.transformed_source.clone()))
                })
                .collect()
        };

        for (component_id, transformed_source) in components {
            let module_specifier = component_module_specifier(&component_id);
            runtime.add_module_to_loader(&module_specifier, transformed_source).await?;
            runtime
                .execute_script(
                    format!("resync_register_{component_id}.js"),
                    component_registration_script(&module_specifier, &component_id),
                )
                .await?;
        }

        Ok(())
    }

    pub async fn register_component(
        &self,
        component_id: &str,
        component_code: &str,
    ) -> Result<(), RariError> {
        let module_specifier = component_module_specifier(component_id);
        self.runtime.add_module_to_loader(&module_specifier, component_code.to_string()).await?;
        self.runtime
            .broadcast_script(
                &format!("register_{component_id}.js"),
                &component_registration_script(&module_specifier, component_id),
            )
            .await?;

        let dependencies = rsc::extract_dependencies(component_code);
        let mut registry = self.component_registry.lock();
        registry.register_component(
            component_id,
            component_code,
            component_code.to_string(),
            dependencies.into_iter().collect(),
        )?;
        registry.mark_component_loaded(component_id);
        registry.mark_component_initially_loaded(component_id);
        Ok(())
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
}

fn component_module_specifier(component_id: &str) -> String {
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("file:///rari_component/{component_id}.js?v={timestamp}")
}
