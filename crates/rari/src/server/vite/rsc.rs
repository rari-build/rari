#![expect(clippy::too_many_lines)]

use std::sync::Arc;

use axum::{extract::State, http::StatusCode, response::Json};
use cow_utils::CowUtils;
use serde_json::Value;
use tokio::{fs, time};

use crate::{
    error::RariError,
    rendering::base::run_with_renderer_result,
    rsc::extract_dependencies,
    runtime::factory::component_ops::is_esm_code,
    server::{
        RegisterClientRequest, RegisterRequest, ServerState, error_response,
        host::utils::{
            component::get_dist_path_for_component,
            path_validation::{normalize_component_path, validate_component_path},
        },
    },
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum DistReloadOutcome {
    Reloaded,
    Unchanged,
}

#[axum::debug_handler]
pub async fn register_component(
    State(state): State<ServerState>,
    Json(request): Json<RegisterRequest>,
) -> Result<Json<Value>, StatusCode> {
    let result = {
        let renderer = Arc::clone(&state.renderer);
        let component_id = request.component_id.clone();
        let component_code = request.component_code.clone();
        run_with_renderer_result(renderer, move |renderer| async move {
            renderer.register_component(&component_id, &component_code).await?;

            let is_client = {
                let registry = renderer.component_registry.lock();
                registry.is_client_reference(&component_id)
            };

            if is_client {
                let component_id_json = serde_json::to_string(&component_id).map_err(|e| {
                    RariError::internal(format!("Failed to serialize component_id: {e}"))
                })?;
                let mark_script = format!(
                    r"(function() {{
                        const module = globalThis['~rsc']?.modules?.[{component_id_json}];
                        const comp = module?.default;
                        if (comp && typeof comp === 'function') {{
                            comp['~isClientComponent'] = true;
                            comp['~clientComponentId'] = {component_id_json};
                        }}
                    }})()"
                );

                if let Err(e) = renderer
                    .runtime
                    .broadcast_script(
                        &format!("mark_client_{}.js", component_id.cow_replace('/', "_")),
                        &mark_script,
                    )
                    .await
                {
                    tracing::error!("Failed to mark {} as client component: {}", component_id, e);
                }
            }

            Ok(())
        })
        .await
    };

    match result {
        Ok(()) => Ok(Json(serde_json::json!({
            "success": true,
            "component_id": request.component_id
        }))),
        Err(e) => {
            tracing::error!("Failed to register component {}: {}", request.component_id, e);
            Err(error_response::status(&e))
        }
    }
}

#[axum::debug_handler]
pub async fn register_client_component(
    State(state): State<ServerState>,
    Json(request): Json<RegisterClientRequest>,
) -> Result<Json<Value>, StatusCode> {
    {
        let renderer = state.renderer.lock().await;
        renderer.register_client_component(
            &request.component_id,
            &request.file_path,
            &request.export_name,
        );
    }

    Ok(Json(serde_json::json!({
        "success": true,
        "component_id": request.component_id
    })))
}

pub async fn reload_component_from_dist(
    state: &ServerState,
    file_path: &str,
    component_id: &str,
) -> Result<DistReloadOutcome, RariError> {
    let normalized_path = normalize_component_path(file_path);

    if let Err(e) = validate_component_path(&normalized_path) {
        tracing::error!(
            component_id = component_id,
            file_path = file_path,
            normalized_path = %normalized_path,
            error = %e,
            "Component path validation failed"
        );
        return Err(RariError::validation(format!("Path validation error: {e}")));
    }

    let file_path = &normalized_path;

    let dist_path = match get_dist_path_for_component(file_path) {
        Ok(path) => path,
        Err(e) => {
            tracing::error!(
                component_id = component_id,
                file_path = file_path,
                error = %e,
                "Failed to resolve dist path for component"
            );
            return Err(RariError::internal(format!("Path resolution error: {e}")));
        }
    };

    if !fs::try_exists(&dist_path).await.unwrap_or(false) {
        return Err(RariError::not_found(format!(
            "Dist file not found: {}. Vite may not have finished building yet. Last known good version will be preserved.",
            dist_path.display()
        )));
    }

    let mut dist_code = match fs::read_to_string(&dist_path).await {
        Ok(code) => code,
        Err(e) => {
            tracing::error!(
                component_id = component_id,
                dist_path = %dist_path.display(),
                error = %e,
                error_kind = ?e.kind(),
                "Failed to read dist file. Last known good version will be preserved."
            );
            return Err(RariError::io(format!(
                "Failed to read dist file {}: {}. Last known good version will be preserved.",
                dist_path.display(),
                e
            )));
        }
    };

    let existing_source = {
        let renderer = state.renderer.lock().await;
        let registry = renderer.component_registry.lock();
        registry.get_component(component_id).map(|c| c.transformed_source.clone())
    };

    if let Some(existing) = existing_source.as_ref()
        && dist_code == *existing
    {
        for delay_ms in [50_u64, 100, 200, 400] {
            time::sleep(time::Duration::from_millis(delay_ms)).await;
            match fs::read_to_string(&dist_path).await {
                Ok(code) if code != *existing => {
                    dist_code = code;
                    break;
                }
                Ok(code) => dist_code = code,
                Err(e) => {
                    tracing::error!(
                        component_id = component_id,
                        dist_path = %dist_path.display(),
                        error = %e,
                        "Failed to re-read dist file after retry"
                    );
                    return Err(RariError::io(format!("Failed to re-read dist file: {e}")));
                }
            }
        }

        if dist_code == *existing {
            return Ok(DistReloadOutcome::Unchanged);
        }
    }

    {
        let renderer = state.renderer.lock().await;
        let mut registry = renderer.component_registry.lock();
        registry.mark_module_stale(component_id);
    }

    let dist_path_display = dist_path.display().to_string();
    let is_esm = is_esm_code(&dist_code);
    let component_id = component_id.to_string();
    let renderer = Arc::clone(&state.renderer);

    run_with_renderer_result(renderer, move |renderer| async move {
        if let Err(e) = renderer.runtime.load_component_code(&component_id, &dist_code).await {
            tracing::error!(
                component_id = component_id.as_str(),
                dist_path = %dist_path_display,
                error = %e,
                "Failed to load component code during reload. Last known good version will be preserved."
            );
            return Err(e);
        }

        if is_esm {
            let dependencies = extract_dependencies(&dist_code);

            {
                let mut registry = renderer.component_registry.lock();

                registry.remove_component(&component_id);

                match registry.register_component(
                    &component_id,
                    &dist_code,
                    dist_code.clone(),
                    dependencies.into_iter().collect(),
                ) {
                    Ok(()) => {
                        registry.mark_component_loaded(&component_id);
                        registry.mark_component_initially_loaded(&component_id);
                    }
                    Err(e) => {
                        tracing::error!(
                            component_id = component_id.as_str(),
                            error = %e,
                            "Failed to register component during HMR reload"
                        );
                        registry.remove_component(&component_id);
                        return Err(RariError::internal(format!("Failed to register component: {e}")));
                    }
                }
            }
        }

        Ok(())
    })
    .await?;

    Ok(DistReloadOutcome::Reloaded)
}

#[axum::debug_handler]
pub async fn health_check() -> Result<Json<Value>, StatusCode> {
    Ok(Json(serde_json::json!({
        "status": "ok",
        "service": "rari-rsc-server"
    })))
}
