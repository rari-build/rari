// Copyright 2018-2026 the Deno authors. MIT license.

//! Rust FFI bindings for llhttp — the HTTP/1.1 parser used by Node.js.
//!
//! llhttp is a push-based, callback-driven parser. Data is fed via
//! `llhttp_execute()` and the parser invokes callbacks synchronously
//! during parsing for headers, body chunks, and message boundaries.

#[expect(non_camel_case_types, reason = "FFI bindings match C naming conventions")]
pub mod sys;

pub use sys::*;

pub mod binding;

#[cfg(test)]
mod tests;
