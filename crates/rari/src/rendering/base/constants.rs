pub const ACTION_SCRIPT: &str = concat!(
    include_str!("js/stream_utils.ts"),
    include_str!("js/action_fn_resolver.ts"),
    include_str!("js/action_flight_shared.ts"),
    include_str!("js/action_handler.ts"),
    include_str!("js/action_flight_encode.ts"),
);

pub const ROUTE_COMPOSER_SCRIPT: &str = concat!(
    include_str!("../layout/js/layout_reuse.ts"),
    "\n",
    include_str!("../layout/js/route_composer.ts"),
);
pub const STREAMING_FIZZ_SCRIPT: &str = include_str!("../layout/js/streaming_fizz.ts");
pub const FLIGHT_RENDERER_SCRIPT: &str =
    concat!(include_str!("js/stream_utils.ts"), include_str!("js/flight_renderer.ts"),);

pub const STREAMING_PIPELINE_READY_CHECK: &str = "typeof globalThis['~rari']?.renderStreamingDocument === 'function' \
        && typeof globalThis['~rari']?.renderStaticDocument === 'function' \
        && typeof globalThis['~rari']?.composeRoute === 'function' \
        && typeof globalThis['~rari']?.createPageElement === 'function' \
        && typeof globalThis['~rari']?.wrapLayoutReuse === 'function' \
        && typeof globalThis['~rari']?.stampLayoutPath === 'function'";

fn js_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn component_loader_script(method: &str, module_specifier: &str, id: &str) -> String {
    let specifier_json = js_string(module_specifier);
    let id_json = js_string(id);
    format!(
        r"(async function () {{
  const result = await globalThis['~rari'].componentLoader.{method}({specifier_json}, {id_json});
  if (result?.success !== true) throw new Error(result?.error ?? '{method} failed');
  return result;
}})()"
    )
}

pub fn component_registration_script(module_specifier: &str, component_id: &str) -> String {
    component_loader_script("registerComponent", module_specifier, component_id)
}

pub fn server_action_registration_script(module_specifier: &str, action_id: &str) -> String {
    component_loader_script("registerServerAction", module_specifier, action_id)
}

pub fn mark_client_component_script(component_id: &str) -> String {
    format!("globalThis['~rari'].componentLoader.markClientComponent({})", js_string(component_id))
}
