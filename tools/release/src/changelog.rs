use std::{
    env,
    path::{Path, PathBuf},
};

use anyhow::Result;
use tokio::{fs, process::Command};

const NOTES_DIR: &str = ".github/release-notes";

pub const CHANGELOG_FALLBACK_NOTES: &str = "See CHANGELOG.md for details.";

const RARI_CRATE_PATHS: &[&str] = &[
    "crates/rari/**",
    "crates/rari_ast/**",
    "crates/rari_napi/**",
    "crates/rari_node/**",
    "crates/rari_runtime/**",
];

const PACKAGE_OWN_SCOPES: &[(&str, &[&str])] =
    &[("@rari/lint", &["lint", "linting", "eslint", "oxlint"])];

pub async fn generate(
    tag: &str,
    version: &str,
    package_name: &str,
    package_path: &Path,
) -> Result<()> {
    let changelog_path = package_path.join("CHANGELOG.md");

    if changelog_path.exists() {
        let content = fs::read_to_string(&changelog_path).await?;
        if find_changelog_heading(&content, tag, version).is_some() {
            return Ok(());
        }
    }

    let mut args = vec!["--tag".to_string(), tag.to_string()];
    push_config_args(&mut args, package_name).await?;
    push_package_cliff_args(&mut args, package_name, package_path);

    if changelog_path.exists() {
        args.push("--unreleased".to_string());
        args.push("--prepend".to_string());
        args.push(changelog_path.display().to_string());
    } else {
        args.push("--output".to_string());
        args.push(changelog_path.display().to_string());
    }

    let output = Command::new("git-cliff").args(&args).output().await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        anyhow::bail!(
            "Failed to generate changelog for {package_name}:\nstdout: {stdout}\nstderr: {stderr}"
        );
    }

    Ok(())
}

async fn push_config_args(args: &mut Vec<String>, package_name: &str) -> Result<()> {
    let Some((_, scopes)) = PACKAGE_OWN_SCOPES.iter().find(|(name, _)| *name == package_name)
    else {
        return Ok(());
    };

    let config = fs::read_to_string("cliff.toml").await?;
    let skip_rules: Vec<String> =
        scopes.iter().map(|scope| format!(r#"message = "\\({scope}\\)", skip = true"#)).collect();
    let (removed, kept): (Vec<&str>, Vec<&str>) =
        config.lines().partition(|line| skip_rules.iter().any(|rule| line.contains(rule.as_str())));
    if removed.len() != scopes.len() {
        anyhow::bail!(
            "cliff.toml no longer skips exactly the {package_name} scopes {scopes:?}; update PACKAGE_OWN_SCOPES"
        );
    }

    let file_name =
        format!("rari-cliff-{}.toml", package_name.trim_start_matches('@').replace('/', "-"));
    let path = env::temp_dir().join(file_name);
    fs::write(&path, kept.join("\n")).await?;
    args.push("--config".to_string());
    args.push(path.display().to_string());
    Ok(())
}

fn push_package_cliff_args(args: &mut Vec<String>, package_name: &str, package_path: &Path) {
    args.push("--include-path".to_string());
    args.push(format!("{}/**", package_path.display()));

    match package_name {
        "rari" => {
            for path in RARI_CRATE_PATHS {
                args.push("--include-path".to_string());
                args.push((*path).to_string());
            }
            args.push("--tag-pattern".to_string());
            args.push("^rari@".to_string());
        }
        "create-rari-app" => {
            args.push("--tag-pattern".to_string());
            args.push("^create-rari-app@".to_string());
        }
        "@rari/use-cache" => {
            args.push("--include-path".to_string());
            args.push("crates/rari_use_cache/**".to_string());
            args.push("--tag-pattern".to_string());
            args.push("^@rari/use-cache@".to_string());
        }
        "@rari/lint" => {
            args.push("--tag-pattern".to_string());
            args.push("^@rari/lint@".to_string());
        }
        "@rari/font" => {
            args.push("--tag-pattern".to_string());
            args.push("^@rari/font@".to_string());
        }
        _ => {}
    }
}

/// Resolve manual release notes path.
///
/// Lookup order:
/// 1. Explicit `--notes-file` / override (if the path exists)
/// 2. `.github/release-notes/<tag>.md` with `/` in the tag replaced by `-`
///    (e.g. `rari@0.15.0.md`, `v0.15.0.md`, `@rari-use-cache@0.15.0.md`)
/// 3. `.github/release-notes/<version>.md` (e.g. `0.15.0.md`), only for rari's
///    own tags (`rari@*`, `v*`). Other packages can share a version number with
///    rari without sharing its notes, so they need a `<tag>.md` of their own.
pub fn resolve_notes_path(
    tag: &str,
    version: &str,
    override_path: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(path) = override_path
        && path.exists()
    {
        return Some(path.to_path_buf());
    }

    let dir = Path::new(NOTES_DIR);
    let tag_path = dir.join(tag_notes_filename(tag));
    if tag_path.exists() {
        return Some(tag_path);
    }

    if uses_shared_version_notes(tag) {
        let version_path = dir.join(format!("{version}.md"));
        if version_path.exists() {
            return Some(version_path);
        }
    }

    None
}

/// Whether a tag may fall back to the version-only notes file. Only rari's own
/// tags may: `rari@<version>` and the binaries tag `v<version>`.
fn uses_shared_version_notes(tag: &str) -> bool {
    tag.starts_with("rari@")
        || tag.strip_prefix('v').is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
}

/// Flat filename for a release tag. Scoped tags contain `/`, which must not be
/// passed to `Path::join` or it becomes a subdirectory on Unix.
fn tag_notes_filename(tag: &str) -> String {
    format!("{}.md", tag.replace('/', "-"))
}

pub async fn load_manual_notes(
    tag: &str,
    version: &str,
    override_path: Option<&Path>,
) -> Result<Option<(PathBuf, String)>> {
    let Some(path) = resolve_notes_path(tag, version, override_path) else {
        return Ok(None);
    };

    let content = fs::read_to_string(&path).await?;
    let content = strip_html_comments(&content).trim().to_string();
    if content.is_empty() {
        return Ok(None);
    }

    Ok(Some((path, content)))
}

/// Remove `<!-- ... -->` blocks (including the template footer in release-notes files).
fn strip_html_comments(content: &str) -> String {
    let mut out = String::with_capacity(content.len());
    let mut rest = content;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        match rest[start..].find("-->") {
            Some(end) => rest = &rest[start + end + 3..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

pub fn compose_release_notes(manual: Option<&str>, auto: &str) -> String {
    let manual = manual.map(str::trim).filter(|s| !s.is_empty());
    let auto = auto.trim();

    match manual {
        Some(manual) if auto.is_empty() || auto == CHANGELOG_FALLBACK_NOTES => manual.to_string(),
        Some(manual) => format!("{manual}\n\n---\n\n{auto}"),
        None => auto.to_string(),
    }
}

/// Insert manual notes under the newly generated version heading in CHANGELOG.md.
///
/// Returns `Ok(true)` when notes were injected (or already present), or `Ok(false)`
/// when no matching heading was found (caller should warn; not a hard error).
pub async fn inject_manual_notes(
    package_path: &Path,
    tag: &str,
    version: &str,
    manual: &str,
) -> Result<bool> {
    let manual = manual.trim();
    if manual.is_empty() {
        return Ok(true);
    }

    let path = package_path.join("CHANGELOG.md");
    let content = fs::read_to_string(&path).await?;

    let Some(idx) = find_changelog_heading(&content, tag, version) else {
        return Ok(false);
    };

    if section_contains_notes(&content, idx, manual) {
        return Ok(true);
    }

    let line_end = content[idx..].find('\n').map_or(content.len(), |i| idx + i + 1);
    let mut insert_at = line_end;
    if content[insert_at..].starts_with('\n') {
        insert_at += 1;
    }

    let mut new_content = String::with_capacity(content.len() + manual.len() + 2);
    new_content.push_str(&content[..insert_at]);
    new_content.push_str(manual);
    new_content.push_str("\n\n");
    new_content.push_str(&content[insert_at..]);
    fs::write(&path, new_content).await?;

    Ok(true)
}

/// Headings `inject_manual_notes` looks for, for warning messages.
pub fn expected_changelog_headings(tag: &str, version: &str) -> Vec<String> {
    let cliff_heading = format!("## [{}]", tag.trim_start_matches('v'));
    let version_heading = format!("## [{version}]");
    if cliff_heading == version_heading {
        vec![cliff_heading]
    } else {
        vec![cliff_heading, version_heading]
    }
}

fn find_changelog_heading(content: &str, tag: &str, version: &str) -> Option<usize> {
    let cliff_heading = format!("## [{}]", tag.trim_start_matches('v'));
    let version_heading = format!("## [{version}]");

    content.find(&cliff_heading).or_else(|| {
        if cliff_heading == version_heading { None } else { content.find(&version_heading) }
    })
}

fn section_contains_notes(content: &str, heading_idx: usize, manual: &str) -> bool {
    let Some(fingerprint) = manual.lines().map(str::trim).find(|line| !line.is_empty()) else {
        return false;
    };

    let after = &content[heading_idx..];
    let section_end = after[1..].find("\n## [").map_or(after.len(), |i| i + 1);
    after[..section_end].contains(fingerprint)
}

pub async fn generate_release_notes(
    tag: &str,
    package_name: &str,
    previous_tag: Option<&str>,
    version: &str,
    notes_file: Option<&Path>,
) -> Result<String> {
    let manual = load_manual_notes(tag, version, notes_file).await?;
    let auto = generate_auto_release_notes(tag, package_name, previous_tag).await?;
    Ok(compose_release_notes(manual.as_ref().map(|(_, body)| body.as_str()), &auto))
}

async fn generate_auto_release_notes(
    tag: &str,
    package_name: &str,
    previous_tag: Option<&str>,
) -> Result<String> {
    let range = previous_tag.map(|prev| format!("{prev}..{tag}"));

    let flags: Vec<&str> = if range.is_some() { vec![""] } else { vec!["--current", "--latest"] };

    for flag in flags {
        let mut args = Vec::new();

        if !flag.is_empty() {
            args.push(flag.to_string());
        }
        push_config_args(&mut args, package_name).await?;

        if package_name == "rari-binaries" {
            args.push("--include-path".to_string());
            args.push("crates/**".to_string());
            args.push("--include-path".to_string());
            args.push("Cargo.toml".to_string());
            args.push("--include-path".to_string());
            args.push("Cargo.lock".to_string());
            args.push("--tag-pattern".to_string());
            args.push("^v".to_string());
        } else if package_name == "rari" {
            args.push("--include-path".to_string());
            args.push("packages/rari/**".to_string());
            for path in RARI_CRATE_PATHS {
                args.push("--include-path".to_string());
                args.push((*path).to_string());
            }
            args.push("--tag-pattern".to_string());
            args.push("^rari@".to_string());
        } else if package_name == "create-rari-app" {
            args.push("--include-path".to_string());
            args.push("packages/create-rari-app/**".to_string());
            args.push("--tag-pattern".to_string());
            args.push("^create-rari-app@".to_string());
        } else if package_name == "@rari/use-cache" {
            args.push("--include-path".to_string());
            args.push("packages/use-cache/**".to_string());
            args.push("--include-path".to_string());
            args.push("crates/rari_use_cache/**".to_string());
            args.push("--tag-pattern".to_string());
            args.push("^@rari/use-cache@".to_string());
        } else if package_name == "@rari/lint" {
            args.push("--include-path".to_string());
            args.push("packages/lint/**".to_string());
            args.push("--tag-pattern".to_string());
            args.push("^@rari/lint@".to_string());
        } else if package_name == "@rari/font" {
            args.push("--include-path".to_string());
            args.push("packages/font/**".to_string());
            args.push("--tag-pattern".to_string());
            args.push("^@rari/font@".to_string());
        } else if package_name == "@rari/use-cache-binaries" {
            args.push("--include-path".to_string());
            args.push("crates/rari_use_cache/**".to_string());
            args.push("--include-path".to_string());
            args.push("packages/use-cache-*/**".to_string());
            args.push("--tag-pattern".to_string());
            args.push("^use-cache-binaries@".to_string());
        }

        if let Some(ref r) = range {
            args.push(r.clone());
        }

        let output = Command::new("git-cliff").args(&args).output().await?;

        if output.status.success() {
            let notes = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !notes.is_empty() {
                let notes = notes
                    .lines()
                    .skip_while(|line| line.starts_with("## "))
                    .collect::<Vec<_>>()
                    .join("\n")
                    .trim()
                    .to_string();
                if !notes.is_empty() {
                    return Ok(notes);
                }
            }
        }
    }

    let _ = tag;
    Ok(CHANGELOG_FALLBACK_NOTES.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_version_notes_only_for_rari_tags() {
        assert!(uses_shared_version_notes("rari@0.18.0"));
        assert!(uses_shared_version_notes("v0.18.0"));
        assert!(!uses_shared_version_notes("@rari/font@0.18.0"));
        assert!(!uses_shared_version_notes("@rari/use-cache@0.18.0"));
        assert!(!uses_shared_version_notes("@rari/lint@0.18.0"));
        assert!(!uses_shared_version_notes("create-rari-app@0.18.0"));
        assert!(!uses_shared_version_notes("use-cache-binaries@0.18.0"));
    }
}
