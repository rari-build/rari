use std::fmt::Write as _;

use rari_ast::oxc::{ast::ast::Function, span::Span};

use crate::directive;

pub(crate) fn js_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if c.is_control() => {
                let _ = write!(out, "\\u{:04x}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn slice(source: &str, span: Span) -> &str {
    &source[span.start as usize..span.end as usize]
}

fn params_text<'s>(source: &'s str, function: &Function<'_>) -> &'s str {
    let text = slice(source, function.params.span);
    let text = text.strip_prefix('(').unwrap_or(text);
    text.strip_suffix(')').unwrap_or(text)
}

fn params_text_without_this<'s>(
    source: &'s str,
    function: &Function<'_>,
) -> (Option<&'s str>, &'s str) {
    let params = params_text(source, function);
    let Some(this_param) = &function.this_param else {
        return (None, params);
    };

    let params_start = function.params.span.start as usize + 1;
    let this_end = this_param.span.end as usize - params_start;
    let remaining_start = function
        .params
        .items
        .first()
        .map(|param| param.span.start)
        .or_else(|| function.params.rest.as_ref().map(|rest| rest.span.start))
        .map_or(params.len(), |start| start as usize - params_start);
    let this_text = &params[..this_end];
    (Some(this_text), &params[remaining_start..])
}

fn body_without_directives(source: &str, function: &Function<'_>, keep_strict: bool) -> String {
    let Some(body) = function.body.as_ref() else {
        return "{}".to_string();
    };
    let mut removals =
        directive::leading_framework_directive_spans(&body.directives, &body.statements);
    if !keep_strict {
        let strict = body.directives.iter().filter(|directive| directive.directive == "use strict");
        removals.extend(strict.map(|directive| directive.span));
    }
    removals.sort_by_key(|span| span.start);
    for span in &mut removals {
        let mut end = span.end as usize;
        if source.as_bytes().get(end) == Some(&b';') {
            end += 1;
        }
        if let Ok(end) = u32::try_from(end) {
            span.end = end;
        }
    }

    let mut out = String::with_capacity((body.span.end - body.span.start) as usize);
    let mut cursor = body.span.start as usize;
    for span in removals {
        out.push_str(&source[cursor..span.start as usize]);
        cursor = span.end as usize;
    }
    out.push_str(&source[cursor..body.span.end as usize]);
    out
}

fn param_count(function: &Function<'_>) -> usize {
    function.params.items.len() + usize::from(function.params.rest.is_some())
}

#[non_exhaustive]
pub struct CacheDeclarationInput<'a, 'f> {
    pub source: &'a str,
    pub function: &'a Function<'f>,
    pub function_name: &'a str,
    pub export_name: &'a str,
    pub closure_vars: &'a [String],
    pub snapshot: &'a [String],
    pub ref_id: &'a str,
    pub cache_kind: &'a str,
    pub cache_name: &'a str,
    pub inner_name: &'a str,
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "Struct is used as a parameter pack, ownership not needed but consistent API"
)]
pub fn create_cache_declarations(input: CacheDeclarationInput<'_, '_>) -> Vec<String> {
    let function = input.function;
    let source = input.source;

    let mut params = String::new();
    if input.closure_vars.is_empty() {
        params.push_str(params_text(source, function));
    } else if function.this_param.is_some() {
        let (this_param, original_params) = params_text_without_this(source, function);
        if let Some(this_param) = this_param {
            params.push_str(this_param);
        }
        if !params.is_empty() {
            params.push_str(", ");
        }
        params.push_str(&bound_args_param(input.closure_vars, input.snapshot));
        if !original_params.trim().is_empty() {
            params.push_str(", ");
            params.push_str(original_params);
        }
    } else {
        params.push_str(&bound_args_param(input.closure_vars, input.snapshot));
        let original_params = params_text(source, function);
        if !original_params.trim().is_empty() {
            params.push_str(", ");
            params.push_str(original_params);
        }
    }

    let mut inner = format!("const {} = ", input.inner_name);
    if function.r#async {
        inner.push_str("async ");
    }
    inner.push_str("function");
    if function.generator {
        inner.push('*');
    }
    let _ = write!(inner, " {}", input.function_name);
    if let Some(type_params) = &function.type_parameters {
        inner.push_str(slice(source, type_params.span));
    }
    let _ = write!(inner, "({params})");
    if let Some(return_type) = &function.return_type {
        inner.push_str(slice(source, return_type.span));
    }
    // Modules are strict already, and the directive isn't allowed next to a destructured parameter.
    let keep_strict = input.snapshot.is_empty();
    let _ = write!(inner, " {};", body_without_directives(source, function, keep_strict));

    let name_define = format!(
        "Object.defineProperty({}, \"name\", {{\n    value: {}\n}});",
        input.inner_name,
        js_string(input.export_name),
    );

    let wrapper = format!(
        "var {} = function() {{\n    return $$cache__({}, {}, {}, {}, Array.prototype.slice.call(arguments));\n}};",
        input.cache_name,
        js_string(input.cache_kind),
        js_string(input.ref_id),
        param_count(function),
        input.inner_name,
    );

    let register = format!(
        "registerServerReference({}, {}, null);",
        input.cache_name,
        js_string(input.ref_id),
    );

    vec![inner, name_define, wrapper, register]
}

/// Takes the captured values that have to stay as they were at the call out of the bound ones.
fn bound_args_param(closure_vars: &[String], snapshot: &[String]) -> String {
    let Some(last) = closure_vars.iter().rposition(|name| snapshot.contains(name)) else {
        return "$$ACTION_BOUND_ARGS".to_string();
    };
    let kept = closure_vars[..=last]
        .iter()
        .map(|name| if snapshot.contains(name) { name.as_str() } else { "" })
        .collect::<Vec<_>>();
    format!("[, {}]", kept.join(", "))
}

fn try_body(cache_name: &str, has_bound_args: bool, args_name: &str, indent: usize) -> String {
    let pad = " ".repeat(indent);
    let apply_args = if has_bound_args {
        format!("{pad}            $$ACTION_BOUND_ARGS,\n{pad}            ...{args_name}")
    } else {
        format!("{pad}            ...{args_name}")
    };
    format!(
        "{{\n{pad}    try {{\n{pad}        return {cache_name}.apply(null, [\n{apply_args}\n{pad}        ]);\n{pad}    }} catch (e) {{\n{pad}        if (e !== null && typeof e.then === \"function\") return await e;\n{pad}        throw e;\n{pad}    }}\n{pad}}}"
    )
}

pub fn create_bound_replacement_init(
    cache_name: &str,
    ref_id: &str,
    closure_vars: &[String],
) -> String {
    if closure_vars.is_empty() {
        return format!("async function(...args) {}", try_body(cache_name, false, "args", 0));
    }

    let mut args_name = "args".to_string();
    while closure_vars.iter().any(|var_name| var_name == &args_name) {
        args_name.push('_');
    }

    let mut bound_args = format!("[\n        {}", js_string(ref_id));
    for var_name in closure_vars {
        let _ = write!(bound_args, ",\n        {var_name}");
    }
    bound_args.push_str("\n    ]");

    format!(
        "async (...{args_name}) => (async ($$ACTION_BOUND_ARGS) => {})({bound_args})",
        try_body(cache_name, true, &args_name, 4),
    )
}

#[cfg(test)]
mod tests {
    use rari_ast::oxc::{
        allocator::Allocator, ast::ast::Statement, parser::Parser, span::SourceType,
    };

    use super::*;

    #[test]
    fn adjacent_cache_directives_are_removed_without_joining_return() {
        let source = r#"async function f(){ "use cache";"use server";return 1 }"#;
        let allocator = Allocator::default();
        let ret = Parser::new(&allocator, source, SourceType::tsx()).parse();
        assert!(matches!(ret.program.body.first(), Some(Statement::FunctionDeclaration(_))));
        let Some(Statement::FunctionDeclaration(function)) = ret.program.body.first() else {
            return;
        };
        let body = body_without_directives(source, function, true);
        assert!(body.contains("return 1"));
        assert!(!body.contains(r#""use cache""#));
        assert!(!body.contains(r#""use server""#));
    }

    #[test]
    fn explicit_this_parameter_is_not_a_runtime_argument() {
        let source = "async function f(this: { value: number } /* comment */, a: number) { \"use cache\"; return a }";
        let allocator = Allocator::default();
        let ret = Parser::new(&allocator, source, SourceType::tsx()).parse();
        assert!(matches!(ret.program.body.first(), Some(Statement::FunctionDeclaration(_))));
        let Some(Statement::FunctionDeclaration(function)) = ret.program.body.first() else {
            return;
        };
        assert_eq!(param_count(function), 1);
        let declarations = create_cache_declarations(CacheDeclarationInput {
            source,
            function,
            function_name: "f",
            export_name: "f",
            closure_vars: &["captured".to_string()],
            snapshot: &[],
            ref_id: "id",
            cache_kind: "default",
            cache_name: "cache",
            inner_name: "inner",
        });
        assert!(
            declarations[0]
                .contains("function f(this: { value: number }, $$ACTION_BOUND_ARGS, a: number)")
        );
        assert!(!declarations[0].contains("/* comment */"));
    }

    #[test]
    fn only_values_that_have_to_stay_the_same_are_taken_from_the_bound_ones() {
        let vars = ["a", "b", "c"].map(str::to_string);
        let param = |snapshot: &[&str]| {
            bound_args_param(&vars, &snapshot.iter().map(ToString::to_string).collect::<Vec<_>>())
        };
        assert_eq!(param(&[]), "$$ACTION_BOUND_ARGS");
        assert_eq!(param(&["b"]), "[, , b]");
        assert_eq!(param(&["a", "c"]), "[, a, , c]");
    }

    #[test]
    fn bound_replacement_reads_closure_values_when_invoked() {
        let replacement =
            create_bound_replacement_init("cache", "action-id", &["initialized_later".to_string()]);

        assert!(replacement.starts_with("async (...args) => (async ($$ACTION_BOUND_ARGS) =>"));
        assert!(
            replacement.contains("})([\n        \"action-id\",\n        initialized_later\n    ])")
        );
    }

    #[test]
    fn bound_replacement_args_parameter_does_not_shadow_captured_args() {
        let replacement = create_bound_replacement_init(
            "cache",
            "action-id",
            &["args".to_string(), "args_".to_string(), "$$ACTION_BOUND_ARGS".to_string()],
        );

        assert!(replacement.starts_with("async (...args__) => (async ($$ACTION_BOUND_ARGS) =>"));
        assert!(replacement.contains(
            "\"action-id\",\n        args,\n        args_,\n        $$ACTION_BOUND_ARGS"
        ));
        assert!(replacement.contains("...args__"));
    }
}
