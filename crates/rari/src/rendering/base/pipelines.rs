use std::sync::{Arc, OnceLock};

use deno_core::FastString;
use tokio::sync::OnceCell;

use super::constants::{
    ACTION_SCRIPT, LOAD_FULL_REACT_VENDORS_SCRIPT, LOAD_RSC_VENDORS_SCRIPT, ROUTE_COMPOSER_SCRIPT,
    RSC_RENDERER_SCRIPT, STREAMING_FIZZ_SCRIPT, STREAMING_PIPELINE_READY_CHECK,
};
use crate::{
    error::RariError,
    runtime::{JsExecutionRuntime, transpile::maybe_transpile_source},
};

type TranspiledScript = OnceLock<Result<String, String>>;

static RSC_RENDERER_JS: TranspiledScript = OnceLock::new();
static ROUTE_COMPOSER_JS: TranspiledScript = OnceLock::new();
static STREAMING_FIZZ_JS: TranspiledScript = OnceLock::new();
static ACTION_JS: TranspiledScript = OnceLock::new();

fn transpiled(
    cell: &'static TranspiledScript,
    name: &'static str,
    source: &'static str,
) -> Result<&'static str, RariError> {
    cell.get_or_init(|| {
        maybe_transpile_source(&FastString::from_static(name), FastString::from_static(source))
            .map(|(code, _)| code.to_string())
            .map_err(|e| e.to_string())
    })
    .as_deref()
    .map_err(|e| RariError::internal(format!("Failed to transpile {name}: {e}")))
}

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

    fn pipeline_scripts(
        mode: PipelineScripts,
    ) -> Result<Vec<(&'static str, &'static str)>, RariError> {
        let rsc_renderer = (
            "rsc_renderer.js",
            transpiled(&RSC_RENDERER_JS, "rsc_renderer.ts", RSC_RENDERER_SCRIPT)?,
        );
        let route_composer = (
            "route_composer.js",
            transpiled(&ROUTE_COMPOSER_JS, "route_composer.ts", ROUTE_COMPOSER_SCRIPT)?,
        );
        let action = ("action.js", transpiled(&ACTION_JS, "action.ts", ACTION_SCRIPT)?);
        Ok(match mode {
            PipelineScripts::Rsc => vec![rsc_renderer, route_composer, action],
            PipelineScripts::Streaming => vec![
                rsc_renderer,
                route_composer,
                (
                    "streaming_fizz.js",
                    transpiled(&STREAMING_FIZZ_JS, "streaming_fizz.ts", STREAMING_FIZZ_SCRIPT)?,
                ),
                action,
            ],
        })
    }

    pub(crate) fn streaming_scripts() -> Result<Vec<(&'static str, &'static str)>, RariError> {
        Self::pipeline_scripts(PipelineScripts::Streaming)
    }

    async fn load_pipeline_scripts(&self, mode: PipelineScripts) -> Result<(), RariError> {
        for (name, script) in Self::pipeline_scripts(mode)? {
            self.runtime
                .broadcast_script(name, script)
                .await
                .map_err(|e| RariError::internal(format!("Failed to load {name}: {e}")))?;
        }
        Ok(())
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use std::ptr;

    use super::{PipelineScripts, RenderPipelines};

    #[test]
    fn pipeline_scripts_are_transpiled_once() {
        let first = RenderPipelines::pipeline_scripts(PipelineScripts::Streaming).unwrap();
        let second = RenderPipelines::pipeline_scripts(PipelineScripts::Rsc).unwrap();

        for (name, script) in &first {
            assert!(name.ends_with(".js"));
            assert!(!script.contains(": unknown"), "{name} still has type annotations");
        }
        let composer = |scripts: &[(&'static str, &'static str)]| -> &'static str {
            scripts.iter().find(|(name, _)| *name == "route_composer.js").unwrap().1
        };
        assert!(ptr::eq(composer(&first), composer(&second)));
    }
}
