use std::{
    env,
    path::PathBuf,
    sync::{LazyLock, OnceLock},
};

use dashmap::{DashMap, DashSet};
use serde_json::Value;
use tokio::fs;

use super::utils::component_dist_path;
use crate::server::config::Config;

static DIST_SERVER: OnceLock<PathBuf> = OnceLock::new();
static BUILT_MODULES: LazyLock<DashMap<String, Option<PathBuf>>> = LazyLock::new(DashMap::new);
static STATIC_METADATA: LazyLock<DashMap<String, Value>> = LazyLock::new(DashMap::new);
static PAGES_WITHOUT_GET_DATA: LazyLock<DashSet<String>> = LazyLock::new(DashSet::new);

pub fn dist_server_path() -> Option<PathBuf> {
    if let Some(path) = DIST_SERVER.get() {
        return Some(path.clone());
    }
    let path = env::current_dir().ok()?.join("dist/server").canonicalize().ok()?;
    Some(DIST_SERVER.get_or_init(|| path).clone())
}

pub async fn built_module_path(source_path: &str) -> Option<PathBuf> {
    let production = Config::get().is_some_and(Config::is_production);
    if production && let Some(entry) = BUILT_MODULES.get(source_path) {
        return entry.value().clone();
    }

    let path = component_dist_path(&dist_server_path()?, source_path);
    let found = match fs::try_exists(&path).await {
        Ok(exists) => exists.then_some(path),
        Err(error) => {
            tracing::debug!(path = %path.display(), %error, "could not check built module");
            return None;
        }
    };
    if production {
        BUILT_MODULES.insert(source_path.to_string(), found.clone());
    }
    found
}

pub fn metadata_key<'a>(
    layout_paths: impl IntoIterator<Item = &'a str>,
    page_path: &str,
) -> String {
    let mut key = String::new();
    for path in layout_paths {
        key.push_str(path);
        key.push('\n');
    }
    key.push_str(page_path);
    key
}

pub fn cached_metadata(key: &str) -> Option<Value> {
    STATIC_METADATA.get(key).map(|entry| entry.value().clone())
}

pub fn remember_metadata(key: String, metadata: Value) {
    STATIC_METADATA.insert(key, metadata);
}

pub fn page_has_no_get_data(page_path: &str) -> bool {
    PAGES_WITHOUT_GET_DATA.contains(page_path)
}

pub fn remember_page_without_get_data(page_path: &str) {
    PAGES_WITHOUT_GET_DATA.insert(page_path.to_string());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_key_distinguishes_layout_chains() {
        let with_layout = metadata_key(["app/layout.tsx"], "app/page.tsx");
        let without_layout = metadata_key([], "app/page.tsx");

        assert_ne!(with_layout, without_layout);
        assert_eq!(with_layout, metadata_key(["app/layout.tsx"], "app/page.tsx"));
    }

    #[test]
    fn remembers_metadata_and_pages_without_get_data() {
        let key = metadata_key(["app/route-exports-test/layout.tsx"], "app/route-exports-test.tsx");
        assert!(cached_metadata(&key).is_none());
        remember_metadata(key.clone(), serde_json::json!({ "title": "T" }));
        assert_eq!(cached_metadata(&key), Some(serde_json::json!({ "title": "T" })));

        let page = "app/route-exports-test/[id]/page.tsx";
        assert!(!page_has_no_get_data(page));
        remember_page_without_get_data(page);
        assert!(page_has_no_get_data(page));
    }
}
