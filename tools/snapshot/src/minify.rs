use rari_ast::oxc::{
    allocator::Allocator,
    ast::ast::Comment,
    codegen::{Codegen, CodegenOptions, CommentOptions},
    parser::Parser,
    span::SourceType,
};

pub fn minify_whitespace(specifier: &str, source: &str, source_type: SourceType) -> String {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, source_type).parse();
    assert!(
        !parsed.fatal_error && parsed.diagnostics.is_empty(),
        "Failed to parse '{specifier}' for minifying: {:?}",
        parsed.diagnostics
    );

    let options = CodegenOptions {
        minify: true,
        ascii_only: source.is_ascii(),
        comments: CommentOptions::disabled(),
        ..Default::default()
    };
    let code =
        Codegen::new().with_options(options).with_source_text(source).build(&parsed.program).code;

    let mut output = copyright_notices(source, &parsed.program.comments);
    output.push_str(&code);
    output
}

fn copyright_notices(source: &str, comments: &[Comment]) -> String {
    let mut notices = String::new();
    for block in comments.chunk_by(|a, b| is_same_block(source, a, b)) {
        let (Some(first), Some(last)) = (block.first(), block.last()) else { continue };
        let text = &source[first.span.start as usize..last.span.end as usize];
        let lowercase = text.to_ascii_lowercase();
        if lowercase.contains("copyright") || lowercase.contains("@license") {
            notices.push_str(text);
            notices.push('\n');
        }
    }
    notices
}

fn is_same_block(source: &str, a: &Comment, b: &Comment) -> bool {
    source[a.span.end as usize..b.span.start as usize].trim().is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minify(source: &str) -> String {
        minify_whitespace("ext:test/module.js", source, SourceType::mjs())
    }

    #[test]
    fn removes_comments_and_whitespace_without_renaming() {
        let source = "// note\nexport function add(first, second) {\n  /* sum */\n  return first + second;\n}\n";

        assert_eq!(minify(source), "export function add(first,second){return first+second}");
    }

    #[test]
    fn keeps_the_whole_copyright_block() {
        let source = "// Copyright Joyent, Inc.\n// Permission is granted.\n\nlet a = 1;\n// note\nlet b = 2;\n";

        let output = minify(source);

        assert!(output.starts_with("// Copyright Joyent, Inc.\n// Permission is granted.\n"));
        assert!(!output.contains("note"));
        assert!(output.contains("let a=1"));
    }

    const SPLIT_NOTICE: &str = "// Copyright Mathias Bynens\n\n// Permission is hereby granted.\n\n/* THE SOFTWARE IS PROVIDED \"AS IS\". */\n\nlet a = 1;\n// note\nlet b = 2;\n";

    fn assert_keeps_split_notice(output: &str) {
        assert!(output.contains("Copyright Mathias Bynens"), "{output}");
        assert!(output.contains("Permission is hereby granted."), "{output}");
        assert!(output.contains("THE SOFTWARE IS PROVIDED"), "{output}");
        assert!(!output.contains("note"), "{output}");
    }

    #[test]
    fn keeps_notices_split_by_blank_lines() {
        assert_keeps_split_notice(&minify(SPLIT_NOTICE));
    }

    #[test]
    fn keeps_split_notices_through_transpiling() {
        for specifier in ["ext:test/module.ts", "ext:test/module.js"] {
            let transpiled = crate::maybe_transpile(specifier, SPLIT_NOTICE);

            assert_keeps_split_notice(&minify(&transpiled));
        }
    }

    #[test]
    fn keeps_license_blocks() {
        let output = minify("/**\n * @license React\n */\nlet a = 1;\n");

        assert!(output.starts_with("/**\n * @license React\n */\n"));
    }

    #[test]
    fn keeps_comment_markers_inside_strings_and_templates() {
        let output = minify("const a = 'http://x'; const b = `/* kept */\n  // kept`;\n");

        assert!(output.contains("http://x"));
        assert!(output.contains("`/* kept */\n  // kept`"));
    }

    #[test]
    fn keeps_ascii_sources_ascii() {
        let output = minify("const a = '\\u00e9';\n");

        assert!(output.is_ascii(), "{output}");
    }

    #[test]
    fn keeps_script_directives_and_sloppy_syntax() {
        let strict =
            minify_whitespace("ext:a.js", "'use strict';\nvar a = 1;\n", SourceType::script());
        let sloppy = minify_whitespace("ext:b.js", "with (a) {\n  b;\n}\n", SourceType::script());

        assert!(strict.contains("use strict"));
        assert!(sloppy.starts_with("with"));
    }

    #[test]
    #[should_panic(expected = "Failed to parse 'ext:test/module.js'")]
    fn rejects_sources_that_do_not_parse() {
        minify("const = ;");
    }
}
