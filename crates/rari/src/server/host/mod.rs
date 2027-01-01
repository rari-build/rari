pub mod types;
pub mod utils;

use std::{
    env,
    future::{self, Future},
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::Arc,
};

use axum::{
    Extension, Router,
    body::HttpBody,
    extract::DefaultBodyLimit,
    middleware::{self},
    routing,
    serve::ListenerExt,
};
use colored::Colorize;
use tokio::{fs, net::TcpListener, sync::Mutex};
use tower_http::{
    compression::{CompressionLayer, Predicate},
    services::ServeDir,
};
use types::{FallbackHtmlCache, ServerState};

use crate::{
    RenderEngine,
    error::RariError,
    rendering::layout::LayoutRenderer,
    runtime::{
        JsExecutionRuntime,
        ext::{
            custom_cache::start_custom_handlers, deliver_remote_revalidations,
            follow_remote_revalidations,
        },
        factory::AdaptivePoolOptions,
    },
    server::{
        actions::{handle_page_server_action, handle_server_action},
        cache::{
            disk::{DEFAULT_DIST_ROOT, build_id},
            handler::CacheHandlerRegistry,
            response, warmup,
        },
        config::{
            CACHE_LAYER_FETCH, CACHE_LAYER_IMAGE, CACHE_LAYER_LAYOUT, CACHE_LAYER_MODULE,
            CACHE_LAYER_OG, CACHE_LAYER_RESPONSE, Config,
        },
        image::{ImageCache, ImageConfig, ImageOptimizer, ImageState, handle_image_request},
        loader::ComponentLoader,
        middleware::{
            proxy::{self, ProxyLayer},
            request::{cors_middleware, security_headers_middleware},
            request_context,
        },
        og::{OgImageCache, OgImageGenerator, og_image_handler, og_image_handler_root},
        routing::{
            RoutesManifest,
            api::{api_cors_preflight, handle_api_route},
            api_routes,
            app::handle_app_route,
            app_router,
        },
        static_assets::{
            cors_preflight_response, root_handler, serve_static_asset, static_or_spa_handler,
        },
        vite::{
            dev_token::{DevToken, require_dev_token},
            hmr::handle_hmr_action,
            rsc::{health_check, register_client_component, register_component},
            vite_proxy, vite_websocket_proxy,
        },
    },
};

#[derive(Clone, Copy, Debug)]
struct NotStreamingResponse;

impl Predicate for NotStreamingResponse {
    fn should_compress<B>(&self, response: &http::Response<B>) -> bool
    where
        B: HttpBody,
    {
        if response.headers().get("content-encoding").is_some() {
            return false;
        }

        if let Some(transfer_encoding) = response.headers().get("transfer-encoding")
            && transfer_encoding == "chunked"
        {
            return false;
        }

        true
    }
}

const ROUTES_MANIFEST_PATH: &str = "dist/server/routes.json";

pub struct Server {
    router: Router,
    config: Config,
    listener: TcpListener,
    address: SocketAddr,
}

impl Server {
    #[expect(clippy::too_many_lines)]
    pub async fn new(config: Config) -> Result<Self, RariError> {
        let mut config = config;

        let dev_listener = if config.is_development() {
            let listener = bind_listener(&config).await?;
            config.server.port = local_address(&listener)?.port();
            Some(listener)
        } else {
            None
        };

        let config_path = "dist/server/image.json";
        if let Ok(image_config_str) = fs::read_to_string(config_path).await
            && let Ok(image_config) = serde_json::from_str::<ImageConfig>(&image_config_str)
        {
            config.images = image_config;
        }

        Config::set_global(config.clone())
            .map_err(|_| RariError::configuration("Failed to set global config".to_string()))?;

        let fetch_layer = config.cache.layer(CACHE_LAYER_FETCH);
        if config.is_production() {
            let mut env_vars: rustc_hash::FxHashMap<String, String> = env::vars().collect();
            env_vars.insert("NODE_ENV".to_string(), config.mode.to_string());
            let dist_root = env::current_dir()?.join(DEFAULT_DIST_ROOT);
            let handlers = config.cache.used_handlers(config.use_cache.remote.as_ref());
            start_custom_handlers(&handlers, &dist_root, env_vars).await?;
        }
        let cache_registry = Arc::new(CacheHandlerRegistry::from_env());
        request_context::init_global_fetch_cache(&fetch_layer, &cache_registry)?;

        Self::log_cache_layer_budgets(&config);

        let mut env_vars: rustc_hash::FxHashMap<String, String> = env::vars().collect();
        env_vars.insert("NODE_ENV".to_string(), config.mode.to_string());
        let js_runtime = Arc::new(JsExecutionRuntime::with_pool_size(
            Some(env_vars),
            config.server.js_pool_size,
        ));
        if config.is_production() {
            js_runtime.pool().record_setup();
        }
        js_runtime.set_setup_mode(true);
        let mut renderer = RenderEngine::new(Arc::clone(&js_runtime));
        renderer.initialize().await?;

        let inject_image_size_config = config.images.runtime_size_config_inject_script();
        js_runtime.broadcast_script("inject_image_size_config", &inject_image_size_config).await?;

        let server_manifest = if config.is_production() {
            ComponentLoader::load_server_manifest_file().await?
        } else {
            None
        };

        if config.is_production() {
            if let Some(ref manifest) = server_manifest {
                ComponentLoader::load_production_components(&mut renderer, manifest).await?;
            }
        } else {
            ComponentLoader::load_server_actions_from_source(&mut renderer).await?;
            ComponentLoader::load_app_router_components(&mut renderer).await?;
        }

        ComponentLoader::load_ssr_client_components(&renderer.runtime).await?;
        ComponentLoader::load_client_reference_manifest(&renderer.runtime).await?;
        js_runtime.set_setup_mode(false);

        let routes_manifest = RoutesManifest::load_from_file(ROUTES_MANIFEST_PATH).await;

        let app_router = match &routes_manifest {
            Ok(manifest) => Some(Arc::new(app_router::AppRouter::new(manifest.app.clone()))),
            Err(e) => {
                tracing::error!(
                    "Failed to load app router from {}: {}. All routes will return 404.",
                    ROUTES_MANIFEST_PATH,
                    e
                );
                None
            }
        };

        let api_route_handler = match &routes_manifest {
            Ok(manifest) => Some(Arc::new(api_routes::ApiRouteHandler::new(
                Arc::clone(&renderer.runtime),
                manifest.api_manifest(),
            ))),
            Err(_) => None,
        };

        let pipelines = Arc::clone(&renderer.pipelines);
        let renderer_arc = Arc::new(Mutex::new(renderer));

        {
            let renderer_for_hook = Arc::clone(&renderer_arc);
            js_runtime.set_post_rebuild_hook(Arc::new(move |_idx, slot_runtime| {
                let renderer_for_hook = Arc::clone(&renderer_for_hook);
                Box::pin(async move {
                    let renderer = renderer_for_hook.lock().await;
                    renderer.resync_slot(slot_runtime).await
                })
            }));
        }

        let project_root = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

        let response_layer = config.cache.layer(CACHE_LAYER_RESPONSE);
        let cache_config =
            response::CacheConfig::from_layer(&response_layer, config.is_production());
        let response_handler = match response_layer.handler.as_str() {
            "memory" => cache_registry.resolve_configured("memory", &cache_config.memory),
            _ => cache_registry.resolve_layer(CACHE_LAYER_RESPONSE, &response_layer),
        };
        let response_cache =
            Arc::new(response::ResponseCache::new_with_handler(cache_config, response_handler));

        let image_layer = config.cache.layer(CACHE_LAYER_IMAGE);
        let image_handler = cache_registry.resolve_layer(CACHE_LAYER_IMAGE, &image_layer);

        let og_layer = config.cache.layer(CACHE_LAYER_OG);
        let og_handler = cache_registry.resolve_layer(CACHE_LAYER_OG, &og_layer);

        let og_generator = {
            let runtime = Arc::clone(&js_runtime);
            let og_cache = OgImageCache::with_handler(og_handler, &project_root);
            let version = config
                .is_production()
                .then(|| build_id(&project_root.join(DEFAULT_DIST_ROOT)))
                .flatten();
            let generator = Arc::new(
                OgImageGenerator::with_capacity_and_cache(runtime, project_root.clone(), og_cache)
                    .with_version(version),
            );

            if let Ok(manifest) = &routes_manifest {
                if let Err(e) =
                    generator.load_og_entries(&manifest.og_images, server_manifest.as_ref()).await
                {
                    tracing::error!("Failed to load OG image manifest: {}", e);
                }
            }

            Some(generator)
        };

        let app_icons = match &routes_manifest {
            Ok(manifest) => Arc::new(manifest.app_icons.clone()),
            Err(_) => Arc::new(Vec::new()),
        };

        let layout_layer = config.cache.layer(CACHE_LAYER_LAYOUT);

        let image_cache =
            Arc::new(ImageCache::with_handler(Arc::clone(&image_handler), &project_root));
        let image_optimizer =
            Arc::new(ImageOptimizer::with_cache(config.images.clone(), &project_root, image_cache));

        let state = ServerState {
            renderer: renderer_arc,
            pipelines,
            config: Arc::new(config.clone()),
            app_router,
            api_route_handler,
            html_cache: FallbackHtmlCache::default(),
            layout_html_cache: LayoutRenderer::create_shared_cache_from_config(
                &layout_layer,
                &cache_registry,
            ),
            response_cache,
            static_fast_cache: Arc::new(response::StaticFastCache::new()),
            static_layouts: Arc::default(),
            og_generator,
            app_icons,
            project_root,
            image_optimizer: Some(Arc::clone(&image_optimizer)),
            cache_registry: Arc::clone(&cache_registry),
            image_handler,
        };

        follow_remote_revalidations().await;

        if config.is_production() {
            let warmup_state = state.clone();
            tokio::spawn(async move {
                warmup::warm_cache(&warmup_state).await;
            });
        }

        proxy::initialize_proxy(&state).await?;

        if config.is_production() && !config.server.js_pool_size_configured {
            js_runtime.pool().adapt_to_demand(AdaptivePoolOptions::default());
        }

        let router = Self::build_router(&config, state.clone());

        let listener = match dev_listener {
            Some(listener) => listener,
            None => bind_listener(&config).await?,
        };
        let address = local_address(&listener)?;

        Ok(Self { router, config, listener, address })
    }

    fn log_cache_layer_budgets(config: &Config) {
        for name in [
            CACHE_LAYER_RESPONSE,
            CACHE_LAYER_LAYOUT,
            CACHE_LAYER_IMAGE,
            CACHE_LAYER_OG,
            CACHE_LAYER_MODULE,
            CACHE_LAYER_FETCH,
        ] {
            let layer = config.cache.layer(name);
            tracing::info!(
                layer = name,
                handler = %layer.handler,
                max_entries = layer.max_entries,
                max_bytes = layer.max_bytes,
                default_ttl_secs = layer.default_ttl_secs,
                total_max_bytes = config.cache.max_bytes,
                "[rari] cache layer budget"
            );
        }
    }

    fn build_router(config: &Config, state: ServerState) -> Router {
        Self::build_router_with_token(config, state, DevToken::from_env())
    }

    fn build_router_with_token(config: &Config, state: ServerState, token: DevToken) -> Router {
        let medium_body_limit = DefaultBodyLimit::max(1024 * 1024);

        let image_optimizer = state.image_optimizer.clone().unwrap_or_else(|| {
            let image_cache = Arc::new(ImageCache::with_handler(
                Arc::clone(&state.image_handler),
                &state.project_root,
            ));
            Arc::new(ImageOptimizer::with_cache(
                config.images.clone(),
                &state.project_root,
                image_cache,
            ))
        });

        let image_state =
            ImageState { optimizer: image_optimizer, is_production: config.is_production() };

        let mut router = Router::new()
            .route("/_rari/health", routing::get(health_check))
            .layer(medium_body_limit)
            .route("/_rari/action", routing::post(handle_server_action))
            .layer(medium_body_limit);

        let image_router = Router::new()
            .route("/_rari/image", routing::get(handle_image_request))
            .with_state(image_state);

        router = router.merge(image_router);

        let og_router = Router::new()
            .route("/_rari/og/", routing::get(og_image_handler_root))
            .route("/_rari/og/{*path}", routing::get(og_image_handler))
            .with_state(state.clone());

        router = router.merge(og_router);

        if config.is_development() {
            let medium_body_limit = DefaultBodyLimit::max(1024 * 1024);
            let large_body_limit = DefaultBodyLimit::max(50 * 1024 * 1024);

            router = router
                .route(
                    "/_rari/register",
                    routing::post(register_component).layer(middleware::from_fn(require_dev_token)),
                )
                .route(
                    "/_rari/register-client",
                    routing::post(register_client_component)
                        .layer(middleware::from_fn(require_dev_token)),
                )
                .layer(large_body_limit)
                .route("/_rari/hmr", routing::post(handle_hmr_action))
                .route("/_rari/hmr", routing::options(|| async { cors_preflight_response() }))
                .layer(medium_body_limit)
                .route("/vite-server", routing::get(vite_websocket_proxy))
                .route("/vite-server/", routing::get(vite_websocket_proxy))
                .route("/vite-server/{*path}", routing::any(vite_proxy))
                .route("/src/{*path}", routing::any(vite_proxy))
                .layer(Extension(token));
        }

        let has_app_router = state.app_router.is_some();

        if has_app_router {
            let medium_body_limit = DefaultBodyLimit::max(1024 * 1024);
            router = router
                .route("/api/{*path}", routing::options(api_cors_preflight))
                .route("/api/{*path}", routing::any(handle_api_route))
                .layer(medium_body_limit);
        }

        if has_app_router {
            router = router.route("/assets/{*path}", routing::get(serve_static_asset));

            router = router
                .route("/", routing::get(handle_app_route))
                .route("/", routing::post(handle_page_server_action))
                .route("/", routing::options(|| async { cors_preflight_response() }))
                .route("/{*path}", routing::get(handle_app_route))
                .route("/{*path}", routing::post(handle_page_server_action))
                .route("/{*path}", routing::options(|| async { cors_preflight_response() }));
        } else if config.is_production() {
            router = router
                .route("/", routing::get(root_handler))
                .route("/{*path}", routing::get(static_or_spa_handler));
        } else {
            let static_service =
                ServeDir::new(config.public_dir()).append_index_html_on_directories(true);
            router = router.fallback_service(static_service);
        }

        let compression_layer = CompressionLayer::new().compress_when(NotStreamingResponse);
        router = router.layer(compression_layer);

        if config.is_development() {
            router = router.layer(middleware::from_fn(cors_middleware));
        } else {
            router = router.layer(middleware::from_fn(security_headers_middleware));
        }

        let mut router = router.with_state(state.clone());

        if has_app_router {
            router = router.layer(ProxyLayer::new(state));
        }

        router
    }

    pub async fn start(self) -> Result<(), RariError> {
        self.start_with_shutdown(future::pending()).await
    }

    pub async fn start_with_shutdown(
        self,
        shutdown: impl Future<Output = ()> + Send + 'static,
    ) -> Result<(), RariError> {
        self.display_startup_message();

        // Disable Nagle so the final streaming chunk is not delayed ~20–40ms waiting
        // for a delayed ACK (classic last-byte tax on short responses / localhost).
        let listener = self.listener.tap_io(|tcp_stream| {
            if let Err(err) = tcp_stream.set_nodelay(true) {
                tracing::warn!("failed to set TCP_NODELAY on incoming connection: {err}");
            }
        });

        axum::serve(listener, self.router.into_make_service_with_connect_info::<SocketAddr>())
            .with_graceful_shutdown(shutdown)
            .await
            .map_err(|e| RariError::network(format!("Server error: {e}")))?;

        deliver_remote_revalidations().await;
        Ok(())
    }

    fn display_startup_message(&self) {
        let server_url = display_server_url(self.address);

        if self.config.is_production() {
            #[expect(clippy::print_stdout, reason = "Server startup information output")]
            {
                println!("  {} {}", "Mode:".bold(), "Production".green());
                println!("  {} {}", "Server:".bold(), server_url.cyan().underline());

                if let Some(origin) = &self.config.server.origin {
                    println!("  {} {}", "Origin:".bold(), origin.cyan());
                }
            }
        } else {
            #[expect(clippy::print_stdout, reason = "The Vite plugin reads this line")]
            {
                println!("rari dev server listening on http://{}", self.address);
            }

            let host = &self.config.server.host;
            if host == "0.0.0.0" || host == "::" {
                tracing::warn!(
                    host = %host,
                    "Dev server is bound to all interfaces, so anyone on your network can open \
                     your app and read its source. Bind to 127.0.0.1 unless you need that."
                );
            }
        }
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }
}

async fn bind_listener(config: &Config) -> Result<TcpListener, RariError> {
    let address = config.server_address();
    TcpListener::bind(&address)
        .await
        .map_err(|e| RariError::network(format!("Failed to bind to {address}: {e}")))
}

fn local_address(listener: &TcpListener) -> Result<SocketAddr, RariError> {
    listener
        .local_addr()
        .map_err(|e| RariError::network(format!("Failed to get local address: {e}")))
}

fn display_server_url(addr: SocketAddr) -> String {
    let host = match addr.ip() {
        IpAddr::V4(ip) if ip.is_loopback() || ip.is_unspecified() => "localhost".to_string(),
        IpAddr::V6(ip) if ip.is_loopback() || ip.is_unspecified() => "localhost".to_string(),
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => format!("[{ip}]"),
    };
    format!("http://{host}:{}", addr.port())
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{
        fs,
        net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    };

    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::*;
    use crate::{rendering::html_shell::HtmlShell, server::config::Mode};

    async fn post_to_dev_server(uri: &str, body: &Value) -> StatusCode {
        post_with_token(uri, body, Some("expected"), None).await
    }

    async fn post_with_token(
        uri: &str,
        body: &Value,
        expected: Option<&str>,
        sent: Option<&str>,
    ) -> StatusCode {
        let config = Config::new(Mode::Development);
        let router = Server::build_router_with_token(
            &config,
            ServerState::for_tests(config.clone()),
            DevToken::new(expected.map(str::to_string)),
        );
        let mut request = Request::post(uri).header("content-type", "application/json");
        if let Some(sent) = sent {
            request = request.header("x-rari-dev-token", sent);
        }
        let request = request.body(Body::from(body.to_string())).expect("request");
        router.oneshot(request).await.expect("response").status()
    }

    #[tokio::test]
    async fn code_sent_by_a_stranger_is_never_run() {
        let marker = env::temp_dir().join(format!("rari-register-{}", uuid::Uuid::new_v4()));
        let code = format!(
            "Deno.writeTextFileSync({}, 'ran'); export default function Probe() {{ return null }}",
            json!(marker)
        );
        let body = json!({ "component_id": "probe", "component_code": code });

        let status = post_to_dev_server("/_rari/register", &body).await;
        let has_run = marker.exists();
        let _ = fs::remove_file(&marker);

        assert!(!has_run, "the code ran, status {status}");
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn only_the_right_token_is_accepted() {
        let body = json!({ "component_id": "a", "file_path": "src/a.tsx", "export_name": "a" });
        let post =
            |expected, sent| post_with_token("/_rari/register-client", &body, expected, sent);

        assert_eq!(post(Some("right"), Some("right")).await, StatusCode::OK);
        assert_eq!(post(Some("right"), Some("wrong")).await, StatusCode::FORBIDDEN);
        assert_eq!(post(None, None).await, StatusCode::FORBIDDEN);
        assert_eq!(post(None, Some("")).await, StatusCode::FORBIDDEN);
        assert_eq!(post(Some(""), Some("")).await, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn the_browser_can_still_ask_for_a_reload() {
        let body = json!({ "action": "invalidate", "componentId": "app/page" });
        assert_eq!(post_to_dev_server("/_rari/hmr", &body).await, StatusCode::OK);
    }

    #[tokio::test]
    async fn new_pages_link_the_layout_css_the_dev_server_last_sent() {
        for (hrefs, linked, dropped) in [
            (json!(["/src/a.css", "/src/b.css"]), Some("/src/a.css"), "/src/c.css"),
            (json!(["/src/b.css"]), Some("/src/b.css"), "/src/a.css"),
            (json!([]), None, "/src/b.css"),
        ] {
            let body = json!({ "action": "set-layout-css", "hrefs": hrefs });
            let status = post_with_token("/_rari/hmr", &body, Some("t"), Some("t")).await;
            assert_eq!(status, StatusCode::OK);

            let head = HtmlShell::generate_dev_client_head("localhost", 5173);
            assert!(linked.is_none_or(|href| head.contains(href)), "{head}");
            assert!(!head.contains(dropped), "{head}");
        }
    }

    #[tokio::test]
    async fn a_stranger_cannot_reach_the_other_code_loading_endpoints() {
        let client = json!({ "component_id": "a", "file_path": "src/a.tsx", "export_name": "a" });
        assert_eq!(
            post_to_dev_server("/_rari/register-client", &client).await,
            StatusCode::FORBIDDEN
        );

        for body in [
            json!({ "action": "reload-component", "component_id": "a", "bundle_path": "a.js" }),
            json!({ "action": "reload", "componentId": "a", "filePath": "src/a.tsx" }),
            json!({ "action": "invalidate-api-route", "filePath": "src/a.ts" }),
            json!({ "action": "set-layout-css", "hrefs": ["/src/a.css"] }),
            json!({ "action": "reload-client-components" }),
        ] {
            assert_eq!(
                post_to_dev_server("/_rari/hmr", &body).await,
                StatusCode::FORBIDDEN,
                "{body}"
            );
        }
    }

    #[test]
    fn display_server_url_maps_loopback_and_unspecified_to_localhost() {
        assert_eq!(
            display_server_url(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 3000)),
            "http://localhost:3000"
        );
        assert_eq!(
            display_server_url(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 3000)),
            "http://localhost:3000"
        );
        assert_eq!(
            display_server_url(SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 3000)),
            "http://localhost:3000"
        );
        assert_eq!(
            display_server_url(SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 3000)),
            "http://localhost:3000"
        );
    }

    #[test]
    fn display_server_url_keeps_non_loopback_hosts() {
        assert_eq!(
            display_server_url(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10)), 3000)),
            "http://192.168.1.10:3000"
        );
        assert_eq!(
            display_server_url(SocketAddr::new(
                IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)),
                3000
            )),
            "http://[2001:db8::1]:3000"
        );
    }
}
