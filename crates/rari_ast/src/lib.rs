// Copyright 2018-2024 the Deno authors. All rights reserved. MIT license.

#![deny(clippy::disallowed_methods)]
#![deny(clippy::disallowed_types)]
#![deny(clippy::unnecessary_wraps)]
#![deny(clippy::print_stderr)]
#![deny(clippy::print_stdout)]
#![expect(
    clippy::absolute_paths,
    clippy::cast_possible_truncation,
    clippy::exhaustive_enums,
    clippy::exhaustive_structs,
    clippy::redundant_pub_crate
)]
#![cfg_attr(not(test), expect(clippy::wildcard_imports,))]

#[cfg(feature = "cjs")]
mod cjs_parse;
#[cfg(feature = "emit")]
mod emit;
mod exports;
#[cfg(feature = "lex")]
mod lexing;
mod parsed_source;
mod parsing;
mod source_range;
mod str_ext;
#[cfg(feature = "transpiling")]
mod transpiling;
#[cfg(feature = "type_strip")]
mod type_strip;
mod types;

#[cfg(feature = "cjs")]
pub use cjs_parse::*;
pub use deno_media_type::*;
#[cfg(feature = "emit")]
pub use emit::*;
pub use exports::*;
#[cfg(feature = "lex")]
pub use lexing::*;
pub use parsed_source::*;
pub use parsing::*;
pub use source_range::*;
pub use str_ext::*;
#[cfg(feature = "transpiling")]
pub use transpiling::*;
#[cfg(feature = "type_strip")]
pub use type_strip::*;
pub use types::*;

pub type ModuleSpecifier = url::Url;

pub mod oxc {
    #[cfg(feature = "visit")]
    pub use oxc::ast_visit;
    #[cfg(feature = "codegen")]
    pub use oxc::codegen;
    #[cfg(feature = "semantic")]
    pub use oxc::semantic;
    pub use oxc::{allocator, ast, diagnostics, parser};
    pub mod span {
        pub use oxc::{
            span::*,
            str::{CompactStr, Ident, Str},
        };
    }
    #[cfg(feature = "transpiling")]
    pub use oxc::transformer;
    pub use oxc::{str, syntax};
}
