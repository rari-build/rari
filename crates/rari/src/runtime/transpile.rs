#![expect(clippy::exhaustive_structs)]

use std::{
    borrow::Cow,
    io::{Error, ErrorKind::InvalidInput},
    path::Path,
    sync::OnceLock,
};

use cow_utils::CowUtils;
use deno_core::{
    FastString, ModuleCodeString, ModuleName, SourceMapData, url::Url, v8::VERSION_STRING,
};
use deno_error::JsErrorBox;
use rari_ast::{MediaType, ParseParams, SourceMapOption, oxc::allocator::Allocator};

use crate::error::RariError;

deno_error::js_error_wrapper!(rari_ast::ParseDiagnostic, JsParseDiagnostic, "Error");
deno_error::js_error_wrapper!(rari_ast::TranspileError, JsTranspileError, "Error");

const NODE_VERSION_TOKEN: &str = "__NODE_VERSION__";
const V8_VERSION_TOKEN: &str = "__V8_VERSION__";

pub fn substitute_version_placeholders_in_source(source: &str) -> String {
    if !source.contains(NODE_VERSION_TOKEN) && !source.contains(V8_VERSION_TOKEN) {
        return source.to_string();
    }

    let result: Cow<str> = source.cow_replace(NODE_VERSION_TOKEN, rari_node::NODE_VERSION);

    if result.contains(V8_VERSION_TOKEN) {
        return result.cow_replace(V8_VERSION_TOKEN, VERSION_STRING).into_owned();
    }

    result.into_owned()
}

fn is_init_node_module(name: &str) -> bool {
    name.ends_with("/init_node.ts") || name == "init_node.ts"
}

fn maybe_substitute_version_placeholders(name: &str, source: ModuleCodeString) -> ModuleCodeString {
    if !is_init_node_module(name) {
        return source;
    }

    substitute_version_placeholders_in_source(source.as_str()).into()
}

pub type TranspiledScript = OnceLock<Result<String, String>>;

pub fn transpiled(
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

pub fn maybe_transpile_source(
    name: &ModuleName,
    source: ModuleCodeString,
) -> Result<(ModuleCodeString, Option<SourceMapData>), JsErrorBox> {
    let name_string = name.to_string();
    let source = maybe_substitute_version_placeholders(&name_string, source);
    let media_type = if name.starts_with("node:") {
        MediaType::TypeScript
    } else if name.starts_with("ext:") {
        MediaType::from_path(Path::new(&name_string))
    } else {
        MediaType::from_path(Path::new(&name))
    };

    match media_type {
        MediaType::TypeScript | MediaType::Tsx | MediaType::Jsx => {}
        MediaType::JavaScript | MediaType::Mjs => return Ok((source, None)),
        _ => {
            return Err(JsErrorBox::from_err(Error::new(
                InvalidInput,
                format!("Unsupported media type for transpilation: {media_type:?} for file {name}"),
            )));
        }
    }

    let allocator = Allocator::default();
    let mut parsed = rari_ast::parse_module(
        &allocator,
        ParseParams {
            specifier: Url::parse(name).unwrap_or_else(|_| {
                #[expect(clippy::expect_used, reason = "Fallback URL construction is infallible")]
                Url::parse(&format!("file:///__rari_script__/{name}"))
                    .expect("failed to create fallback URL")
            }),
            text: source.into(),
            media_type,
            capture_tokens: false,
            scope_analysis: false,
            maybe_source_type: None,
        },
    )
    .map_err(|e| JsErrorBox::from_err(JsParseDiagnostic(e)))?;
    let transpiled_source = parsed
        .transpile(
            &allocator,
            &rari_ast::TranspileOptions {
                imports_not_used_as_values: rari_ast::ImportsNotUsedAsValues::Remove,
                ..Default::default()
            },
            &rari_ast::TranspileModuleOptions::default(),
            &rari_ast::EmitOptions {
                source_map: if cfg!(debug_assertions) {
                    SourceMapOption::Separate
                } else {
                    SourceMapOption::None
                },
                ascii_only: true,
                ..Default::default()
            },
        )
        .map_err(|e| JsErrorBox::from_err(JsTranspileError(e)))?;

    let maybe_source_map: Option<SourceMapData> =
        transpiled_source.source_map.map(|sm| sm.into_bytes().into());
    let source_text = transpiled_source.text;
    Ok((source_text.into(), maybe_source_map))
}
