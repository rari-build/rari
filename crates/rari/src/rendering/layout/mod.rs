mod core;
mod layout_reuse;
mod route_composer;
pub(crate) mod route_exports;
pub mod types;
mod utils;

pub use core::{LayoutHtmlCache, LayoutRenderer, is_rari_page_not_found};

pub(crate) use layout_reuse::layout_segment_path;
pub use layout_reuse::{
    pathname_from_router_state_header, router_state_from_headers,
    shared_layout_paths_for_navigation, tree_from_router_state_header,
};
pub use route_composer::{LayoutInfo, RouteComposer};
pub use types::*;
pub(crate) use utils::{component_dist_path, create_component_id, drain_chunked_stream};
pub use utils::{create_layout_context, sort_flight_protocol};

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use std::path::Path;

    use rustc_hash::FxHashMap;

    use super::*;
    use crate::server::{
        middleware::request_context::RequestContext,
        routing::{
            app_router::{AppRouteEntry, AppRouteMatch, LayoutEntry, RouteFileEntry},
            types::ParamValue,
        },
    };

    #[test]
    fn test_component_dist_path_uses_hashed_id_from_file_path() {
        let base = Path::new("/dist/server");
        let path = utils::component_dist_path(base, "blog/_slug_/page.tsx");
        assert_eq!(
            path,
            base.join(format!("{}.js", utils::create_component_id("blog/_slug_/page.tsx")))
        );
    }

    #[test]
    fn test_create_component_id_includes_stable_hash_suffix() {
        assert_eq!(utils::create_component_id("page.tsx"), "app/page_73d7a23e");
        assert_eq!(utils::create_component_id("css/page.tsx"), "app/css/page_1a52d086");

        let at_path = utils::create_component_id("foo@bar/page.tsx");
        let hash_path = utils::create_component_id("foo#bar/page.tsx");

        assert_eq!(at_path, "app/foo_bar/page_e35d0d78");
        assert_eq!(hash_path, "app/foo_bar/page_9744e5ac");
        assert_ne!(at_path, hash_path);
    }

    #[test]
    fn test_create_page_props() {
        let mut params = FxHashMap::default();
        params.insert("id".to_string(), ParamValue::Single("123".to_string()));

        let mut search_params = FxHashMap::default();
        search_params.insert("q".to_string(), vec!["test".to_string()]);

        let context = LayoutRenderContext {
            params: params.clone(),
            search_params: search_params.clone(),
            headers: FxHashMap::default(),
            pathname: "/test".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/test".to_string(),
                file_path: "app/test/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params,
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/test".to_string(),
        };

        let props = utils::create_page_props(&route_match, &context).unwrap();
        assert!(props.get("params").is_some());
        assert!(props.get("searchParams").is_some());
    }

    #[test]
    fn test_compose_route_script_with_use_suspense_true() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/test".to_string(),
                file_path: "app/test/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/test".to_string(),
        };

        let context = LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/test".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let script = LayoutRenderer::compose_route_script(
            &route_match,
            &context,
            Some("app/test/loading"),
            true,
            false,
        )
        .unwrap();

        assert!(script.contains("createPageElement"));
        assert!(script.contains(r#""useSuspense":true"#));
        assert!(script.contains(r#""loadingComponentId":"#));
        assert!(script.contains("pageKey: __rariRoute.templateKey"));
        assert!(script.contains("\"templateKey\":\"/test\""));
        assert!(!script.contains("AsyncFunction"));
        assert!(
            !script.contains("React.ViewTransition"),
            "page ViewTransition is app-owned (TSX), not injected by the layout composer"
        );
        assert!(script.contains("const pageElement = "));
        assert!(
            !script.contains("const pageWithLoading ="),
            "Suspense wraps the page inside templates (Next order), not outside"
        );
    }

    #[test]
    fn test_compose_route_script_with_use_suspense_false() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/test".to_string(),
                file_path: "app/test/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/test".to_string(),
        };

        let context = LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/test".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let script = LayoutRenderer::compose_route_script(
            &route_match,
            &context,
            Some("app/test/loading"),
            false,
            false,
        )
        .unwrap();

        assert!(script.contains("createPageElement"));
        assert!(script.contains(r#""useSuspense":false"#));
        assert!(script.contains(r#""loadingComponentId":"#));
        assert!(!script.contains("AsyncFunction"));
        assert!(!script.contains("React.ViewTransition"));
    }

    #[test]
    fn test_composition_script_includes_layout_structure_markers() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/test".to_string(),
                file_path: "app/test/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![LayoutEntry {
                entry: RouteFileEntry {
                    path: "/".to_string(),
                    file_path: "app/layout.tsx".to_string(),
                    component_id: None,
                    css: vec![],
                    additional_paths: None,
                },
                parent_path: None,
                is_root: true,
            }],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/test".to_string(),
        };

        let context = LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/test".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let script =
            LayoutRenderer::compose_route_script(&route_match, &context, None, true, false)
                .unwrap();

        assert!(!script.contains("'data-content-slot': true"));
        assert!(!script.contains("const contentSlot = React.createElement"));
        assert!(!script.contains("'data-layout-root': true"));
        assert!(!script.contains("const layoutRoot = React.createElement"));
    }

    #[test]
    fn test_mode_consistency_metadata_structure() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/test".to_string(),
                file_path: "app/test/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/test".to_string(),
        };

        let context = LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/test".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let script_ssr =
            LayoutRenderer::compose_route_script(&route_match, &context, None, true, false)
                .unwrap();
        let script_rsc =
            LayoutRenderer::compose_route_script(&route_match, &context, None, false, false)
                .unwrap();

        assert!(script_ssr.contains("composeRoute"));
        assert!(script_rsc.contains("composeRoute"));
        assert!(script_ssr.contains("createPageElement"));
        assert!(script_rsc.contains("createPageElement"));
        assert!(script_ssr.contains("metadata:"));
        assert!(script_rsc.contains("metadata:"));
    }

    #[test]
    fn test_mode_consistency_async_component_handling_with_loading() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/test".to_string(),
                file_path: "app/test/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/test".to_string(),
        };

        let context = LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/test".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let script_ssr = LayoutRenderer::compose_route_script(
            &route_match,
            &context,
            Some("app/test/loading"),
            true,
            false,
        )
        .unwrap();
        let script_rsc = LayoutRenderer::compose_route_script(
            &route_match,
            &context,
            Some("app/test/loading"),
            false,
            false,
        )
        .unwrap();

        assert!(script_ssr.contains(r#""useSuspense":true"#));
        assert!(!script_ssr.contains("AsyncFunction"));
        assert!(!script_ssr.contains("React.ViewTransition"));
        assert!(script_ssr.contains("const pageElement = "));
        assert!(script_ssr.contains("createPageElement"));

        assert!(script_rsc.contains(r#""useSuspense":false"#));
        assert!(!script_rsc.contains("AsyncFunction"));
        assert!(!script_rsc.contains("React.ViewTransition"));
        assert!(script_rsc.contains("const pageElement = "));
        assert!(script_rsc.contains("createPageElement"));
    }

    #[test]
    fn test_mode_consistency_wrapper_elements() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/test".to_string(),
                file_path: "app/test/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/test".to_string(),
        };

        let context = LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/test".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let script_ssr =
            LayoutRenderer::compose_route_script(&route_match, &context, None, true, false)
                .unwrap();
        let script_rsc =
            LayoutRenderer::compose_route_script(&route_match, &context, None, false, false)
                .unwrap();

        assert!(!script_ssr.contains("const contentSlot = React.createElement"));
        assert!(!script_ssr.contains("'data-content-slot': true"));
        assert!(!script_rsc.contains("const contentSlot = React.createElement"));
        assert!(!script_rsc.contains("'data-content-slot': true"));

        assert_eq!(
            script_ssr.contains("const contentSlot"),
            script_rsc.contains("const contentSlot"),
            "Both modes should have same contentSlot behavior"
        );
    }

    #[test]
    fn test_mode_consistency_error_handling() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/test".to_string(),
                file_path: "app/test/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/test".to_string(),
        };

        let context = LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/test".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let script_ssr =
            LayoutRenderer::compose_route_script(&route_match, &context, None, true, false)
                .unwrap();
        let script_rsc =
            LayoutRenderer::compose_route_script(&route_match, &context, None, false, false)
                .unwrap();

        assert!(script_ssr.contains("createPageElement"));
        assert!(script_rsc.contains("createPageElement"));
        assert!(script_ssr.contains(r#""pageComponentId":"#));
        assert!(script_rsc.contains(r#""pageComponentId":"#));
        assert!(script_ssr.contains("pageKey:"));
        assert!(script_rsc.contains("pageKey:"));
    }

    #[test]
    fn test_compose_route_script_keys_page_with_navigation_id() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/about".to_string(),
                file_path: "app/about/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/about".to_string(),
        };

        let context = LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/about".to_string(),
            template_navigation_id: Some(7),
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let script =
            LayoutRenderer::compose_route_script(&route_match, &context, None, true, false)
                .unwrap();

        assert!(script.contains("pageKey: __rariRoute.templateKey"));
        assert!(script.contains("templateKey: __rariRoute.templateKey"));
        assert!(script.contains("\"templateKey\":\"/about:7\""));
    }

    #[test]
    fn test_composed_route_keeps_request_data_out_of_the_script() {
        let route_match = AppRouteMatch {
            route: AppRouteEntry {
                path: "/posts/[id]".to_string(),
                file_path: "app/posts/[id]/page.tsx".to_string(),
                component_id: None,
                css: vec![],
                segments: vec![],
                params: vec![],
                is_dynamic: true,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![],
            loading: None,
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/posts/1".to_string(),
        };
        let context_for = |pathname: &str| LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: pathname.to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        };

        let first_request = RequestContext::new("/posts/[id]".to_string());
        let second_request = RequestContext::new("/posts/[id]".to_string());
        let first = LayoutRenderer::compose_route(
            &route_match,
            &context_for("/posts/1"),
            None,
            false,
            true,
            false,
        )
        .unwrap()
        .for_request(Some(&first_request));
        let second = LayoutRenderer::compose_route(
            &route_match,
            &context_for("/posts/2"),
            None,
            false,
            true,
            false,
        )
        .unwrap()
        .for_request(Some(&second_request));

        assert_eq!(first, second);
        assert!(!first.contains("/posts/1"));
        assert!(first_request.take_route_data().unwrap().contains("\"pathname\":\"/posts/1\""));
        assert!(second_request.take_route_data().unwrap().contains("\"pathname\":\"/posts/2\""));
    }
}
