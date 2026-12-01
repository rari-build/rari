pub mod cache;

use deno_core::{Extension, ExtensionArguments, extension};

use super::{ExtensionTrait, lazy};

extension!(
    rari,
    deps = [init_utilities, init_web],
    esm_entry_point = "ext:rari/core/rari.ts",
    esm = [
        dir "src/runtime/ext/rari",
        "core/rari.ts",
        "http/api_handler.ts",
        "rsc/client_registry.ts",
        "react/component_loader.ts",
        "react/vendor_loaders.ts",
        "http/cookies.ts",
        "http/headers.ts",
        "cache/use_cache.ts",
        "react/metadata_collector.ts",
        "react/metadata_head.ts",
        "rsc/rsc_modules.ts",
        "rsc/server_functions.ts"
    ],
    lazy_loaded_esm = [
        dir "src/runtime/ext/rari",
        "react/vendor/react.js",
        "react/vendor/react-server.js",
        "react/vendor/react-jsx-runtime.js",
        "react/vendor/react-compiler-runtime.js",
        "react/vendor/react-dom-server.js",
        "react/vendor/react-dom-server-node.js",
        "react/vendor/react-dom-server-node-builtins.js",
        "react/vendor/react-dom.js",
        "react/vendor/react-server-dom-webpack-client.js",
        "react/vendor/react-server-dom-webpack-server.js",
        "react/vendor/index.js",
    ],
);

impl ExtensionTrait<()> for rari {
    fn init((): ()) -> Extension {
        Self::init()
    }
}

pub fn extensions(is_snapshot: bool) -> (Vec<Extension>, Vec<ExtensionArguments>) {
    let mut extensions = Vec::new();
    let mut lazy_args = Vec::new();
    lazy::register::<(), rari>((), is_snapshot, &mut extensions, &mut lazy_args);
    (extensions, lazy_args)
}
