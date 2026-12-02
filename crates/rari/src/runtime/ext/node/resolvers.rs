use std::{
    borrow::Cow,
    env,
    io::{self},
    path::{Path, PathBuf},
    rc::Rc,
    sync::{Arc, RwLock},
};

use deno_core::FastString;
use deno_error::JsErrorBox;
use deno_fs::{FileSystem, RealFs};
use deno_node::{NodeExtInitServices, NodeRequireLoader, NodeResolver};
use deno_package_json::{PackageJsonCache, PackageJsonCacheResult, PackageJsonRc};
use deno_permissions::{CheckedPath, PermissionsContainer};
use deno_process::NpmProcessStateProvider;
use deno_resolver::npm::{
    ByonmInNpmPackageChecker, ByonmNpmResolver, ByonmNpmResolverCreateOptions,
    DenoInNpmPackageChecker,
};
use deno_semver::Version;
use node_resolver::{
    DenoIsBuiltInNodeModuleChecker, InNpmPackageChecker, NodeConditionOptions, NodeResolutionCache,
    NodeResolverOptions, NpmPackageFolderResolver, PackageJsonResolver, UrlOrPathRef,
    analyze::{CjsModuleExportAnalyzer, NodeCodeTranslatorMode::ModuleLoader},
    cache::NodeResolutionSys,
    errors::{PackageFolderResolveError, PackageJsonLoadError},
};
use rari_ast::{MediaType, ModuleSpecifier};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use sys_traits::{FileType, FsCanonicalize, impls::RealSys};

use crate::runtime::ext::node::cjs_translator::CjsCodeAnalyzer;

const NODE_MODULES_DIR: &str = "node_modules";
const TYPESCRIPT_VERSION: &str = "5.8.3";
const NODE_IMPORT_CONDITIONS: &[&str] = &["node", "import", "module-sync"];

#[derive(Debug)]
pub struct Resolver {
    in_pkg_checker: DenoInNpmPackageChecker,
    #[expect(clippy::struct_field_names, reason = "Field name is intentionally descriptive")]
    folder_resolver: NpmPackageFolderResolverImpl,
    fs: Arc<dyn FileSystem + Send + Sync>,

    require_loader: RequireLoader,
    known: RwLock<FxHashMap<ModuleSpecifier, bool>>,
}
impl Default for Resolver {
    fn default() -> Self {
        Self::new(None, Arc::new(RealFs))
    }
}
impl Resolver {
    pub fn new(base_dir: Option<PathBuf>, fs: Arc<dyn FileSystem + Send + Sync>) -> Self {
        let folder_resolver = NpmPackageFolderResolverImpl::new(base_dir);
        let in_pkg_checker = DenoInNpmPackageChecker::Byonm(ByonmInNpmPackageChecker);
        let require_loader = RequireLoader(Arc::clone(&fs));

        Self {
            in_pkg_checker,
            folder_resolver,
            fs,

            require_loader,
            known: RwLock::new(FxHashMap::default()),
        }
    }

    pub fn node_resolver(
        self: &Arc<Self>,
    ) -> Arc<NodeResolver<DenoInNpmPackageChecker, NpmPackageFolderResolverImpl, RealSys>> {
        NodeResolver::new(
            self.in_pkg_checker.clone(),
            DenoIsBuiltInNodeModuleChecker,
            self.folder_resolver.clone(),
            self.folder_resolver.pjson_resolver(),
            NodeResolutionSys::new(RealSys, Some(self.folder_resolver.resolution_cache())),
            NodeResolverOptions {
                conditions: NodeConditionOptions {
                    import_conditions_override: Some(
                        NODE_IMPORT_CONDITIONS.iter().copied().map(Cow::Borrowed).collect(),
                    ),
                    ..NodeConditionOptions::default()
                },
                is_browser_platform: false,
                bundle_mode: false,
                typescript_version: Some(
                    #[expect(
                        clippy::expect_used,
                        reason = "Infallible operation with valid inputs"
                    )]
                    Version::parse_standard(TYPESCRIPT_VERSION)
                        .expect("failed to parse typescript version"),
                ),
            },
        )
        .into()
    }

    pub fn code_translator(
        self: &Arc<Self>,
        node_resolver: Arc<
            NodeResolver<DenoInNpmPackageChecker, NpmPackageFolderResolverImpl, RealSys>,
        >,
    ) -> super::cjs_translator::NodeCodeTranslator {
        let cjs = CjsCodeAnalyzer::new(self.filesystem(), Arc::clone(self));

        let module_export_analyzer = CjsModuleExportAnalyzer::new(
            cjs,
            self.in_pkg_checker.clone(),
            node_resolver,
            self.folder_resolver.clone(),
            self.package_json_resolver(),
            RealSys,
        );

        super::cjs_translator::NodeCodeTranslator::new(module_export_analyzer.into(), ModuleLoader)
    }

    pub fn package_json_resolver(&self) -> Arc<PackageJsonResolver<RealSys>> {
        self.folder_resolver.pjson_resolver()
    }

    fn get_known_is_cjs(&self, specifier: &ModuleSpecifier) -> Option<bool> {
        self.known.read().ok().and_then(|k| k.get(specifier).copied())
    }

    fn set_is_cjs(&self, specifier: &ModuleSpecifier, value: bool) {
        if let Ok(mut known) = self.known.write() {
            known.insert(specifier.clone(), value);
        }
    }

    fn check_based_on_pkg_json(
        &self,
        specifier: &ModuleSpecifier,
    ) -> Result<bool, PackageJsonLoadError> {
        let pjson = self.folder_resolver.pjson_resolver();

        let Ok(path) = specifier.to_file_path() else {
            return Ok(false);
        };

        if self.in_pkg_checker.in_npm_package(specifier) {
            if let Some(pkg_json) = pjson.get_closest_package_json(&path)? {
                let is_file_location_cjs = pkg_json.typ != "module";
                Ok(is_file_location_cjs)
            } else {
                Ok(true)
            }
        } else if let Some(pkg_json) = pjson.get_closest_package_json(&path)? {
            let is_cjs_type = pkg_json.typ == "commonjs";
            Ok(is_cjs_type)
        } else {
            Ok(false)
        }
    }

    pub fn is_cjs(
        &self,
        specifier: &ModuleSpecifier,
        media_type: MediaType,
        is_script: bool,
    ) -> bool {
        if specifier.scheme() != "file" {
            return false;
        }

        match media_type {
            MediaType::Wasm
            | MediaType::Json
            | MediaType::Jsonc
            | MediaType::Json5
            | MediaType::Mts
            | MediaType::Mjs
            | MediaType::Html
            | MediaType::Sql
            | MediaType::Markdown
            | MediaType::Dmts => false,

            MediaType::Cjs | MediaType::Cts | MediaType::Dcts => true,

            MediaType::Dts => {
                if let Some(value) = self.get_known_is_cjs(specifier) {
                    value
                } else {
                    let value = self.check_based_on_pkg_json(specifier).ok();
                    if let Some(value) = value {
                        self.set_is_cjs(specifier, value);
                    }
                    value.unwrap_or(false)
                }
            }

            MediaType::JavaScript
            | MediaType::Jsx
            | MediaType::TypeScript
            | MediaType::Tsx
            | MediaType::Css
            | MediaType::SourceMap
            | MediaType::Unknown => {
                if let Some(value) = self.get_known_is_cjs(specifier) {
                    if value && !is_script {
                        self.set_is_cjs(specifier, false);
                        false
                    } else {
                        value
                    }
                } else if !is_script {
                    self.set_is_cjs(specifier, false);
                    false
                } else {
                    let value = self.check_based_on_pkg_json(specifier).ok();
                    if let Some(value) = value {
                        self.set_is_cjs(specifier, value);
                    }
                    value.unwrap_or(false)
                }
            }
        }
    }

    pub fn has_node_modules_dir(&self) -> bool {
        self.folder_resolver.base_dir().as_ref().is_some_and(|d| {
            let checked_path = CheckedPath::unsafe_new(Cow::Borrowed(d));
            self.fs.exists_sync(&checked_path) && self.fs.is_dir_sync(&checked_path)
        })
    }

    pub fn in_npm_package(&self, specifier: &ModuleSpecifier) -> bool {
        self.in_pkg_checker.in_npm_package(specifier)
    }

    pub fn filesystem(&self) -> Arc<dyn FileSystem + Send + Sync> {
        Arc::clone(&self.fs)
    }

    pub fn init_services(
        self: &Arc<Self>,
    ) -> NodeExtInitServices<DenoInNpmPackageChecker, NpmPackageFolderResolverImpl, RealSys> {
        NodeExtInitServices {
            node_require_loader: Rc::new(self.require_loader.clone()),
            node_resolver: self.node_resolver(),
            pkg_json_resolver: self.package_json_resolver(),
            sys: RealSys,
        }
    }
}

#[derive(Debug, Clone)]
pub struct NpmPackageFolderResolverImpl {
    byonm: ByonmNpmResolver<RealSys>,
    pjson: Arc<PackageJsonResolver<RealSys>>,
    resolution_cache: Arc<NodeResolutionCacheImpl>,
    base_dir: Option<PathBuf>,
}
impl NpmPackageFolderResolverImpl {
    pub fn new(base_dir: Option<PathBuf>) -> Self {
        let base = base_dir.or(env::current_dir().ok());
        let base_dir = base.clone().map(|mut p| {
            p.push(NODE_MODULES_DIR);
            p
        });

        let resolution_cache = Arc::new(NodeResolutionCacheImpl::default());
        let pjson = Arc::new(PackageJsonResolver::new(
            RealSys,
            Some(Arc::new(PackageJsonCacheImpl::new())),
        ));

        let options = ByonmNpmResolverCreateOptions {
            #[expect(
                clippy::clone_on_ref_ptr,
                reason = "Trait object coercion: Arc<NodeResolutionCacheImpl> -> Arc<dyn NodeResolutionCache>"
            )]
            sys: NodeResolutionSys::new(RealSys, Some(resolution_cache.clone())),
            root_node_modules_dir: base_dir.clone(),
            pkg_json_resolver: Arc::clone(&pjson),
            search_stop_dir: base
                .as_deref()
                .and_then(|dir| dir.ancestors().last())
                .map(Path::to_path_buf),
        };

        let byonm = ByonmNpmResolver::new(options);

        Self { byonm, pjson, resolution_cache, base_dir }
    }

    pub fn pjson_resolver(&self) -> Arc<PackageJsonResolver<RealSys>> {
        Arc::clone(&self.pjson)
    }

    pub fn resolution_cache(&self) -> Arc<NodeResolutionCacheImpl> {
        Arc::clone(&self.resolution_cache)
    }

    pub fn base_dir(&self) -> Option<&Path> {
        self.base_dir.as_deref()
    }

    fn resolve_from_app_node_modules(&self, name: &str) -> Option<PathBuf> {
        let candidate = self.base_dir()?.join(name);
        let sys = NodeResolutionSys::new(RealSys, Some(self.resolution_cache()));
        if !sys.is_dir(Cow::Borrowed(&candidate)) {
            return None;
        }
        sys.fs_canonicalize(&candidate).ok()
    }
}
impl NpmPackageFolderResolver for NpmPackageFolderResolverImpl {
    fn resolve_package_folder_from_package(
        &self,
        specifier: &str,
        referrer: &UrlOrPathRef,
    ) -> Result<PathBuf, PackageFolderResolveError> {
        self.byonm
            .resolve_package_folder_from_package(specifier, referrer)
            .or_else(|err| self.resolve_from_app_node_modules(specifier).ok_or(err))
    }

    fn resolve_types_package_folder(
        &self,
        _package_name: &str,
        _version: Option<&Version>,
        _referrer: Option<&UrlOrPathRef<'_>>,
    ) -> Option<PathBuf> {
        None
    }
}

#[derive(Debug, Default, Clone)]
pub struct PackageJsonCacheImpl(Arc<RwLock<PackageJsonCacheInner>>);
impl PackageJsonCacheImpl {
    pub fn new() -> Self {
        Self(Arc::new(RwLock::new(PackageJsonCacheInner::default())))
    }
}
impl PackageJsonCache for PackageJsonCacheImpl {
    fn get(&self, path: &Path) -> PackageJsonCacheResult {
        match self.0.read().ok().and_then(|i| i.get(path)) {
            Some(pkg) => PackageJsonCacheResult::Hit(Some(pkg)),
            None => PackageJsonCacheResult::NotCached,
        }
    }

    fn set(&self, path: PathBuf, package_json: Option<PackageJsonRc>) {
        if let Ok(mut i) = self.0.write()
            && let Some(pkg) = package_json
        {
            i.set(path, pkg);
        }
    }
}
#[derive(Debug, Default, Clone)]
pub struct PackageJsonCacheInner {
    cache: FxHashMap<PathBuf, PackageJsonRc>,
}
impl PackageJsonCacheInner {
    fn get(&self, path: &Path) -> Option<PackageJsonRc> {
        self.cache.get(path).cloned()
    }
    fn set(&mut self, path: PathBuf, package_json: PackageJsonRc) {
        self.cache.insert(path, package_json);
    }
}

#[derive(Debug, Clone)]
pub struct NodeResolutionCacheImpl {
    inner: Arc<RwLock<NodeResolutionCacheInner>>,
}
impl Default for NodeResolutionCacheImpl {
    fn default() -> Self {
        Self { inner: Arc::new(RwLock::new(NodeResolutionCacheInner::default())) }
    }
}
impl NodeResolutionCache for NodeResolutionCacheImpl {
    fn get_canonicalized(&self, path: &Path) -> Option<Result<PathBuf, io::Error>> {
        self.inner.read().ok().and_then(|i| i.get_canonicalized(path))
    }

    fn set_canonicalized(&self, from: PathBuf, to: &io::Result<PathBuf>) {
        if let Ok(mut i) = self.inner.write() {
            i.set_canonicalized(from, to);
        }
    }

    fn get_file_type(&self, path: &Path) -> Option<Option<FileType>> {
        self.inner.read().ok().and_then(|i| i.get_file_type(path))
    }

    fn set_file_type(&self, path: PathBuf, value: Option<FileType>) {
        if let Ok(mut i) = self.inner.write() {
            i.set_file_type(path, value);
        }
    }
}

#[derive(Debug, Default, Clone)]
pub struct NodeResolutionCacheInner {
    canonicalized: FxHashMap<PathBuf, Option<PathBuf>>,
    file_types: FxHashMap<PathBuf, Option<FileType>>,
}
impl NodeResolutionCacheInner {
    fn get_canonicalized(&self, path: &Path) -> Option<Result<PathBuf, io::Error>> {
        self.canonicalized.get(path).map(|item| match item {
            Some(value) => Ok(value.clone()),
            None => Err(io::Error::new(io::ErrorKind::NotFound, "Not found.")),
        })
    }

    fn set_canonicalized(&mut self, from: PathBuf, to: &io::Result<PathBuf>) {
        match to {
            Ok(to) => {
                self.canonicalized.insert(from, Some(to.clone()));
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                self.canonicalized.insert(from, None);
            }
            Err(_) => {}
        }
    }

    #[expect(clippy::option_option)]
    fn get_file_type(&self, path: &Path) -> Option<Option<FileType>> {
        self.file_types.get(path).copied()
    }

    fn set_file_type(&mut self, path: PathBuf, value: Option<FileType>) {
        self.file_types.insert(path, value);
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct NpmProcessState {
    pub kind: NpmProcessStateKind,
    pub local_node_modules_path: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum NpmProcessStateKind {
    Byonm,
}
impl NpmProcessStateProvider for Resolver {
    fn get_npm_process_state(&self) -> String {
        let modules_path =
            self.folder_resolver.base_dir().as_ref().map(|p| p.to_string_lossy().to_string());
        let state = NpmProcessState {
            kind: NpmProcessStateKind::Byonm,
            local_node_modules_path: modules_path,
        };
        serde_json::to_string(&state).unwrap_or_default()
    }
}

#[derive(Debug)]
struct RequireLoader(Arc<dyn FileSystem + Send + Sync>);
impl NodeRequireLoader for RequireLoader {
    fn load_text_file_lossy(&self, path: &Path) -> Result<FastString, JsErrorBox> {
        let path_checked = CheckedPath::unsafe_new(Cow::Borrowed(path));
        let text = self.0.read_text_file_lossy_sync(&path_checked).map_err(JsErrorBox::from_err)?;
        Ok(FastString::from(text.into_owned()))
    }

    fn ensure_read_permission<'a>(
        &self,
        _permissions: &mut PermissionsContainer,
        path: Cow<'a, Path>,
    ) -> Result<Cow<'a, Path>, JsErrorBox> {
        Ok(path)
    }

    fn is_maybe_cjs(&self, specifier: &reqwest::Url) -> Result<bool, PackageJsonLoadError> {
        if specifier.scheme() != "file" {
            return Ok(false);
        }

        match MediaType::from_specifier(specifier) {
            MediaType::Wasm
            | MediaType::Json
            | MediaType::Mts
            | MediaType::Mjs
            | MediaType::Dmts => Ok(false),

            _ => Ok(true),
        }
    }

    fn is_maybe_cjs_from_require(
        &self,
        specifier: &reqwest::Url,
    ) -> Result<bool, PackageJsonLoadError> {
        self.is_maybe_cjs(specifier)
    }
}
impl Clone for RequireLoader {
    fn clone(&self) -> Self {
        Self(Arc::clone(&self.0))
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::{
        env, fs,
        path::{Path, PathBuf},
        sync::Arc,
    };

    use deno_fs::RealFs;
    use node_resolver::{NodeResolutionKind, ResolutionMode};
    use serde_json::json;
    use url::Url;
    use uuid::Uuid;

    use super::Resolver;

    struct Tree(PathBuf);

    impl Tree {
        fn new() -> Self {
            let root = env::temp_dir().join(format!("rari-resolve-{}", Uuid::new_v4()));
            fs::create_dir_all(&root).expect("create temp root");
            Self(fs::canonicalize(&root).expect("canonical temp root"))
        }

        fn path(&self, rel: &str) -> PathBuf {
            self.0.join(rel)
        }

        fn file(&self, rel: &str, contents: &str) -> PathBuf {
            let path = self.path(rel);
            fs::create_dir_all(path.parent().expect("parent")).expect("create dirs");
            fs::write(&path, contents).expect("write file");
            path
        }

        fn package(&self, dir: &str, package_json: &serde_json::Value) {
            self.file(&format!("{dir}/package.json"), &package_json.to_string());
            self.file(&format!("{dir}/index.js"), "export default 1;\n");
        }

        #[cfg(unix)]
        fn link(&self, from: &str, to: &str) {
            let from = self.path(from);
            fs::create_dir_all(from.parent().expect("parent")).expect("create dirs");
            symlink(self.path(to), from).expect("symlink");
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn resolve(app: &Path, specifier: &str, referrer: &Path) -> Option<PathBuf> {
        let resolver = Arc::new(Resolver::new(Some(app.to_path_buf()), Arc::new(RealFs)));
        let referrer = Url::from_file_path(referrer).expect("referrer url");
        resolver
            .node_resolver()
            .resolve(specifier, &referrer, ResolutionMode::Import, NodeResolutionKind::Execution)
            .ok()?
            .into_url()
            .ok()?
            .to_file_path()
            .ok()
    }

    fn canonical(path: &Path) -> PathBuf {
        fs::canonicalize(path).expect("canonical path")
    }

    #[test]
    fn flat_npm_install() {
        let tree = Tree::new();
        tree.package("app", &json!({ "name": "app", "dependencies": { "flat": "1" } }));
        tree.package("app/node_modules/flat", &json!({ "name": "flat", "version": "1.0.0" }));
        let page = tree.file("app/src/page.js", "");

        assert_eq!(
            resolve(&tree.path("app"), "flat", &page),
            Some(tree.path("app/node_modules/flat/index.js"))
        );
    }

    #[test]
    fn nested_version_wins_over_the_root_copy() {
        let tree = Tree::new();
        tree.package("app", &json!({ "name": "app", "dependencies": { "a": "1", "lodash": "4" } }));
        tree.package("app/node_modules/lodash", &json!({ "name": "lodash", "version": "4.0.0" }));
        tree.package("app/node_modules/a", &json!({ "name": "a", "version": "1.0.0" }));
        tree.package(
            "app/node_modules/a/node_modules/lodash",
            &json!({ "name": "lodash", "version": "3.0.0" }),
        );
        let from_a = tree.path("app/node_modules/a/index.js");

        assert_eq!(
            resolve(&tree.path("app"), "lodash", &from_a),
            Some(tree.path("app/node_modules/a/node_modules/lodash/index.js"))
        );
    }

    #[test]
    fn package_imported_only_from_another_package() {
        let tree = Tree::new();
        tree.package("app", &json!({ "name": "app", "dependencies": { "outer": "1" } }));
        tree.package(
            "app/node_modules/outer",
            &json!({ "name": "outer", "version": "1.0.0", "dependencies": { "inner": "1" } }),
        );
        tree.package("app/node_modules/inner", &json!({ "name": "inner", "version": "1.0.0" }));
        let from_outer = tree.path("app/node_modules/outer/index.js");

        assert_eq!(
            resolve(&tree.path("app"), "inner", &from_outer),
            Some(tree.path("app/node_modules/inner/index.js"))
        );
    }

    #[test]
    fn monorepo_dependency_hoisted_to_the_workspace_root() {
        let tree = Tree::new();
        tree.file("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
        tree.package("apps/web", &json!({ "name": "web" }));
        tree.package("node_modules/hoisted", &json!({ "name": "hoisted", "version": "1.0.0" }));
        let page = tree.file("apps/web/src/page.js", "");

        assert_eq!(
            resolve(&tree.path("apps/web"), "hoisted", &page),
            Some(tree.path("node_modules/hoisted/index.js"))
        );
    }

    #[test]
    fn exports_use_node_conditions_and_subpaths() {
        let tree = Tree::new();
        tree.package("app", &json!({ "name": "app", "dependencies": { "ex": "1" } }));
        tree.package(
            "app/node_modules/ex",
            &json!({
                "name": "ex",
                "version": "1.0.0",
                "exports": {
                    ".": { "deno": "./deno.js", "import": "./esm.js", "require": "./cjs.js" },
                    "./sub": { "import": "./sub.mjs", "default": "./sub.js" }
                }
            }),
        );
        for file in ["deno.js", "esm.js", "cjs.js", "sub.mjs", "sub.js"] {
            tree.file(&format!("app/node_modules/ex/{file}"), "export default 1;\n");
        }
        let page = tree.file("app/src/page.js", "");

        assert_eq!(
            resolve(&tree.path("app"), "ex", &page),
            Some(tree.path("app/node_modules/ex/esm.js"))
        );
        assert_eq!(
            resolve(&tree.path("app"), "ex/sub", &page),
            Some(tree.path("app/node_modules/ex/sub.mjs"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn pnpm_peer_dependency_resolves_to_one_copy() {
        let tree = Tree::new();
        tree.package("app", &json!({ "name": "app", "dependencies": { "lib": "1", "peer": "1" } }));
        tree.package(
            "app/node_modules/.pnpm/peer@1.0.0/node_modules/peer",
            &json!({ "name": "peer", "version": "1.0.0" }),
        );
        tree.package(
            "app/node_modules/.pnpm/lib@1.0.0_peer@1.0.0/node_modules/lib",
            &json!({ "name": "lib", "version": "1.0.0", "peerDependencies": { "peer": "1" } }),
        );
        tree.link(
            "app/node_modules/.pnpm/lib@1.0.0_peer@1.0.0/node_modules/peer",
            "app/node_modules/.pnpm/peer@1.0.0/node_modules/peer",
        );
        tree.link(
            "app/node_modules/lib",
            "app/node_modules/.pnpm/lib@1.0.0_peer@1.0.0/node_modules/lib",
        );
        tree.link("app/node_modules/peer", "app/node_modules/.pnpm/peer@1.0.0/node_modules/peer");
        let app = tree.path("app");
        let page = tree.file("app/src/page.js", "");

        let lib = resolve(&app, "lib", &page).expect("lib resolves");
        assert_eq!(
            lib,
            tree.path("app/node_modules/.pnpm/lib@1.0.0_peer@1.0.0/node_modules/lib/index.js")
        );

        let peer_from_lib = resolve(&app, "peer", &lib).expect("peer resolves from lib");
        let peer_from_app = resolve(&app, "peer", &page).expect("peer resolves from app");
        assert_eq!(canonical(&peer_from_lib), canonical(&peer_from_app));
        assert_eq!(
            peer_from_app,
            tree.path("app/node_modules/.pnpm/peer@1.0.0/node_modules/peer/index.js")
        );
    }

    #[cfg(unix)]
    #[test]
    fn linked_workspace_package_falls_back_to_the_app_for_missing_peers() {
        let tree = Tree::new();
        tree.package(
            "packages/linked",
            &json!({ "name": "linked", "version": "1.0.0", "peerDependencies": { "onlyapp": "1" } }),
        );
        tree.package(
            "app",
            &json!({ "name": "app", "dependencies": { "linked": "1", "onlyapp": "1" } }),
        );
        tree.link("app/node_modules/linked", "packages/linked");
        tree.package("app/node_modules/onlyapp", &json!({ "name": "onlyapp", "version": "1.0.0" }));
        let from_linked = tree.path("packages/linked/index.js");

        assert_eq!(
            resolve(&tree.path("app"), "onlyapp", &from_linked),
            Some(tree.path("app/node_modules/onlyapp/index.js"))
        );
    }
}
