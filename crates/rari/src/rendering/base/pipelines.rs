use std::sync::Arc;

use tokio::sync::OnceCell;

use super::constants::{
    ACTION_SCRIPT, FIZZ_RENDER_SCRIPT, LOAD_FULL_REACT_VENDORS_SCRIPT, LOAD_RSC_VENDORS_SCRIPT,
    ROUTE_COMPOSER_SCRIPT, RSC_RENDERER_SCRIPT, STREAMING_FIZZ_SCRIPT,
    STREAMING_PIPELINE_READY_CHECK,
};
use crate::{error::RariError, runtime::JsExecutionRuntime};

#[derive(Clone, Copy)]
enum PipelineScripts {
    Rsc,
    Streaming,
}

pub struct RenderPipelines {
    runtime: Arc<JsExecutionRuntime>,
    streaming: OnceCell<()>,
    rsc: OnceCell<()>,
}

impl RenderPipelines {
    pub fn new(runtime: Arc<JsExecutionRuntime>) -> Self {
        Self { runtime, streaming: OnceCell::new(), rsc: OnceCell::new() }
    }

    pub fn runtime(&self) -> &Arc<JsExecutionRuntime> {
        &self.runtime
    }

    pub async fn ensure_rsc_pipeline(&self) -> Result<(), RariError> {
        self.rsc.get_or_try_init(|| async { self.load_rsc_pipeline().await }).await?;
        Ok(())
    }

    pub async fn ensure_streaming_pipeline(&self) -> Result<(), RariError> {
        self.streaming.get_or_try_init(|| async { self.load_streaming_pipeline().await }).await?;
        Ok(())
    }

    pub(crate) async fn preload_streaming_pipeline(&self) -> Result<bool, RariError> {
        if !self.try_load_full_react_vendors().await? {
            return Ok(false);
        }
        self.load_pipeline_scripts(PipelineScripts::Streaming).await?;
        let _ = self.streaming.set(());
        let _ = self.rsc.set(());
        Ok(true)
    }

    async fn load_rsc_pipeline(&self) -> Result<(), RariError> {
        self.runtime
            .broadcast_script("<load_react_server>", LOAD_RSC_VENDORS_SCRIPT)
            .await
            .map_err(|e| {
                RariError::internal(format!("Failed to load React Server renderer: {e}"))
            })?;

        self.load_pipeline_scripts(PipelineScripts::Rsc).await?;

        let ready = self
            .runtime
            .execute_script(
                "<check_rsc>".to_string(),
                "typeof globalThis.renderToRsc === 'function' && typeof globalThis['~rari']?.composeRoute === 'function' && typeof globalThis['~rari']?.createPageElement === 'function' && typeof globalThis['~rari']?.wrapLayoutReuse === 'function' && typeof globalThis['~rari']?.stampLayoutPath === 'function'".to_string(),
            )
            .await
            .map_err(|e| {
                RariError::internal(format!("Failed to verify React Server renderer: {e}"))
            })?;
        if ready.as_bool() != Some(true) {
            return Err(RariError::internal(
                "React Server renderer module failed to initialize".to_string(),
            ));
        }
        Ok(())
    }

    async fn load_streaming_pipeline(&self) -> Result<(), RariError> {
        if !self.try_load_full_react_vendors().await? {
            return Err(RariError::internal(
                "React vendor modules failed to initialize".to_string(),
            ));
        }
        self.load_pipeline_scripts(PipelineScripts::Streaming).await?;

        let ready = self
            .runtime
            .execute_script(
                "verify_streaming_fizz".to_string(),
                STREAMING_PIPELINE_READY_CHECK.to_string(),
            )
            .await?;
        if ready.as_bool() != Some(true) {
            return Err(RariError::internal(
                "Streaming Fizz pipeline loaded but render functions are unavailable".to_string(),
            ));
        }
        Ok(())
    }

    async fn try_load_full_react_vendors(&self) -> Result<bool, RariError> {
        self.runtime
            .broadcast_script("setup_react_vendors", LOAD_FULL_REACT_VENDORS_SCRIPT)
            .await
            .map_err(|e| RariError::internal(format!("Failed to load React vendors: {e}")))?;
        let result = self
            .runtime
            .execute_script(
                "check_react_vendors".to_string(),
                "typeof globalThis['~reactServer']?.renderToPipeableStream === 'function'"
                    .to_string(),
            )
            .await
            .map_err(|e| RariError::internal(format!("Failed to load React vendors: {e}")))?;

        Ok(result.as_bool() == Some(true))
    }

    fn pipeline_scripts(mode: PipelineScripts) -> &'static [(&'static str, &'static str)] {
        match mode {
            PipelineScripts::Rsc => &[
                ("rsc_renderer.ts", RSC_RENDERER_SCRIPT),
                ("route_composer.ts", ROUTE_COMPOSER_SCRIPT),
                ("action.ts", ACTION_SCRIPT),
            ],
            PipelineScripts::Streaming => &[
                ("fizz_render.ts", FIZZ_RENDER_SCRIPT),
                ("rsc_renderer.ts", RSC_RENDERER_SCRIPT),
                ("route_composer.ts", ROUTE_COMPOSER_SCRIPT),
                ("streaming_fizz.ts", STREAMING_FIZZ_SCRIPT),
                ("action.ts", ACTION_SCRIPT),
            ],
        }
    }

    pub(crate) fn streaming_scripts() -> &'static [(&'static str, &'static str)] {
        Self::pipeline_scripts(PipelineScripts::Streaming)
    }

    async fn load_pipeline_scripts(&self, mode: PipelineScripts) -> Result<(), RariError> {
        for (name, script) in Self::pipeline_scripts(mode) {
            self.runtime
                .broadcast_script(name, script)
                .await
                .map_err(|e| RariError::internal(format!("Failed to load {name}: {e}")))?;
        }
        Ok(())
    }
}
