use std::env;

fn main() {
    let Ok(symbols_path) = env::var("DEP_RARI_NAPI_SYMBOLS_PATH") else {
        println!("cargo::error=rari_napi did not report its symbols list");
        return;
    };
    println!("cargo::rerun-if-env-changed=DEP_RARI_NAPI_SYMBOLS_PATH");

    match env::var("CARGO_CFG_TARGET_OS").unwrap_or_default().as_str() {
        "windows" => println!("cargo::rustc-link-arg=/DEF:{symbols_path}"),
        "macos" => {
            println!("cargo::rustc-link-arg=-Wl,-exported_symbols_list,{symbols_path}");
        }
        "linux" | "android" | "freebsd" | "openbsd" => {
            println!("cargo::rustc-link-arg=-Wl,--export-dynamic-symbol-list={symbols_path}");
        }
        _ => {}
    }
}
