use std::{
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};
use cow_utils::CowUtils;
use tokio::process::Command;

use crate::common::{Target, get_current_platform_target, log, log_error, log_success};

const ADDON_CRATE: &str = "rari_use_cache";
const ADDON_OUTPUT_FILE: &str = "rari_use_cache.node";
const USE_CACHE_INDEX_JS: &str = r"import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const __dirname = dirname(fileURLToPath(import.meta.url))

const addon = require(join(__dirname, 'rari_use_cache.node'))

export default addon
";

fn library_file_name(platform: &str) -> String {
    if platform.starts_with("win32") {
        format!("{ADDON_CRATE}.dll")
    } else if platform.starts_with("darwin") {
        format!("lib{ADDON_CRATE}.dylib")
    } else {
        format!("lib{ADDON_CRATE}.so")
    }
}

fn profile_dir(dev_mode: bool) -> &'static str {
    if dev_mode { "debug" } else { "release" }
}

fn built_library_path(target_info: &Target, project_root: &Path, dev_mode: bool) -> PathBuf {
    project_root
        .join("target")
        .join(target_info.target)
        .join(profile_dir(dev_mode))
        .join(library_file_name(target_info.platform))
}

fn addon_platform_package_path(target_info: &Target, project_root: &Path) -> PathBuf {
    project_root.join(target_info.addon_package_dir).join(ADDON_OUTPUT_FILE)
}

pub async fn build_addon(
    target_info: &Target,
    project_root: &Path,
    dev_mode: bool,
) -> Result<bool> {
    log(&format!(
        "Building {ADDON_CRATE} addon for {} ({})",
        target_info.platform,
        profile_dir(dev_mode)
    ));

    let mut cmd = Command::new("cargo");
    cmd.args(["build", "--package", ADDON_CRATE, "--lib", "--target", target_info.target])
        .current_dir(project_root);
    if !dev_mode {
        cmd.arg("--release");
    }

    let status = cmd.status().await.context("Failed to execute cargo build")?;
    if !status.success() {
        log_error(&format!("Failed to build addon for {}", target_info.platform));
        return Ok(false);
    }

    log_success(&format!("Built addon for {}", target_info.platform));
    Ok(true)
}

fn copy_addon_for_local_tests(
    library: &Path,
    target_info: &Target,
    project_root: &Path,
    dev_mode: bool,
) -> Result<()> {
    let is_current_platform =
        get_current_platform_target().is_some_and(|t| t.platform == target_info.platform);
    if !is_current_platform {
        return Ok(());
    }

    let target_dir = project_root.join("target").join(profile_dir(dev_mode));
    fs::create_dir_all(&target_dir).context("Failed to create target directory")?;

    let test_dest = target_dir.join(ADDON_OUTPUT_FILE);
    fs::copy(library, &test_dest).context("Failed to copy addon to target dir for tests")?;
    log_success(&format!("Copied addon to {} for local testing", test_dest.display()));
    Ok(())
}

pub fn copy_addon_to_platform_package(
    target_info: &Target,
    project_root: &Path,
    dev_mode: bool,
) -> Result<bool> {
    let src = built_library_path(target_info, project_root, dev_mode);
    if !src.exists() {
        log_error(&format!("Addon artifact not found: {}", src.display()));
        return Ok(false);
    }

    let dest = addon_platform_package_path(target_info, project_root);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).context("Failed to create addon package dir")?;
    }
    fs::copy(&src, &dest).context("Failed to copy addon artifact")?;
    log_success(&format!("Copied addon to: {}", dest.display()));
    copy_addon_for_local_tests(&src, target_info, project_root, dev_mode)?;

    let package_dir = project_root.join(target_info.addon_package_dir);
    generate_platform_package_files(target_info, &package_dir, project_root)?;

    Ok(true)
}

#[expect(
    clippy::cast_precision_loss,
    reason = "File size in bytes to KB conversion, precision loss acceptable for display"
)]
pub fn validate_addon(target_info: &Target, project_root: &Path) -> Result<bool> {
    let dest = addon_platform_package_path(target_info, project_root);
    if !dest.exists() {
        log_error(&format!("Addon not found: {}", dest.display()));
        return Ok(false);
    }
    let metadata = fs::metadata(&dest)?;
    let size_kb = metadata.len() as f64 / 1024.0;
    log_success(&format!("Addon validated: {} ({:.2} KB)", dest.display(), size_kb));
    Ok(true)
}

fn render_use_cache_platform_package_json(
    template: &str,
    platform: &str,
    version: &str,
    os: &str,
    cpu: &str,
) -> String {
    template
        .cow_replace("{PLATFORM}", platform)
        .cow_replace("{VERSION}", version)
        .cow_replace("{OS}", os)
        .cow_replace("{CPU}", cpu)
        .into_owned()
}

fn generate_platform_package_files(
    target_info: &Target,
    package_dir: &Path,
    project_root: &Path,
) -> Result<()> {
    let package_name = package_dir.file_name().unwrap_or_default().to_string_lossy();

    let (os, cpu) = match target_info.platform {
        "darwin-arm64" => ("darwin", "arm64"),
        "darwin-x64" => ("darwin", "x64"),
        "linux-arm64" => ("linux", "arm64"),
        "linux-x64" => ("linux", "x64"),
        "win32-arm64" => ("win32", "arm64"),
        "win32-x64" => ("win32", "x64"),
        _ => {
            return Err(anyhow::anyhow!(
                "Unrecognized platform '{}'. Expected one of: darwin-arm64, darwin-x64, linux-arm64, linux-x64, win32-arm64, win32-x64",
                target_info.platform
            ));
        }
    };

    let template_package_json_path =
        project_root.join(".github/templates/package-json/use-cache-platform.json");

    let package_json_template = fs::read_to_string(&template_package_json_path)
        .context("Failed to read package.json template")?;

    let package_json = render_use_cache_platform_package_json(
        &package_json_template,
        target_info.platform,
        "0.0.0-dev",
        os,
        cpu,
    );

    fs::write(package_dir.join("package.json"), package_json)
        .context("Failed to write platform package.json")?;
    fs::write(package_dir.join("index.js"), USE_CACHE_INDEX_JS)
        .context("Failed to write platform index.js")?;

    log_success(&format!("Generated package files for {package_name}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::common::TARGETS;

    #[test]
    fn library_names_match_what_cargo_writes() {
        let names: Vec<String> = TARGETS.iter().map(|t| library_file_name(t.platform)).collect();
        assert_eq!(
            names,
            [
                "librari_use_cache.so",
                "librari_use_cache.so",
                "librari_use_cache.dylib",
                "librari_use_cache.dylib",
                "rari_use_cache.dll",
                "rari_use_cache.dll",
            ]
        );
    }
}
