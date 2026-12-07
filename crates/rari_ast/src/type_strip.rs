use oxc::{
    allocator::Allocator,
    ast::ast::{
        AccessorPropertyType, Class, ClassElement, Declaration, ExportDefaultDeclarationKind,
        FormalParameter, Function, ImportDeclarationSpecifier, MethodDefinitionType,
        PropertyDefinitionType, Statement, TSAsExpression, TSClassImplements,
        TSNamespaceDeclaration, TSNamespaceDeclarationBody, TSNonNullExpression,
        TSSatisfiesExpression, TSThisParameter, TSType, TSTypeAnnotation, TSTypeAssertion,
        TSTypeParameterDeclaration, TSTypeParameterInstantiation, VariableDeclarator,
    },
    ast_visit::{Visit, walk},
    parser::Parser,
    span::{GetSpan, SourceType, Span},
    syntax::scope::ScopeFlags,
};
use thiserror::Error;

const TS_MODIFIERS: &[&str] =
    &["public", "private", "protected", "readonly", "override", "abstract", "declare"];

pub struct TypeStripOptions {
    pub module: Option<bool>,
}

#[derive(Debug, Error)]
#[error("{0}")]
pub struct TypeStripError(String);

pub fn type_strip(code: &str, options: &TypeStripOptions) -> Result<String, TypeStripError> {
    let source_type = match options.module {
        Some(true) => SourceType::ts(),
        Some(false) => SourceType::ts().with_script(true),
        None => SourceType::ts().with_unambiguous(true),
    };
    let allocator = Allocator::default();
    let ret = Parser::new(&allocator, code, source_type).parse();
    if let Some(diagnostic) = ret.diagnostics.first() {
        return Err(TypeStripError(diagnostic.message.to_string()));
    }

    let mut stripper = Stripper { source: code, blanks: Vec::new(), error: None };
    stripper.visit_program(&ret.program);
    if let Some(error) = stripper.error {
        return Err(TypeStripError(error));
    }

    let mut bytes = code.as_bytes().to_vec();
    for span in stripper.blanks {
        let Some(source) = code.get(span.start as usize..span.end as usize) else {
            continue;
        };
        for (offset, c) in source.char_indices() {
            if is_js_whitespace_or_line_terminator(c) {
                continue;
            }
            let start = span.start as usize + offset;
            let blank: &[u8] = match c.len_utf8() {
                1 => b" ",
                2 => "\u{00A0}".as_bytes(),
                3 => "\u{2002}".as_bytes(),
                _ => " \u{FEFF}".as_bytes(),
            };
            if let Some(target) = bytes.get_mut(start..start + blank.len()) {
                target.copy_from_slice(blank);
            }
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

const fn is_js_whitespace_or_line_terminator(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

#[derive(Clone, Copy)]
enum Strip {
    Blank,
    Keep,
    Unsupported(&'static str),
}

struct Stripper<'s> {
    source: &'s str,
    blanks: Vec<Span>,
    error: Option<String>,
}

impl Stripper<'_> {
    fn blank(&mut self, span: Span) {
        if !span.is_empty() {
            self.blanks.push(span);
        }
    }

    fn unsupported(&mut self, what: &str) {
        if self.error.is_none() {
            self.error = Some(format!("TypeScript {what} is not supported in strip-only mode"));
        }
    }

    fn slice(&self, start: u32, end: u32) -> &str {
        self.source.get(start as usize..end as usize).unwrap_or_default()
    }

    fn blank_char(&mut self, start: u32, end: u32, ch: u8) {
        if let Some(offset) = self.slice(start, end).bytes().position(|byte| byte == ch) {
            let position = start + offset as u32;
            self.blank(Span::new(position, position + 1));
        }
    }

    fn blank_with_trailing_comma(&mut self, span: Span) {
        let rest = self.source.get(span.end as usize..).unwrap_or_default();
        let trimmed = rest.trim_start();
        if trimmed.starts_with(',') {
            let comma = span.end + (rest.len() - trimmed.len()) as u32;
            self.blank(Span::new(span.start, comma + 1));
        } else {
            self.blank(span);
        }
    }

    fn blank_modifiers(&mut self, start: u32, end: u32) {
        let text = self.slice(start, end);
        let bytes = text.as_bytes();
        let mut found = Vec::new();
        let mut index = 0;
        while index < bytes.len() {
            let is_word_start = bytes.get(index).is_some_and(u8::is_ascii_alphabetic)
                && (index == 0
                    || !bytes.get(index - 1).is_some_and(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$' | b'@' | b'.' | b'#')
                    }));
            if !is_word_start {
                index += 1;
                continue;
            }
            let word_end = bytes
                .get(index..)
                .and_then(|tail| tail.iter().position(|b| !b.is_ascii_alphanumeric()))
                .map_or(bytes.len(), |len| index + len);
            if text.get(index..word_end).is_some_and(|word| TS_MODIFIERS.contains(&word)) {
                found.push(Span::new(start + index as u32, start + word_end as u32));
            }
            index = word_end;
        }
        for span in found {
            self.blank(span);
        }
    }

    fn element_modifier_start(span: Span, decorators_end: Option<u32>) -> u32 {
        decorators_end.unwrap_or(span.start)
    }

    fn classify_declaration(declaration: &Declaration<'_>) -> Strip {
        match declaration {
            Declaration::TSTypeAliasDeclaration(_) | Declaration::TSInterfaceDeclaration(_) => {
                Strip::Blank
            }
            Declaration::VariableDeclaration(it) if it.declare => Strip::Blank,
            Declaration::FunctionDeclaration(it) if it.declare || it.body.is_none() => Strip::Blank,
            Declaration::ClassDeclaration(it) if it.declare => Strip::Blank,
            Declaration::TSEnumDeclaration(it) => {
                if it.declare {
                    Strip::Blank
                } else {
                    Strip::Unsupported("enum")
                }
            }
            Declaration::TSExternalModuleDeclaration(it) => {
                if it.declare {
                    Strip::Blank
                } else {
                    Strip::Unsupported("module declaration")
                }
            }
            Declaration::TSGlobalDeclaration(_) => Strip::Blank,
            Declaration::TSNamespaceDeclaration(it) => {
                if it.declare || is_type_only_namespace(it) {
                    Strip::Blank
                } else {
                    Strip::Unsupported("namespace declaration")
                }
            }
            Declaration::TSImportEqualsDeclaration(it) => {
                if it.import_kind.is_type() {
                    Strip::Blank
                } else {
                    Strip::Unsupported("import equals declaration")
                }
            }
            Declaration::VariableDeclaration(_)
            | Declaration::FunctionDeclaration(_)
            | Declaration::ClassDeclaration(_) => Strip::Keep,
        }
    }

    fn apply(&mut self, strip: Strip, span: Span) -> bool {
        match strip {
            Strip::Blank => {
                self.blank(span);
                true
            }
            Strip::Unsupported(what) => {
                self.unsupported(what);
                true
            }
            Strip::Keep => false,
        }
    }
}

fn is_type_only_namespace(namespace: &TSNamespaceDeclaration<'_>) -> bool {
    match &namespace.body {
        TSNamespaceDeclarationBody::TSNamespaceDeclaration(inner) => is_type_only_namespace(inner),
        TSNamespaceDeclarationBody::TSModuleBlock(block) => {
            block.body.iter().all(|statement| match statement {
                Statement::ExportDeclaration(export) => {
                    matches!(Stripper::classify_declaration(&export.declaration), Strip::Blank)
                }
                _ => statement.as_declaration().is_some_and(|declaration| {
                    matches!(Stripper::classify_declaration(declaration), Strip::Blank)
                }),
            })
        }
    }
}

impl<'a> Visit<'a> for Stripper<'_> {
    fn visit_statement(&mut self, it: &Statement<'a>) {
        if let Some(declaration) = it.as_declaration() {
            if self.apply(Self::classify_declaration(declaration), it.span()) {
                return;
            }
            walk::walk_statement(self, it);
            return;
        }
        match it {
            Statement::ImportDeclaration(import) => {
                if import.import_kind.is_type() {
                    self.blank(import.span);
                    return;
                }
                for specifier in import.specifiers.iter().flatten() {
                    if let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier
                        && specifier.import_kind.is_type()
                    {
                        self.blank_with_trailing_comma(specifier.span);
                    }
                }
            }
            Statement::ExportNamedDeclaration(export) => {
                if export.export_kind.is_type() {
                    self.blank(export.span);
                    return;
                }
                for specifier in &export.specifiers {
                    if specifier.export_kind.is_type() {
                        self.blank_with_trailing_comma(specifier.span);
                    }
                }
            }
            Statement::ExportFromDeclaration(export) => {
                if export.export_kind.is_type() {
                    self.blank(export.span);
                    return;
                }
                for specifier in &export.specifiers {
                    if specifier.export_kind.is_type() {
                        self.blank_with_trailing_comma(specifier.span);
                    }
                }
            }
            Statement::ExportAllDeclaration(export) => {
                if export.export_kind.is_type() {
                    self.blank(export.span);
                }
            }
            Statement::ExportDeclaration(export) => {
                if !self.apply(Self::classify_declaration(&export.declaration), export.span) {
                    walk::walk_statement(self, it);
                }
            }
            Statement::ExportDefaultDeclaration(export) => match &export.declaration {
                ExportDefaultDeclarationKind::TSInterfaceDeclaration(_) => self.blank(export.span),
                ExportDefaultDeclarationKind::FunctionDeclaration(function)
                    if function.body.is_none() =>
                {
                    self.blank(export.span);
                }
                _ => walk::walk_statement(self, it),
            },
            Statement::TSExportAssignment(_) => self.unsupported("export assignment"),
            Statement::TSNamespaceExportDeclaration(declaration) => self.blank(declaration.span),
            _ => walk::walk_statement(self, it),
        }
    }

    fn visit_ts_type_annotation(&mut self, it: &TSTypeAnnotation<'a>) {
        self.blank(it.span);
    }

    fn visit_ts_type(&mut self, _it: &TSType<'a>) {}

    fn visit_ts_type_parameter_declaration(&mut self, it: &TSTypeParameterDeclaration<'a>) {
        self.blank(it.span);
    }

    fn visit_ts_type_parameter_instantiation(&mut self, it: &TSTypeParameterInstantiation<'a>) {
        self.blank(it.span);
    }

    fn visit_ts_this_parameter(&mut self, it: &TSThisParameter<'a>) {
        self.blank_with_trailing_comma(it.span);
    }

    fn visit_ts_class_implements(&mut self, _it: &TSClassImplements<'a>) {}

    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        if it.declare || it.body.is_none() {
            self.blank(it.span);
            return;
        }
        walk::walk_function(self, it, flags);
    }

    fn visit_formal_parameter(&mut self, it: &FormalParameter<'a>) {
        if it.accessibility.is_some() || it.readonly || it.r#override {
            self.unsupported("parameter property");
            return;
        }
        if it.optional {
            let end =
                it.type_annotation.as_ref().map_or(it.span.end, |annotation| annotation.span.start);
            self.blank_char(it.pattern.span().end, end, b'?');
        }
        walk::walk_formal_parameter(self, it);
    }

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        if it.definite
            && let Some(annotation) = &it.type_annotation
        {
            self.blank_char(it.id.span().end, annotation.span.start, b'!');
        }
        walk::walk_variable_declarator(self, it);
    }

    fn visit_class(&mut self, it: &Class<'a>) {
        if it.declare {
            self.blank(it.span);
            return;
        }
        let decorators_end = it.decorators.last().map(|decorator| decorator.span.end);
        if it.r#abstract {
            let end = it.id.as_ref().map_or(it.body.span.start, |id| id.span.start);
            self.blank_modifiers(decorators_end.unwrap_or(it.span.start), end);
        }
        if let (Some(first), Some(last)) = (it.implements.first(), it.implements.last()) {
            let search_start = decorators_end.unwrap_or(it.span.start);
            if let Some(offset) = self.slice(search_start, first.span.start).rfind("implements") {
                self.blank(Span::new(search_start + offset as u32, last.span.end));
            }
        }
        walk::walk_class(self, it);
    }

    fn visit_class_element(&mut self, it: &ClassElement<'a>) {
        match it {
            ClassElement::TSIndexSignature(signature) => {
                self.blank(signature.span);
                return;
            }
            ClassElement::PropertyDefinition(property) => {
                if property.declare
                    || property.r#type == PropertyDefinitionType::TSAbstractPropertyDefinition
                {
                    self.blank(property.span);
                    return;
                }
                let decorators_end = property.decorators.last().map(|d| d.span.end);
                let key = property.key.span();
                self.blank_modifiers(
                    Self::element_modifier_start(property.span, decorators_end),
                    key.start,
                );
                let end = property
                    .type_annotation
                    .as_ref()
                    .map(|annotation| annotation.span.start)
                    .or_else(|| property.value.as_ref().map(|value| value.span().start))
                    .unwrap_or(property.span.end);
                if property.optional {
                    self.blank_char(key.end, end, b'?');
                }
                if property.definite {
                    self.blank_char(key.end, end, b'!');
                }
            }
            ClassElement::MethodDefinition(method) => {
                if method.r#type == MethodDefinitionType::TSAbstractMethodDefinition
                    || method.value.body.is_none()
                {
                    self.blank(method.span);
                    return;
                }
                let decorators_end = method.decorators.last().map(|d| d.span.end);
                let key = method.key.span();
                self.blank_modifiers(
                    Self::element_modifier_start(method.span, decorators_end),
                    key.start,
                );
                if method.optional {
                    self.blank_char(key.end, method.value.params.span.start, b'?');
                }
            }
            ClassElement::AccessorProperty(accessor) => {
                if accessor.r#type == AccessorPropertyType::TSAbstractAccessorProperty {
                    self.blank(accessor.span);
                    return;
                }
                let decorators_end = accessor.decorators.last().map(|d| d.span.end);
                let key = accessor.key.span();
                self.blank_modifiers(
                    Self::element_modifier_start(accessor.span, decorators_end),
                    key.start,
                );
                if accessor.definite
                    && let Some(annotation) = &accessor.type_annotation
                {
                    self.blank_char(key.end, annotation.span.start, b'!');
                }
            }
            ClassElement::StaticBlock(_) => {}
        }
        walk::walk_class_element(self, it);
    }

    fn visit_ts_as_expression(&mut self, it: &TSAsExpression<'a>) {
        self.blank(Span::new(it.expression.span().end, it.span.end));
        self.visit_expression(&it.expression);
    }

    fn visit_ts_satisfies_expression(&mut self, it: &TSSatisfiesExpression<'a>) {
        self.blank(Span::new(it.expression.span().end, it.span.end));
        self.visit_expression(&it.expression);
    }

    fn visit_ts_non_null_expression(&mut self, it: &TSNonNullExpression<'a>) {
        self.blank(Span::new(it.span.end.saturating_sub(1), it.span.end));
        self.visit_expression(&it.expression);
    }

    fn visit_ts_type_assertion(&mut self, _it: &TSTypeAssertion<'a>) {
        self.unsupported("angle-bracket type assertion");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip(code: &str) -> Result<String, TypeStripError> {
        type_strip(code, &TypeStripOptions { module: None })
    }

    fn stripped(code: &str) -> String {
        let result = strip(code);
        assert!(result.is_ok(), "failed to strip {code:?}: {result:?}");
        let output = result.unwrap_or_default();
        assert_eq!(output.len(), code.len());
        output
    }

    #[test]
    fn strips_basic_types() {
        assert_eq!(stripped("const x: number = 5;"), "const x         = 5;");
    }

    #[test]
    fn strips_function_types() {
        assert_eq!(
            stripped("function foo(a: string, b: number): string { return a + b; }"),
            "function foo(a        , b        )         { return a + b; }"
        );
    }

    #[test]
    fn strips_interface_and_alias() {
        assert_eq!(
            stripped("interface Foo {\n  bar: string;\n}\nconst x = 1;"),
            "               \n              \n \nconst x = 1;"
        );
        assert_eq!(
            stripped("type Foo = string;\nconst x = 1;"),
            "                  \nconst x = 1;"
        );
    }

    #[test]
    fn strips_generics() {
        assert_eq!(
            stripped("function id<T>(x: T): T { return x; }\nid<number>(1);"),
            "function id   (x   )    { return x; }\nid        (1);"
        );
    }

    #[test]
    fn strips_class_members() {
        assert_eq!(
            stripped(
                "abstract class A<T> extends B<T> implements C, D {\n  private readonly x?: number;\n  declare y: string;\n  public static m(): void {}\n  abstract n(): void;\n}"
            ),
            "         class A    extends B                    {\n                   x         ;\n                    \n         static m()       {}\n                     \n}"
        );
    }

    #[test]
    fn strips_arrow_function() {
        assert_eq!(
            stripped("const fn = (a: string, b: number): string => { return a + b; };"),
            "const fn = (a        , b        )         => { return a + b; };"
        );
    }

    #[test]
    fn strips_assertions() {
        assert_eq!(stripped("const x = \"hello\" as string;"), "const x = \"hello\"          ;");
        assert_eq!(stripped("const x = value satisfies T;"), "const x = value            ;");
        assert_eq!(stripped("const x = value!;"), "const x = value ;");
    }

    #[test]
    fn strips_type_imports_and_exports() {
        assert_eq!(
            stripped("import type { MyType } from \"./types\";"),
            "                                      "
        );
        assert_eq!(
            stripped("import { type A, B } from \"./x\";\nexport { type C, B };"),
            "import {         B } from \"./x\";\nexport {         B };"
        );
        assert_eq!(stripped("export type { C } from \"./c\";"), "                             ");
    }

    #[test]
    fn strips_declarations_and_overloads() {
        assert_eq!(
            stripped("declare const x: number;\nfunction f(a: string): void;\nfunction f(a) {}"),
            "                        \n                            \nfunction f(a) {}"
        );
    }

    #[test]
    fn strips_optional_params_and_this() {
        assert_eq!(
            stripped("function foo(this: Window, a?: string) { return a; }"),
            "function foo(              a         ) { return a; }"
        );
    }

    #[test]
    fn strips_definite_assignment() {
        assert_eq!(stripped("let x!: number;"), "let x         ;");
    }

    #[test]
    fn strips_type_only_namespace() {
        assert_eq!(
            stripped("namespace N {\n  export type T = string;\n}"),
            "             \n                         \n "
        );
    }

    #[test]
    fn preserves_runtime_code() {
        let code = "const x: number = 5;\nconsole.log(x);\nfunction add(a: number, b: number): number {\n  return a + b;\n}\nadd(1, 2);";
        assert_eq!(
            stripped(code),
            "const x         = 5;\nconsole.log(x);\nfunction add(a        , b        )         {\n  return a + b;\n}\nadd(1, 2);"
        );
    }

    #[test]
    fn module_option() {
        let result = type_strip("const x: number = 5;", &TypeStripOptions { module: Some(true) });
        assert_eq!(result.ok().as_deref(), Some("const x         = 5;"));
    }

    #[test]
    fn rejects_unsupported_syntax() {
        for code in [
            "enum Color {\n  Red,\n}",
            "namespace MyNamespace {\n  export const x: number = 5;\n}",
            "class A { constructor(private x: number) {} }",
            "import fs = require('fs');",
            "export = foo;",
            "const x = <string>y;",
        ] {
            assert!(strip(code).is_err(), "{code}");
        }
    }

    #[test]
    fn rejects_syntax_errors() {
        assert!(strip("const x: = 5;").is_err());
    }

    #[test]
    fn empty_code() {
        assert_eq!(stripped(""), "");
    }

    #[test]
    fn non_ascii_types_keep_byte_and_utf16_positions() {
        let code = "let a: \"é中😀\" = 1; foo();\nlet b: \"\u{2028}\" = 2;";
        let out = stripped(code);
        assert_eq!(out.len(), code.len());
        let utf16_col = |s: &str| s.find("foo").map(|i| s[..i].encode_utf16().count());
        assert_eq!(utf16_col(&out), utf16_col(code));
        assert_eq!(out.matches('\u{2028}').count(), 1);
        assert!(out.starts_with("let a"));
        assert!(!out.contains('é') && !out.contains('中') && !out.contains('😀'));
    }
}
