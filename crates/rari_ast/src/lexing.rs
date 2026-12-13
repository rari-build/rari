use std::ops::Range;

use oxc::{allocator::Allocator, parser::Kind, span::SourceType};
use oxc_parser::{Source, config::NoTokensLexerConfig, lexer::Lexer};

use crate::{MediaType, get_source_type};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LexedToken {
    pub kind: Kind,
    pub range: Range<usize>,
}

pub fn lex(source: &str, media_type: MediaType) -> Vec<LexedToken> {
    let allocator = Allocator::default();
    let source_type: SourceType = get_source_type(media_type);
    let source = Source::from_str(source, source_type, &allocator);
    Lexer::scope(source, NoTokensLexerConfig, |mut lexer| {
        let mut tokens = Vec::new();
        let mut token = lexer.first_token_without_hashbang();
        while !token.kind().is_eof() {
            tokens.push(LexedToken {
                kind: token.kind(),
                range: token.start() as usize..token.end() as usize,
            });
            token = lexer.next_token();
        }
        tokens
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(source: &str) -> Vec<Kind> {
        lex(source, MediaType::JavaScript).into_iter().map(|token| token.kind).collect()
    }

    #[test]
    fn lexes_member_call() {
        assert_eq!(
            kinds("assert.ok(value); // done"),
            [
                Kind::Assert,
                Kind::Dot,
                Kind::Ident,
                Kind::LParen,
                Kind::Ident,
                Kind::RParen,
                Kind::Semicolon
            ]
        );
    }

    #[test]
    fn lexes_optional_chain_and_strings() {
        assert_eq!(
            kinds("a?.['b'](1)"),
            [
                Kind::Ident,
                Kind::QuestionDot,
                Kind::LBrack,
                Kind::Str,
                Kind::RBrack,
                Kind::LParen,
                Kind::Decimal,
                Kind::RParen
            ]
        );
    }

    #[test]
    fn keeps_going_after_errors() {
        let tokens = lex("}, foo('unterminated", MediaType::JavaScript);
        assert_eq!(tokens.first().map(|token| token.kind), Some(Kind::RCurly));
        assert!(tokens.iter().any(|token| token.kind == Kind::Ident));
    }

    #[test]
    fn ranges_are_byte_offsets() {
        let tokens = lex("汉.ok", MediaType::JavaScript);
        assert_eq!(tokens.first().map(|token| token.range.clone()), Some(0..3));
    }
}
