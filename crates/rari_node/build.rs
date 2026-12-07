// Copyright 2018-2026 the Deno authors. MIT license.

use std::{env, path::PathBuf};

fn main() {
    if let Ok(target) = env::var("TARGET") {
        println!("cargo:rustc-env=TARGET={target}");
    }

    let llhttp_dir = PathBuf::from("src/ops/llhttp/c");
    cc::Build::new()
        .files([llhttp_dir.join("llhttp.c"), llhttp_dir.join("http.c"), llhttp_dir.join("api.c")])
        .include(&llhttp_dir)
        .std("c99")
        .warnings(false)
        .compile("llhttp");
}
