// Copyright 2018-2026 the Deno authors. MIT license.

use deno_core::{op2, url::Url};
use deno_error::JsErrorBox;
use rari_ast::{
    EmitOptions, ImportsNotUsedAsValues, MediaType, ParseParams, SourceMapOption,
    TranspileModuleOptions, TranspileOptions, TypeStripOptions, oxc::allocator::Allocator,
};

deno_error::js_error_wrapper!(rari_ast::ParseDiagnostic, JsParseDiagnostic, "SyntaxError");
deno_error::js_error_wrapper!(rari_ast::TranspileError, JsTranspileError, "Error");
deno_error::js_error_wrapper!(rari_ast::TypeStripError, JsTypeStripError, "SyntaxError");

#[op2]
#[string]
pub fn op_node_strip_typescript_types(
    #[string] code: String,
    #[string] mode: &str,
    source_map: bool,
) -> Result<String, JsErrorBox> {
    if mode == "strip" {
        return rari_ast::type_strip(&code, &TypeStripOptions { module: None })
            .map_err(|e| JsErrorBox::from_err(JsTypeStripError(e)));
    }

    let specifier = Url::parse("file:///stripTypeScriptTypes.ts")
        .map_err(|e| JsErrorBox::type_error(e.to_string()))?;
    let allocator = Allocator::default();
    let mut parsed = rari_ast::parse_module(
        &allocator,
        ParseParams {
            specifier,
            text: code.into(),
            media_type: MediaType::TypeScript,
            capture_tokens: false,
            scope_analysis: false,
            maybe_source_type: None,
        },
    )
    .map_err(|e| JsErrorBox::from_err(JsParseDiagnostic(e)))?;

    let source = parsed
        .transpile(
            &allocator,
            &TranspileOptions {
                imports_not_used_as_values: ImportsNotUsedAsValues::Remove,
                ..Default::default()
            },
            &TranspileModuleOptions { module_kind: None },
            &EmitOptions {
                source_map: if source_map {
                    SourceMapOption::Inline
                } else {
                    SourceMapOption::None
                },
                ..Default::default()
            },
        )
        .map_err(|e| JsErrorBox::from_err(JsTranspileError(e)))?;

    Ok(source.text)
}
