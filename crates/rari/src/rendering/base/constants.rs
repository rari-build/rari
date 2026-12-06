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
pub const RSC_RENDERER_SCRIPT: &str =
    concat!(include_str!("js/stream_utils.ts"), include_str!("js/rsc_renderer.ts"),);

pub const STREAMING_PIPELINE_READY_CHECK: &str = "typeof globalThis['~rari']?.renderStreamingDocument === 'function' \
        && typeof globalThis['~rari']?.renderStaticDocument === 'function' \
        && typeof globalThis['~rari']?.composeRoute === 'function' \
        && typeof globalThis['~rari']?.createPageElement === 'function' \
        && typeof globalThis['~rari']?.wrapLayoutReuse === 'function' \
        && typeof globalThis['~rari']?.stampLayoutPath === 'function'";

pub const LOAD_FULL_REACT_VENDORS_SCRIPT: &str = r"
(function() {
    if (typeof globalThis['~rari']?.loadFullReactVendors === 'function')
        return globalThis['~rari'].loadFullReactVendors();
    return false;
})()
";

pub const LOAD_RSC_VENDORS_SCRIPT: &str = r"
(function() {
    if (typeof globalThis['~rari']?.loadRscReactVendors === 'function')
        return globalThis['~rari'].loadRscReactVendors();
    return false;
})()
";

pub fn component_registration_script(module_specifier: &str, component_id: &str) -> String {
    let specifier_json =
        serde_json::to_string(module_specifier).unwrap_or_else(|_| "\"\"".to_string());
    let component_id_json =
        serde_json::to_string(component_id).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r"(async function () {{
  const result = await globalThis['~rari'].componentLoader.registerComponent({specifier_json}, {component_id_json});
  if (!result || result.success !== true) {{
    throw new Error((result && result.error) || 'Component registration failed');
  }}
  return result;
}})()"
    )
}
