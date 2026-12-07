// Copyright 2018-2026 the Deno authors. MIT license.

use std::{
    env,
    fs::{self, DirEntry},
    path::{Path, PathBuf},
};

const EXPORT_ATTRIBUTES: &[&str] =
    &["#[napi_sym]", "#[unsafe(no_mangle)]", "#[no_mangle]", "#[unsafe(export_name = \""];

fn main() {
    println!("cargo::rerun-if-changed=src");

    let Some(out_dir) = env::var_os("OUT_DIR").map(PathBuf::from) else {
        println!("cargo::error=OUT_DIR is not set");
        return;
    };

    let mut symbols = Vec::new();
    for file in source_files(Path::new("src")) {
        match fs::read_to_string(&file) {
            Ok(source) => collect_symbols(&source, &mut symbols),
            Err(error) => {
                println!("cargo::error=Failed to read {}: {error}", file.display());
                return;
            }
        }
    }
    if symbols.is_empty() {
        println!("cargo::error=No Node-API symbols found in rari_napi sources");
        return;
    }

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let contents = match target_os.as_str() {
        "macos" | "ios" => {
            symbols.iter().map(|symbol| format!("_{symbol}")).collect::<Vec<_>>().join("\n")
        }
        "windows" => {
            let exports = symbols.iter().map(|symbol| format!("  {symbol}")).collect::<Vec<_>>();
            format!("LIBRARY\nEXPORTS\n{}", exports.join("\n"))
        }
        _ => {
            let exports = symbols.iter().map(|symbol| format!("\"{symbol}\";")).collect::<Vec<_>>();
            format!("{{ {} }};", exports.join(" "))
        }
    };

    let symbols_path = out_dir.join("napi_symbol_exports.def");
    if let Err(error) = fs::write(&symbols_path, contents) {
        println!("cargo::error=Failed to write {}: {error}", symbols_path.display());
        return;
    }
    println!("cargo::metadata=symbols_path={}", symbols_path.display());
}

fn source_files(dir: &Path) -> Vec<PathBuf> {
    let mut entries: Vec<DirEntry> =
        fs::read_dir(dir).into_iter().flatten().filter_map(Result::ok).collect();
    entries.sort_by_key(DirEntry::path);
    entries
        .into_iter()
        .flat_map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                source_files(&path)
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                vec![path]
            } else {
                Vec::new()
            }
        })
        .collect()
}

fn collect_symbols(source: &str, symbols: &mut Vec<String>) {
    let mut pending: Option<Option<String>> = None;
    for line in source.lines().map(str::trim) {
        if let Some(attribute) = EXPORT_ATTRIBUTES.iter().find(|attr| line.starts_with(**attr)) {
            let export_name = attribute
                .ends_with('"')
                .then(|| line.get(attribute.len()..).and_then(|rest| rest.split('"').next()))
                .flatten()
                .map(str::to_string);
            pending = Some(export_name);
            continue;
        }
        let Some(export_name) = &pending else {
            continue;
        };
        if line.starts_with("#[") || line.starts_with("//") {
            continue;
        }
        let name = export_name.clone().or_else(|| function_name(line));
        if let Some(name) = name
            && !symbols.contains(&name)
        {
            symbols.push(name);
        }
        pending = None;
    }
}

fn function_name(line: &str) -> Option<String> {
    let (_, rest) = line.split_once("fn ")?;
    let name: String =
        rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    (!name.is_empty()).then_some(name)
}
