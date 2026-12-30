use std::{cell::OnceCell, error, fmt, panic};

use rari_ast::oxc::{
    allocator::Allocator,
    ast::ast::{
        Declaration, ExportDefaultDeclarationKind, Function, Program, Statement,
        VariableDeclarationKind,
    },
    parser::Parser,
    semantic::{Semantic, SemanticBuilder},
    span::{GetSpan, SourceType, Span},
};
use rustc_hash::FxHashSet;

use crate::{bindings, closure, directive, hoist, id, nested};

const DEFAULT_EXPORT_BINDING: &str = "$$RSC_SERVER_CACHE_DEFAULT_EXPORT";

#[derive(Debug)]
#[non_exhaustive]
pub enum TransformError {
    Parse(String),
    Codegen(String),
    Utf8(String),
    Panic(String),
    Unsupported(String),
}

impl fmt::Display for TransformError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Parse(msg) => write!(f, "Parse error: {msg}"),
            Self::Codegen(msg) => write!(f, "Codegen error: {msg}"),
            Self::Utf8(msg) => write!(f, "UTF-8 error: {msg}"),
            Self::Panic(msg) => write!(f, "Panic: {msg}"),
            Self::Unsupported(msg) => f.write_str(msg),
        }
    }
}

impl error::Error for TransformError {}

#[non_exhaustive]
pub struct TransformOutput {
    pub code: String,
    pub needs_react_cache: bool,
    pub needs_cache_wrapper: bool,
    pub needs_register_ref: bool,
}

pub(crate) struct Edit {
    pub(crate) span: Span,
    pub(crate) text: String,
}

impl Edit {
    pub(crate) fn insert(at: u32, text: String) -> Self {
        Self { span: Span::new(at, at), text }
    }
}

enum ExportShape {
    None,
    Named,
    Default,
}

/// Module variables that can be assigned again.
fn reassignable_idents(program: &Program<'_>) -> FxHashSet<String> {
    program
        .body
        .iter()
        .filter(|stmt| {
            let declaration = match stmt {
                Statement::ExportDeclaration(export) => Some(&export.declaration),
                _ => stmt.as_declaration(),
            };
            matches!(
                declaration,
                Some(Declaration::VariableDeclaration(variable))
                    if matches!(
                        variable.kind,
                        VariableDeclarationKind::Let | VariableDeclarationKind::Var
                    )
            )
        })
        .flat_map(closure::collect_module_level_idents)
        .collect()
}

fn names_to_snapshot(semantic: &Semantic<'_>, function: Span, names: &[String]) -> Vec<String> {
    let scoping = semantic.scoping();
    names
        .iter()
        .filter(|name| {
            scoping
                .get_root_binding(name.as_str().into())
                .is_some_and(|symbol| bindings::needs_snapshot(semantic, function, symbol))
        })
        .cloned()
        .collect()
}

struct CacheCandidate<'p, 'a> {
    function: &'p Function<'a>,
    shape: ExportShape,
    reference_export_name: String,
    local_binding_name: String,
}

fn candidate<'p, 'a>(stmt: &'p Statement<'a>) -> Option<CacheCandidate<'p, 'a>> {
    match stmt {
        Statement::FunctionDeclaration(function) => {
            let name = function.id.as_ref()?.name.to_string();
            Some(CacheCandidate {
                function,
                shape: ExportShape::None,
                reference_export_name: name.clone(),
                local_binding_name: name,
            })
        }
        Statement::ExportDeclaration(export) => match &export.declaration {
            Declaration::FunctionDeclaration(function) => {
                let name = function.id.as_ref()?.name.to_string();
                Some(CacheCandidate {
                    function,
                    shape: ExportShape::Named,
                    reference_export_name: name.clone(),
                    local_binding_name: name,
                })
            }
            _ => None,
        },
        Statement::ExportDefaultDeclaration(export) => match &export.declaration {
            ExportDefaultDeclarationKind::FunctionDeclaration(function) => {
                let name = function.id.as_ref().map(|id| id.name.to_string());
                Some(CacheCandidate {
                    function,
                    shape: ExportShape::Default,
                    reference_export_name: name.clone().unwrap_or_else(|| "default".to_string()),
                    local_binding_name: name.unwrap_or_else(|| DEFAULT_EXPORT_BINDING.to_string()),
                })
            }
            _ => None,
        },
        _ => None,
    }
}

#[expect(
    clippy::struct_excessive_bools,
    reason = "Boolean flags track independent transform states, grouping into enum would be less clear"
)]
struct TransformVisitor<'s> {
    source: &'s str,
    filename: &'s str,
    hash_salt: &'s str,
    index: usize,
    has_cache_fns: bool,
    file_cache_kind: Option<String>,
    module_idents: FxHashSet<String>,
    needs_react_cache: bool,
    needs_cache_wrapper: bool,
    needs_register_ref: bool,
    edits: Vec<Edit>,
}

impl<'s> TransformVisitor<'s> {
    fn new(source: &'s str, filename: &'s str, hash_salt: &'s str) -> Self {
        Self {
            source,
            filename,
            hash_salt,
            index: 0,
            has_cache_fns: false,
            file_cache_kind: None,
            module_idents: FxHashSet::default(),
            needs_react_cache: false,
            needs_cache_wrapper: false,
            needs_register_ref: false,
            edits: Vec::new(),
        }
    }

    fn visit_program(&mut self, program: &Program<'_>) {
        self.file_cache_kind =
            directive::extract_file_level_cache_kind(&program.directives, &program.body);

        for stmt in &program.body {
            self.module_idents.extend(closure::collect_module_level_idents(stmt));
        }

        for span in directive::file_level_cache_directive_spans(&program.directives, &program.body)
        {
            self.edits.push(Edit { span, text: String::new() });
        }

        let reassignable = reassignable_idents(program);
        let semantic = OnceCell::new();
        let snapshot_of = |function: Span, names: &[String]| {
            if !names.iter().any(|name| reassignable.contains(name)) {
                return Vec::new();
            }
            let semantic = semantic.get_or_init(|| {
                SemanticBuilder::new().with_build_nodes(true).build(program).semantic
            });
            names_to_snapshot(semantic, function, names)
        };

        for stmt in &program.body {
            if let Some(text) = self.maybe_transform_item(stmt, &snapshot_of) {
                self.edits.push(Edit { span: stmt.span(), text });
            }
        }
    }

    fn maybe_transform_item(
        &mut self,
        stmt: &Statement<'_>,
        snapshot_of: &impl Fn(Span, &[String]) -> Vec<String>,
    ) -> Option<String> {
        let candidate = candidate(stmt)?;
        let function = candidate.function;
        let body = function.body.as_ref()?;

        if !function.r#async {
            return None;
        }

        let body_has_directive =
            directive::has_use_cache_directive(&body.directives, &body.statements);
        if !body_has_directive && self.file_cache_kind.is_none() {
            return None;
        }

        self.has_cache_fns = true;
        let cache_kind = if body_has_directive {
            directive::extract_cache_kind(&body.directives, &body.statements)
                .filter(|kind| !kind.is_empty())
                .unwrap_or_else(|| "default".to_string())
        } else {
            self.file_cache_kind.clone().unwrap_or_else(|| "default".to_string())
        };

        let fn_params = closure::collect_fn_params(function);
        let closure_vars = closure::collect_closure_idents(
            body,
            &self.module_idents,
            &fn_params,
            Some(&candidate.local_binding_name),
        );

        let snapshot = snapshot_of(function.span, &closure_vars);

        let export_name = &candidate.reference_export_name;
        let ref_id = id::generate_reference_id(self.hash_salt, self.filename, export_name, true);
        let cache_name = id::generate_cache_export_name(self.index, export_name);
        let inner_name = id::generate_cache_inner_name(self.index, export_name);

        let mut statements = hoist::create_cache_declarations(hoist::CacheDeclarationInput {
            source: self.source,
            function,
            function_name: &candidate.local_binding_name,
            export_name,
            closure_vars: &closure_vars,
            snapshot: &snapshot,
            ref_id: &ref_id,
            cache_kind: &cache_kind,
            cache_name: &cache_name,
            inner_name: &inner_name,
        });

        self.needs_cache_wrapper = true;
        self.needs_register_ref = true;
        self.index += 1;

        let init = hoist::create_bound_replacement_init(&cache_name, &ref_id, &closure_vars);
        let local = &candidate.local_binding_name;
        match candidate.shape {
            ExportShape::None => statements.push(format!("var {local} = {init};")),
            ExportShape::Named => statements.push(format!("export var {local} = {init};")),
            ExportShape::Default => {
                statements.push(format!("var {local} = {init};"));
                statements.push(format!("export default {local};"));
            }
        }

        Some(statements.join("\n"))
    }
}

fn apply_edits(source: &str, mut edits: Vec<Edit>) -> String {
    edits.sort_by_key(|edit| edit.span.start);
    let mut out =
        String::with_capacity(source.len() + edits.iter().map(|e| e.text.len()).sum::<usize>());
    let mut cursor = 0usize;
    for edit in edits {
        let start = edit.span.start as usize;
        if start < cursor {
            continue;
        }
        out.push_str(&source[cursor..start]);
        out.push_str(&edit.text);
        cursor = edit.span.end as usize;
    }
    out.push_str(&source[cursor..]);
    out
}

fn unparsed_source_start(program: &Program<'_>, source: &str) -> Option<u32> {
    let parsed_end = program
        .body
        .last()
        .map(GetSpan::span)
        .map(|span| span.end)
        .into_iter()
        .chain(program.directives.last().map(|directive| directive.span.end))
        .chain(program.hashbang.as_ref().map(|hashbang| hashbang.span.end))
        .max()
        .unwrap_or(0);
    let mut cursor = parsed_end as usize;
    loop {
        let rest = source.get(cursor..)?;
        let (offset, _) = rest
            .char_indices()
            .find(|(_, character)| !character.is_whitespace() && *character != '\u{FEFF}')?;
        cursor += offset;
        if let Some(comment) =
            program.comments.iter().find(|comment| comment.span.start as usize == cursor)
        {
            cursor = comment.span.end as usize;
        } else {
            return u32::try_from(cursor).ok();
        }
    }
}

fn parse<'a>(allocator: &'a Allocator, source: &'a str) -> Result<Program<'a>, TransformError> {
    let parsed = Parser::new(allocator, source, SourceType::tsx()).parse();
    let messages =
        || parsed.diagnostics.iter().map(ToString::to_string).collect::<Vec<_>>().join("; ");
    if parsed.fatal_error {
        return Err(TransformError::Parse(messages()));
    }
    if !parsed.diagnostics.is_empty()
        && let Some(unparsed_start) = unparsed_source_start(&parsed.program, source)
    {
        let message = messages();
        return Err(TransformError::Parse(format!(
            "{message} (unparsed input at byte {unparsed_start})"
        )));
    }
    Ok(parsed.program)
}

fn wrap_nested_functions(
    source: &str,
    filename: &str,
    hash_salt: &str,
    program: &Program<'_>,
) -> Result<Option<String>, TransformError> {
    if !source.contains("cache") {
        return Ok(None);
    }
    let top_level = program
        .body
        .iter()
        .filter_map(|stmt| candidate(stmt).map(|candidate| candidate.function.span))
        .collect();
    let edits = nested::wrap_nested_functions(source, filename, hash_salt, program, &top_level)?;
    Ok((!edits.is_empty()).then(|| apply_edits(source, edits)))
}

fn transform_top_level(
    source: &str,
    filename: &str,
    hash_salt: &str,
    program: &Program<'_>,
    has_nested: bool,
) -> TransformOutput {
    let mut visitor = TransformVisitor::new(source, filename, hash_salt);
    visitor.visit_program(program);

    let removes_file_directive = has_nested && visitor.file_cache_kind.is_some();
    let code = if visitor.has_cache_fns || removes_file_directive {
        apply_edits(source, visitor.edits)
    } else {
        source.to_string()
    };

    TransformOutput {
        code,
        needs_react_cache: visitor.needs_react_cache,
        needs_cache_wrapper: visitor.needs_cache_wrapper || has_nested,
        needs_register_ref: visitor.needs_register_ref,
    }
}

/// Transforms source code to add cache functionality.
pub fn transform_source(
    source: &str,
    filename: &str,
    hash_salt: &str,
) -> Result<TransformOutput, TransformError> {
    let result = panic::catch_unwind(panic::AssertUnwindSafe(|| {
        let allocator = Allocator::default();
        let program = parse(&allocator, source)?;
        let Some(wrapped) = wrap_nested_functions(source, filename, hash_salt, &program)? else {
            return Ok(transform_top_level(source, filename, hash_salt, &program, false));
        };

        let allocator = Allocator::default();
        let program = parse(&allocator, &wrapped)?;
        Ok(transform_top_level(&wrapped, filename, hash_salt, &program, true))
    }));

    match result {
        Ok(inner) => inner,
        Err(panic) => {
            let msg = if let Some(s) = panic.downcast_ref::<String>() {
                s.clone()
            } else if let Some(s) = panic.downcast_ref::<&str>() {
                (*s).to_string()
            } else {
                "Unknown panic during transformation".to_string()
            };
            Err(TransformError::Panic(msg))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_fatal_partial_parse() {
        let result = transform_source(
            "async function f() { \"use cache\"; return 1 }\n@",
            "partial.ts",
            "test",
        );
        assert!(matches!(result, Err(TransformError::Parse(_))));
    }

    #[test]
    fn rejects_partial_parse_before_trailing_comment() {
        let result = transform_source(
            "async function f() { \"use cache\"; return 1 }\n@ // trailing",
            "partial.ts",
            "test",
        );
        assert!(matches!(result, Err(TransformError::Parse(_))));
    }

    #[test]
    fn accepts_trailing_comments_and_whitespace() {
        let source = "async function f() { \"use cache\"; return 1 }\n// trailing comment\n  ";
        let result = transform_source(source, "trailing.ts", "test");
        assert!(result.is_ok());
    }

    fn transformed(source: &str) -> String {
        match transform_source(source, "nested.tsx", "test") {
            Ok(output) => output.code,
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn nested_functions_put_captured_locals_in_the_key() {
        let code = transformed(
            "const shared = 1;\nasync function Page({ user }) {\n  async function load(id = user) { 'use cache'; return [shared, user, id] }\n  return load()\n}",
        );
        assert!(code.contains("$$cache__(\"default\""), "{code}");
        assert!(
            code.contains(", shared], ...$$cacheArgs], { name: \"load\", values: { user } }"),
            "{code}"
        );
        assert!(!code.contains("'use cache'"), "{code}");
        assert_eq!(code.lines().count(), 5, "{code}");
    }

    #[test]
    fn helpers_with_properties_stay_in_the_key() {
        for (statement, value) in [
            ("(helper as any).value = user", "helper"),
            ("helper!['value'] = user", "helper"),
            ("const { value } = helper", "helper"),
            ("helper.call(null)", "user"),
        ] {
            let code = transformed(&format!(
                "async function render(user) {{\n  function helper() {{ return user }}\n  {statement}\n  return async () => {{ 'use cache'; return helper() }}\n}}"
            ));
            assert!(code.contains(&format!("values: {{ {value} }}")), "{code}");
        }
    }

    #[test]
    fn functions_run_with_the_values_from_the_call() {
        let code =
            transformed("let user\nasync function load() { 'use cache'; return user }\nuser = 1");
        assert!(code.contains("async function load([, user])"), "{code}");

        let code =
            transformed("const user = 1\nasync function load() { 'use cache'; return user }");
        assert!(code.contains("async function load($$ACTION_BOUND_ARGS)"), "{code}");

        let code = transformed(
            "let user\nconst load = async () => { 'use cache'; return user }\nuser = 1",
        );
        assert!(code.contains("return ((user) => $$cache__("), "{code}");
    }

    #[test]
    fn local_helpers_are_replaced_by_the_values_they_read() {
        let code = transformed(
            "async function Page(user) {\n const label = x => user + x;\n const load = async id => { 'use cache'; return label(id) };\n return load(1) }",
        );
        assert!(code.contains("values: { user }"), "{code}");
    }

    #[test]
    fn module_variables_read_by_local_helpers_are_in_the_key() {
        for helper in
            ["const name = () => user;", "const read = () => user; const name = () => read();"]
        {
            let code = transformed(&format!(
                "let user = 'a';\nasync function Page() {{ {helper}\n const load = async () => {{ 'use cache'; return name() }};\n return load() }}",
            ));
            assert!(code.contains(", user], ...$$cacheArgs]"), "{code}");
        }
    }

    #[test]
    fn helpers_reading_a_shadowed_variable_stay_in_the_key() {
        let code = transformed(
            "async function Page(user) {\n const label = () => user;\n { const user = 'other'; const load = async () => { 'use cache'; return label() }; return load() } }",
        );
        assert!(code.contains("values: { label }"), "{code}");
    }

    #[test]
    fn unsupported_nested_functions_are_build_errors() {
        for (source, expected) in [
            (
                "const o = { async load() { 'use cache'; return this.id } }",
                "`load` on line 1 uses `this`",
            ),
            (
                "function f() { return async () => { 'use cache'; return arguments[0] } }",
                "uses `arguments`",
            ),
            (
                "function f() { return async function* g() { 'use cache'; yield 1 } }",
                "`g` on line 1 is a generator",
            ),
        ] {
            let error = transformed(source);
            assert!(error.contains(expected), "{error}");
        }
    }

    #[test]
    fn file_level_directive_covers_exported_arrows_only() {
        let code = transformed(
            "'use cache'\nexport const a = async () => 1;\nexport const b = async () => { return 2 };\nconst c = async () => { return 3 };",
        );
        assert_eq!(code.matches("$$cache__(").count(), 2, "{code}");
        assert!(!code.contains("use cache"), "{code}");
    }

    fn error_message(source: &str) -> String {
        match transform_source(source, "kinds.tsx", "test") {
            Err(error) => error.to_string(),
            Ok(output) => format!("unexpectedly transformed: {}", output.code),
        }
    }

    #[test]
    fn unknown_cache_kinds_are_build_errors() {
        for source in [
            "async function load() {\n  'use cache: remtoe'\n  return 1\n}",
            "const load = async () => {\n  'use cache: remtoe'\n  return 1\n}",
            "function outer() {\n  return async () => { 'use cache: remtoe'; return 1 }\n}",
            "\n'use cache: remtoe'\nexport async function load() { return 1 }",
        ] {
            let message = error_message(source);
            assert!(message.contains("'use cache: remtoe' on line 2"), "{message}");
            assert!(message.contains("'use cache: remote'"), "{message}");
        }
    }

    #[test]
    fn misspelled_directives_are_build_errors() {
        for directive in ["use cache:remote", "use cache : remote", "use  cache", "use cache: "] {
            let message =
                error_message(&format!("async function load() {{ '{directive}'; return 1 }}"));
            assert!(message.contains(&format!("'{directive}' on line 1")), "{message}");
        }
    }

    #[test]
    fn strings_that_only_look_like_the_directive_are_left_alone() {
        let source = "async function load() { 'use cached data'; return 1 }";
        assert_eq!(
            transform_source(source, "kinds.tsx", "test").map(|output| output.code).ok(),
            Some(source.to_string())
        );
    }

    #[test]
    fn private_and_shared_caches_cannot_be_nested_wrongly() {
        for (outer, inner) in [
            ("use cache", "use cache: private"),
            ("use cache: remote", "use cache: private"),
            ("use cache: private", "use cache: remote"),
        ] {
            let message = error_message(&format!(
                "async function outer() {{\n  '{outer}'\n  const inner = async () => {{ '{inner}'; return 1 }}\n  return inner()\n}}"
            ));
            assert!(message.contains("`inner` on line 3"), "{message}");
            assert!(message.contains(&format!("'{inner}'")), "{message}");
            assert!(message.contains(&format!("'{outer}'")), "{message}");
        }
    }

    #[test]
    fn other_nestings_are_allowed() {
        for (outer, inner) in [
            ("use cache", "use cache"),
            ("use cache", "use cache: remote"),
            ("use cache: remote", "use cache: remote"),
            ("use cache: remote", "use cache"),
            ("use cache: private", "use cache: private"),
            ("use cache: private", "use cache"),
        ] {
            let source = format!(
                "async function outer() {{ '{outer}'; const inner = async () => {{ '{inner}'; return 1 }}; return inner() }}"
            );
            assert!(transform_source(&source, "kinds.tsx", "test").is_ok(), "{outer} > {inner}");
        }
    }
}
