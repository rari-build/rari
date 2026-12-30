use rari_ast::oxc::{
    ast::{
        AstKind,
        ast::{BindingPattern, Expression},
    },
    semantic::{AstNode, NodeId, Reference, Semantic, SymbolId},
    span::{GetSpan, Span},
};
use rustc_hash::FxHashSet;

/// The outer variables that code reads or writes.
pub fn outer_symbols(semantic: &Semantic<'_>, span: Span) -> Vec<SymbolId> {
    outer_symbols_where(semantic, span, |_| true)
}

fn outer_symbols_where(
    semantic: &Semantic<'_>,
    span: Span,
    is_included: impl Fn(NodeId) -> bool,
) -> Vec<SymbolId> {
    let scoping = semantic.scoping();
    semantic
        .nodes()
        .iter()
        .filter_map(|node| match node.kind() {
            AstKind::IdentifierReference(ident) if span.contains_inclusive(ident.span) => {
                let reference = scoping.get_reference(ident.reference_id.get()?);
                reference.symbol_id().filter(|_| reference.is_value() && is_included(node.id()))
            }
            _ => None,
        })
        .filter(|symbol| !span.contains_inclusive(scoping.symbol_span(*symbol)))
        .collect()
}

fn is_reassigned(semantic: &Semantic<'_>, symbol: SymbolId) -> bool {
    let scoping = semantic.scoping();
    scoping.symbol_is_mutated(symbol) || !scoping.symbol_redeclarations(symbol).is_empty()
}

fn writes<'s>(
    semantic: &'s Semantic<'_>,
    symbol: SymbolId,
) -> impl Iterator<Item = &'s Reference> + 's {
    semantic.scoping().get_resolved_references(symbol).filter(|reference| reference.is_write())
}

/// Whether a reference only looks at a value, as `typeof load` does, so it can't run its code.
fn is_only_checked(semantic: &Semantic<'_>, reference: NodeId) -> bool {
    let nodes = semantic.nodes();
    let mut value = nodes.kind(reference).span();
    for ancestor in nodes.ancestors(reference) {
        match ancestor.kind() {
            AstKind::ParenthesizedExpression(_)
            | AstKind::TSAsExpression(_)
            | AstKind::TSSatisfiesExpression(_)
            | AstKind::TSNonNullExpression(_)
            | AstKind::TSTypeAssertion(_)
            | AstKind::ChainExpression(_)
            | AstKind::StaticMemberExpression(_) => value = ancestor.kind().span(),
            AstKind::UnaryExpression(_) | AstKind::BinaryExpression(_) => return true,
            AstKind::IfStatement(branch) => return branch.test.span() == value,
            AstKind::ConditionalExpression(choice) => return choice.test.span() == value,
            _ => return false,
        }
    }
    false
}

/// The functions, classes and objects that a value can be.
fn push_code_of(value: &Expression<'_>, spans: &mut Vec<Span>) {
    match value.get_inner_expression() {
        Expression::ConditionalExpression(choice) => {
            push_code_of(&choice.consequent, spans);
            push_code_of(&choice.alternate, spans);
        }
        Expression::LogicalExpression(choice) => {
            push_code_of(&choice.left, spans);
            push_code_of(&choice.right, spans);
        }
        code @ (Expression::FunctionExpression(_)
        | Expression::ArrowFunctionExpression(_)
        | Expression::ClassExpression(_)
        | Expression::ObjectExpression(_)) => spans.push(code.span()),
        _ => {}
    }
}

/// The code of a function and of every function, class or object in the file it can reach.
fn reachable_code(semantic: &Semantic<'_>, function: Span) -> Vec<Span> {
    let mut spans = vec![function];
    let mut seen = FxHashSet::default();
    let mut next = 0;
    while let Some(span) = spans.get(next).copied() {
        next += 1;
        let can_run = |reference| !is_only_checked(semantic, reference);
        for symbol in outer_symbols_where(semantic, span, can_run) {
            if !seen.insert(symbol) {
                continue;
            }
            let declaration = semantic.nodes().kind(semantic.scoping().symbol_declaration(symbol));
            if matches!(
                declaration,
                AstKind::Function(_) | AstKind::Class(_) | AstKind::VariableDeclarator(_)
            ) {
                spans.push(declaration.span());
            }
            for write in writes(semantic, symbol) {
                if let AstKind::AssignmentExpression(assignment) =
                    semantic.nodes().parent_kind(write.node_id())
                {
                    push_code_of(&assignment.right, &mut spans);
                }
            }
        }
    }
    spans
}

fn is_written_while_running(semantic: &Semantic<'_>, function: Span, symbol: SymbolId) -> bool {
    let code = reachable_code(semantic, function);
    writes(semantic, symbol).any(|write| {
        let at = semantic.nodes().kind(write.node_id()).span();
        code.iter().any(|span| span.contains_inclusive(at))
    })
}

/// Whether the function has to run with the value a variable had when it was called. It starts
/// later than that, so other code may have changed the variable. Functions that set it
/// themselves need the variable itself.
pub fn needs_snapshot(semantic: &Semantic<'_>, function: Span, symbol: SymbolId) -> bool {
    is_reassigned(semantic, symbol) && !is_written_while_running(semantic, function, symbol)
}

fn enclosing_function(semantic: &Semantic<'_>, node: NodeId) -> Option<NodeId> {
    semantic
        .nodes()
        .ancestors(node)
        .find(|ancestor| {
            matches!(ancestor.kind(), AstKind::Function(_) | AstKind::ArrowFunctionExpression(_))
        })
        .map(AstNode::id)
}

fn is_loop(kind: AstKind<'_>) -> bool {
    matches!(
        kind,
        AstKind::ForStatement(_)
            | AstKind::ForInStatement(_)
            | AstKind::ForOfStatement(_)
            | AstKind::WhileStatement(_)
            | AstKind::DoWhileStatement(_)
    )
}

/// Whether nothing assigns the variable anymore once the function exists.
fn is_settled_before(semantic: &Semantic<'_>, function: &AstNode<'_>, symbol: SymbolId) -> bool {
    let nodes = semantic.nodes();
    let declaration = semantic.scoping().symbol_declaration(symbol);
    let owner = enclosing_function(semantic, declaration);
    let created_at = function.kind().span();
    let is_hoisted =
        matches!(function.kind(), AstKind::Function(function) if function.is_declaration());
    if is_hoisted || enclosing_function(semantic, function.id()) != owner {
        return false;
    }
    writes(semantic, symbol).all(|write| {
        let node = write.node_id();
        let runs_again = nodes.ancestors(node).any(|ancestor| {
            let span = ancestor.kind().span();
            is_loop(ancestor.kind())
                && span.contains_inclusive(created_at)
                && !span.contains_inclusive(nodes.kind(declaration).span())
        });
        enclosing_function(semantic, node) == owner
            && nodes.kind(node).span().end <= created_at.start
            && !runs_again
    })
}

/// Whether a helper could read another value of the variable than the call it runs for.
pub fn may_change_during_call(
    semantic: &Semantic<'_>,
    function: &AstNode<'_>,
    symbol: SymbolId,
) -> bool {
    needs_snapshot(semantic, function.kind().span(), symbol)
        && !is_settled_before(semantic, function, symbol)
}

/// Whether code uses properties of a function, which could hold any value.
pub fn has_properties_in_use(semantic: &Semantic<'_>, symbol: SymbolId) -> bool {
    let nodes = semantic.nodes();
    semantic.scoping().get_resolved_references(symbol).any(|reference| {
        let user = nodes.ancestors(reference.node_id()).map(AstNode::kind).find(|kind| {
            !matches!(
                kind,
                AstKind::ParenthesizedExpression(_)
                    | AstKind::TSAsExpression(_)
                    | AstKind::TSSatisfiesExpression(_)
                    | AstKind::TSNonNullExpression(_)
                    | AstKind::TSTypeAssertion(_)
            )
        });
        match user {
            Some(AstKind::StaticMemberExpression(member)) => {
                !matches!(member.property.name.as_str(), "call" | "apply" | "bind")
            }
            Some(AstKind::VariableDeclarator(declarator)) => {
                !matches!(declarator.id, BindingPattern::BindingIdentifier(_))
            }
            Some(
                AstKind::ComputedMemberExpression(_)
                | AstKind::JSXMemberExpression(_)
                | AstKind::SpreadElement(_),
            ) => true,
            _ => false,
        }
    })
}
