use std::fmt::Write as _;

use rari_ast::oxc::{
    ast::{
        AstKind,
        ast::{
            ArrowFunctionBody, ArrowFunctionExpression, ClassBody, Declaration, Directive,
            ExportDefaultDeclarationKind, Expression, Function, FunctionBody, IdentifierReference,
            Program, Statement, Super, ThisExpression,
        },
    },
    ast_visit::{Visit, walk},
    semantic::{AstNode, NodeId, Semantic, SemanticBuilder, SymbolId},
    span::{GetSpan, Span},
    syntax::scope::ScopeFlags,
};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::{
    bindings, directive, hoist, id,
    transform::{Edit, TransformError},
};

#[derive(Clone, Copy)]
enum FunctionNode<'a> {
    Function(&'a Function<'a>),
    Arrow(&'a ArrowFunctionExpression<'a>),
}

impl<'a> FunctionNode<'a> {
    fn from_kind(kind: AstKind<'a>) -> Option<Self> {
        match kind {
            AstKind::Function(function) => Some(Self::Function(function)),
            AstKind::ArrowFunctionExpression(arrow) => Some(Self::Arrow(arrow)),
            _ => None,
        }
    }

    fn from_expression(expression: &'a Expression<'a>) -> Option<Self> {
        match expression {
            Expression::FunctionExpression(function) => Some(Self::Function(function)),
            Expression::ArrowFunctionExpression(arrow) => Some(Self::Arrow(arrow)),
            _ => None,
        }
    }

    fn body(self) -> Option<&'a FunctionBody<'a>> {
        match self {
            Self::Function(function) => function.body.as_deref(),
            Self::Arrow(arrow) => match &arrow.body {
                ArrowFunctionBody::FunctionBody(body) => Some(body),
                _ => None,
            },
        }
    }

    fn is_async(self) -> bool {
        match self {
            Self::Function(function) => function.r#async,
            Self::Arrow(arrow) => arrow.r#async,
        }
    }

    fn is_generator(self) -> bool {
        matches!(self, Self::Function(function) if function.generator)
    }

    fn span(self) -> Span {
        match self {
            Self::Function(function) => function.span,
            Self::Arrow(arrow) => arrow.span,
        }
    }

    fn params_start(self) -> u32 {
        match self {
            Self::Function(function) => function.params.span.start,
            Self::Arrow(arrow) => arrow.params.span.start,
        }
    }

    fn param_count(self) -> usize {
        let params = match self {
            Self::Function(function) => &function.params,
            Self::Arrow(arrow) => &arrow.params,
        };
        params.items.len() + usize::from(params.rest.is_some())
    }

    fn inner_head(self) -> String {
        match self {
            Self::Arrow(_) => "async ".to_string(),
            Self::Function(function) => {
                let name = function.id.as_ref().map_or("", |id| id.name.as_str());
                format!("async function {name}")
            }
        }
    }

    fn outer_binding(self) -> Option<&'static str> {
        let mut finder =
            OuterBindingFinder { is_arrow: matches!(self, Self::Arrow(_)), found: None };
        match self {
            Self::Function(function) => {
                walk::walk_function(&mut finder, function, ScopeFlags::empty());
            }
            Self::Arrow(arrow) => walk::walk_arrow_function_expression(&mut finder, arrow),
        }
        finder.found
    }
}

/// Finds `this`, `super` and an arrow's `arguments`, which come from outside the function
/// but can't be part of its cache key.
struct OuterBindingFinder {
    is_arrow: bool,
    found: Option<&'static str>,
}

impl<'a> Visit<'a> for OuterBindingFinder {
    fn visit_this_expression(&mut self, _this: &ThisExpression) {
        self.found = Some("this");
    }

    fn visit_super(&mut self, _super: &Super) {
        self.found = Some("super");
    }

    fn visit_identifier_reference(&mut self, ident: &IdentifierReference<'a>) {
        if self.is_arrow && ident.name == "arguments" {
            self.found = Some("arguments");
        }
    }

    fn visit_function(&mut self, _function: &Function<'a>, _flags: ScopeFlags) {}

    fn visit_class_body(&mut self, _body: &ClassBody<'a>) {}
}

#[derive(Default)]
struct Captures {
    module: Vec<String>,
    local: Vec<String>,
    /// Those that have to keep the value they had at the call.
    snapshot: Vec<String>,
}

/// Collects the outer values a cached function reads. A local helper function can't be part
/// of a cache key, so the values it reads stand in for it.
struct CaptureCollector<'s, 'a> {
    semantic: &'s Semantic<'a>,
    own_symbol: Option<SymbolId>,
    node: &'s AstNode<'a>,
    seen: FxHashSet<SymbolId>,
    captures: Captures,
}

impl CaptureCollector<'_, '_> {
    fn is_module_level(&self, symbol: SymbolId) -> bool {
        let scoping = self.semantic.scoping();
        scoping.symbol_scope_id(symbol) == scoping.root_scope_id()
    }

    fn is_visible_to_cached_function(&self, symbol: SymbolId) -> bool {
        let scoping = self.semantic.scoping();
        let scope = self.semantic.nodes().parent_node(self.node.id()).scope_id();
        scoping.find_binding(scope, scoping.symbol_ident(symbol)) == Some(symbol)
    }

    fn collect(&mut self, span: Span) {
        for symbol in bindings::outer_symbols(self.semantic, span) {
            self.collect_symbol(symbol);
        }
    }

    fn collect_symbol(&mut self, symbol: SymbolId) {
        if Some(symbol) == self.own_symbol || !self.seen.insert(symbol) {
            return;
        }
        let name = self.semantic.scoping().symbol_name(symbol).to_string();
        if self.is_module_level(symbol) {
            self.captures.module.push(name.clone());
        } else if self.collect_helper(symbol) {
            return;
        } else {
            self.captures.local.push(name.clone());
        }
        if bindings::needs_snapshot(self.semantic, self.node.kind().span(), symbol) {
            self.captures.snapshot.push(name);
        }
    }

    fn collect_helper(&mut self, symbol: SymbolId) -> bool {
        let Some(helper) = local_function(self.semantic, symbol) else {
            return false;
        };
        if matches!(helper, FunctionNode::Arrow(_)) && helper.outer_binding().is_some()
            || bindings::has_properties_in_use(self.semantic, symbol)
        {
            return false;
        }
        let read: Vec<SymbolId> = bindings::outer_symbols(self.semantic, helper.span())
            .into_iter()
            .filter(|outer| *outer != symbol)
            .collect();
        let can_stand_in = |outer: &SymbolId| {
            self.is_visible_to_cached_function(*outer)
                && !bindings::may_change_during_call(self.semantic, self.node, *outer)
        };
        if !read.iter().all(can_stand_in) {
            return false;
        }
        for outer in read {
            self.collect_symbol(outer);
        }
        true
    }
}

fn local_function<'a>(semantic: &Semantic<'a>, symbol: SymbolId) -> Option<FunctionNode<'a>> {
    let scoping = semantic.scoping();
    if scoping.symbol_is_mutated(symbol) || !scoping.symbol_redeclarations(symbol).is_empty() {
        return None;
    }
    match semantic.nodes().kind(scoping.symbol_declaration(symbol)) {
        AstKind::Function(function) => Some(FunctionNode::Function(function)),
        AstKind::VariableDeclarator(declarator) if declarator.id.is_binding_identifier() => {
            FunctionNode::from_expression(declarator.init.as_ref()?)
        }
        _ => None,
    }
}

fn assigned_symbol(semantic: &Semantic<'_>, node: &AstNode<'_>) -> Option<SymbolId> {
    let AstKind::VariableDeclarator(declarator) = semantic.nodes().parent_kind(node.id()) else {
        return None;
    };
    let symbol = declarator.id.get_binding_identifier()?.symbol_id.get()?;
    (!semantic.scoping().symbol_is_mutated(symbol)).then_some(symbol)
}

fn display_name(
    source: &str,
    semantic: &Semantic<'_>,
    node: &AstNode<'_>,
    function: FunctionNode<'_>,
) -> String {
    if let FunctionNode::Function(function) = function
        && let Some(id) = &function.id
    {
        return id.name.to_string();
    }
    let key_text = |span: Span| {
        source[span.start as usize..span.end as usize].trim_matches(['"', '\'']).to_string()
    };
    match semantic.nodes().parent_kind(node.id()) {
        AstKind::VariableDeclarator(declarator) => {
            declarator.id.get_binding_identifier().map(|id| id.name.to_string())
        }
        AstKind::ObjectProperty(property) => Some(key_text(property.key.span())),
        AstKind::ObjectMethodProperty(method) => Some(key_text(method.key.span())),
        AstKind::MethodDefinition(method) => Some(key_text(method.key.span())),
        AstKind::PropertyDefinition(property) => Some(key_text(property.key.span())),
        _ => None,
    }
    .unwrap_or_else(|| "anonymous".to_string())
}

fn is_file_level_export(semantic: &Semantic<'_>, node: &AstNode<'_>) -> bool {
    let nodes = semantic.nodes();
    match nodes.parent_kind(node.id()) {
        AstKind::ExportDefaultDeclaration(_) | AstKind::ExportDeclaration(_) => true,
        AstKind::VariableDeclarator(_) => {
            let declaration = nodes.parent_id(nodes.parent_id(node.id()));
            matches!(nodes.parent_kind(declaration), AstKind::ExportDeclaration(_))
        }
        _ => false,
    }
}

fn line_of(source: &str, span: Span) -> usize {
    source[..span.start as usize].matches('\n').count() + 1
}

fn check_directive(
    source: &str,
    directives: &[Directive<'_>],
    statements: &[Statement<'_>],
) -> Result<(), TransformError> {
    let Some((span, value)) = directive::unknown_cache_directive(directives, statements) else {
        return Ok(());
    };
    let line = line_of(source, span);
    Err(TransformError::Unsupported(format!(
        "'{value}' on line {line} isn't a known cache directive. Use 'use cache', 'use cache: remote' or 'use cache: private'."
    )))
}

fn directive_text(kind: &str) -> String {
    if kind == "default" { "'use cache'".to_string() } else { format!("'use cache: {kind}'") }
}

fn enclosing_cache_kind<'k>(
    semantic: &Semantic<'_>,
    node: &AstNode<'_>,
    kinds: &'k FxHashMap<NodeId, String>,
) -> Option<&'k str> {
    let nodes = semantic.nodes();
    let mut id = node.id();
    loop {
        let parent = nodes.parent_id(id);
        if parent == id {
            return None;
        }
        if let Some(kind) = kinds.get(&parent) {
            return Some(kind);
        }
        id = parent;
    }
}

fn check_nesting(
    source: &str,
    function: FunctionNode<'_>,
    name: &str,
    kind: &str,
    outer: &str,
) -> Result<(), TransformError> {
    let why = match (outer, kind) {
        ("private", "remote") => "a visitor's data could end up in a cache that everyone shares",
        ("private", _) | (_, "default" | "remote") => return Ok(()),
        _ => "every visitor would share its result",
    };
    let (inner, outer) = (directive_text(kind), directive_text(outer));
    Err(unsupported(
        source,
        function,
        name,
        &format!(
            "uses {inner} inside a function with {outer}, but {why}. Move it out of that function."
        ),
    ))
}

fn unsupported(source: &str, function: FunctionNode<'_>, name: &str, why: &str) -> TransformError {
    let line = line_of(source, function.span());
    TransformError::Unsupported(format!("`{name}` on line {line} {why}"))
}

fn check_cacheable(
    source: &str,
    function: FunctionNode<'_>,
    name: &str,
) -> Result<(), TransformError> {
    if function.is_generator() {
        return Err(unsupported(
            source,
            function,
            name,
            "is a generator, which can't be cached. Return the finished value instead.",
        ));
    }
    if !function.is_async() {
        return Err(unsupported(
            source,
            function,
            name,
            "isn't async. A function that uses 'use cache' must be async.",
        ));
    }
    Ok(())
}

fn check_outer_bindings(
    source: &str,
    function: FunctionNode<'_>,
    name: &str,
) -> Result<(), TransformError> {
    if let Some(binding) = function.outer_binding() {
        return Err(unsupported(
            source,
            function,
            name,
            &format!(
                "uses `{binding}`, which isn't part of the cache key. Pass the values it needs as arguments."
            ),
        ));
    }
    Ok(())
}

fn wrap_in_place(
    function: FunctionNode<'_>,
    kind: &str,
    name: &str,
    ref_id: &str,
    captures: &Captures,
) -> Vec<Edit> {
    let ref_id = hoist::js_string(ref_id);
    let snapshot = captures.snapshot.join(", ");
    let (keep, kept) = if snapshot.is_empty() {
        (String::new(), String::new())
    } else {
        (format!("(({snapshot}) => "), format!(")({snapshot})"))
    };
    let open = format!(
        "(...$$cacheArgs) {}{{ try {{ return {keep}$$cache__({}, {ref_id}, {}, ($$module, ...$$rest) => ({}",
        if matches!(function, FunctionNode::Arrow(_)) { "=> " } else { "" },
        hoist::js_string(kind),
        function.param_count(),
        function.inner_head(),
    );
    let mut module = ref_id;
    for name in &captures.module {
        let _ = write!(module, ", {name}");
    }
    let close = format!(
        ")(...$$rest), [[{module}], ...$$cacheArgs], {{ name: {}, values: {{ {} }} }}){kept}; }} catch (e) {{ if (e !== null && typeof e === \"object\" && typeof e.then === \"function\") return await e; throw e; }} }}",
        hoist::js_string(name),
        captures.local.join(", "),
    );

    let mut edits = vec![Edit::insert(function.params_start(), open)];
    if let Some(body) = function.body() {
        edits.extend(
            directive::leading_framework_directive_spans(&body.directives, &body.statements)
                .into_iter()
                .map(|span| Edit { span, text: String::new() }),
        );
    }
    edits.push(Edit::insert(function.span().end, close));
    edits
}

/// Finds functions the top-level transform can't handle by itself: nested cached functions
/// and ones that have to be reported as errors.
struct SpecialCaseFinder<'t> {
    top_level: &'t FxHashSet<Span>,
    found: bool,
}

impl SpecialCaseFinder<'_> {
    fn is_plain_top_level(&self, function: FunctionNode<'_>) -> bool {
        function.is_async() && !function.is_generator() && self.top_level.contains(&function.span())
    }

    fn check(&mut self, function: FunctionNode<'_>) {
        let Some(body) = function.body() else { return };
        let (directives, statements) = (&body.directives, &body.statements);
        self.found |= directive::unknown_cache_directive(directives, statements).is_some()
            || (directive::has_use_cache_directive(directives, statements)
                && !self.is_plain_top_level(function));
    }

    fn check_file_level_export(&mut self, statement: &Statement<'_>) {
        let function = match statement {
            Statement::ExportDeclaration(export) => match &export.declaration {
                Declaration::FunctionDeclaration(function) => Some(function),
                _ => None,
            },
            Statement::ExportDefaultDeclaration(export) => match &export.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(function) => Some(function),
                _ => None,
            },
            _ => return,
        };
        self.found |= !function
            .is_some_and(|function| self.is_plain_top_level(FunctionNode::Function(function)));
    }
}

impl<'a> Visit<'a> for SpecialCaseFinder<'_> {
    fn visit_function(&mut self, function: &Function<'a>, flags: ScopeFlags) {
        self.check(FunctionNode::Function(function));
        if !self.found {
            walk::walk_function(self, function, flags);
        }
    }

    fn visit_arrow_function_expression(&mut self, arrow: &ArrowFunctionExpression<'a>) {
        self.check(FunctionNode::Arrow(arrow));
        if !self.found {
            walk::walk_arrow_function_expression(self, arrow);
        }
    }
}

fn has_special_cases(
    program: &Program<'_>,
    top_level: &FxHashSet<Span>,
    is_file_cached: bool,
) -> bool {
    let mut finder = SpecialCaseFinder { top_level, found: false };
    if is_file_cached {
        for statement in &program.body {
            finder.check_file_level_export(statement);
        }
    }
    if !finder.found {
        finder.visit_program(program);
    }
    finder.found
}

/// Wraps every cached function that isn't a top-level declaration where it stands, so it
/// keeps its access to the variables around it.
pub fn wrap_nested_functions(
    source: &str,
    filename: &str,
    hash_salt: &str,
    program: &Program<'_>,
    top_level: &FxHashSet<Span>,
) -> Result<Vec<Edit>, TransformError> {
    check_directive(source, &program.directives, &program.body)?;
    let file_kind = directive::extract_file_level_cache_kind(&program.directives, &program.body);
    if !has_special_cases(program, top_level, file_kind.is_some()) {
        return Ok(Vec::new());
    }
    let semantic = SemanticBuilder::new().with_build_nodes(true).build(program).semantic;
    let mut edits = Vec::new();
    let mut index = 0usize;
    let mut kinds: FxHashMap<NodeId, String> = FxHashMap::default();

    for node in semantic.nodes().iter() {
        let Some(function) = FunctionNode::from_kind(node.kind()) else { continue };
        let body = function.body();
        if body.is_none() && matches!(function, FunctionNode::Function(_)) {
            continue;
        }
        if let Some(body) = body {
            check_directive(source, &body.directives, &body.statements)?;
        }
        let own_kind = body
            .filter(|body| directive::has_use_cache_directive(&body.directives, &body.statements))
            .map(|body| {
                directive::extract_cache_kind(&body.directives, &body.statements)
                    .filter(|kind| !kind.is_empty())
                    .unwrap_or_else(|| "default".to_string())
            });
        let kind = if let Some(kind) = own_kind {
            kind
        } else if let Some(kind) = &file_kind
            && is_file_level_export(&semantic, node)
        {
            kind.clone()
        } else {
            continue;
        };

        let name = display_name(source, &semantic, node, function);
        check_cacheable(source, function, &name)?;
        if let Some(outer) = enclosing_cache_kind(&semantic, node, &kinds) {
            check_nesting(source, function, &name, &kind, outer)?;
        }
        kinds.insert(node.id(), kind.clone());
        if top_level.contains(&function.span()) {
            continue;
        }
        check_outer_bindings(source, function, &name)?;

        let mut collector = CaptureCollector {
            semantic: &semantic,
            own_symbol: assigned_symbol(&semantic, node),
            node,
            seen: FxHashSet::default(),
            captures: Captures::default(),
        };
        collector.collect(function.span());

        let ref_id =
            id::generate_reference_id(hash_salt, filename, &format!("{name}#{index}"), true);
        edits.extend(wrap_in_place(function, &kind, &name, &ref_id, &collector.captures));
        index += 1;
    }

    Ok(edits)
}
