#![expect(clippy::too_many_lines)]

use std::{string::String, sync::Arc, time::Instant};

use axum::{
    body,
    body::Body,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header::CACHE_CONTROL},
    response::Response,
};
use bytes::Bytes;
use rustc_hash::FxHashMap;
use tokio::{fs, sync::oneshot};

use super::{
    cache::{
        can_use_static_fast_cache, decompress_bytes, insert_response_cache_vary_header,
        navigation_render_mode, request_cookie_header, response_cache_key,
        route_query_params_for_cache, rsc_vary_header, should_store_response_cache,
        static_html_vary_header,
    },
    navigation_key::NavigationKey,
    render::{
        collect_page_metadata, mark_route_not_found_if_signaled, render_chunked_response,
        render_fallback_html, render_rsc_navigation_streaming, render_with_fallback,
        resolve_not_found_entry, should_use_streaming,
    },
};
use crate::{
    error::RariError,
    rendering::layout::{
        ChunkedContentType, LayoutRenderer, RenderResult, create_layout_context,
        drain_chunked_stream, is_rari_page_not_found, pathname_from_router_state_header,
        router_state_from_headers, shared_layout_paths_for_navigation,
        tree_from_router_state_header,
    },
    server::{
        ServerState,
        actions::parse_action_form_state_from_cookie,
        cache::{STALE_TIME_HEADER, merge_page_cache_tags, response},
        compression::{
            CompressionEncoding, CompressionProfile, compress_all_encodings, compress_body,
        },
        document::utils::inject_assets_into_html,
        error_response,
        host::{
            types::request::{RenderMode, detect_render_mode},
            utils::{
                self,
                http::{
                    extract_headers, extract_search_params, extracted_header, get_content_type,
                    merge_vary_with_accept,
                },
                path_validation::validate_safe_path,
            },
        },
        image::schedule_image_prewarm,
        middleware::request_context::RequestContext,
    },
};

#[axum::debug_handler]
#[expect(
    clippy::implicit_hasher,
    reason = "FxHashMap is the specific hasher needed for query params"
)]
pub async fn handle_app_route(
    State(state): State<ServerState>,
    uri: Uri,
    Query(query_params): Query<FxHashMap<String, String>>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let path = uri.path();

    if path.len() > 1 {
        let path_without_leading_slash = &path[1..];

        if path_without_leading_slash.contains('.') {
            if let Ok(file_path) =
                validate_safe_path(state.config.public_dir(), path_without_leading_slash).await
                && let Ok(metadata) = fs::metadata(&file_path).await
                && metadata.is_file()
            {
                match fs::read(&file_path).await {
                    Ok(content) => {
                        let content_type = get_content_type(path_without_leading_slash);
                        let cache_control = &state.config.caching.static_files;
                        #[expect(
                            clippy::expect_used,
                            reason = "Response::builder() with valid components never fails"
                        )]
                        return Ok(Response::builder()
                            .header("content-type", content_type)
                            .header("cache-control", cache_control)
                            .body(Body::from(content))
                            .expect("Valid static file response"));
                    }
                    Err(e) => {
                        tracing::error!(
                            "Failed to read static file {}: {}",
                            file_path.display(),
                            e
                        );
                    }
                }
            }

            if state.config.is_development()
                && let Some(icon) = state
                    .app_icons
                    .iter()
                    .find(|icon| icon.url.trim_start_matches('/') == path_without_leading_slash)
            {
                let app_dir = state.project_root.join("src").join("app");
                if let Ok(file_path) = validate_safe_path(&app_dir, &icon.file_path).await
                    && let Ok(metadata) = fs::metadata(&file_path).await
                    && metadata.is_file()
                {
                    match fs::read(&file_path).await {
                        Ok(content) => {
                            let cache_control = &state.config.caching.static_files;
                            #[expect(
                                clippy::expect_used,
                                reason = "Response::builder() with valid components never fails"
                            )]
                            return Ok(Response::builder()
                                .header("content-type", icon.content_type.as_str())
                                .header("cache-control", cache_control)
                                .body(Body::from(content))
                                .expect("Valid app icon response"));
                        }
                        Err(e) => {
                            tracing::error!(
                                "Failed to read app icon {}: {}",
                                file_path.display(),
                                e
                            );
                        }
                    }
                }
            }
        }
    }

    let render_mode = detect_render_mode(&headers);
    let accept_encoding = headers.get("accept-encoding").and_then(|v| v.to_str().ok());

    let cookie_header = request_cookie_header(&headers);
    let query_params_for_cache = route_query_params_for_cache(&query_params);
    let query_params_ref = query_params_for_cache.as_ref();
    let origin = state.config.origin_partition(|name| extracted_header(&headers, name));
    let origin = origin.as_deref();
    let fast_key = response_cache_key(path, query_params_ref, None, None, origin);

    if matches!(render_mode, RenderMode::Ssr) && can_use_static_fast_cache(cookie_header) {
        if let Some(prebuilt) = state.static_fast_cache.get(&fast_key) {
            if let Some(client_etag) = headers.get("if-none-match").and_then(|v| v.to_str().ok())
                && client_etag == prebuilt.etag
            {
                #[expect(
                    clippy::expect_used,
                    reason = "Response::builder() with valid components never fails"
                )]
                return Ok(Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header("etag", &prebuilt.etag)
                    .header("vary", static_html_vary_header(None))
                    .body(Body::empty())
                    .expect("Valid 304 response"));
            }

            let encoding = prebuilt.encoding_for(accept_encoding);
            let (body, encoding_header) = prebuilt.body_for(encoding);
            let status = if prebuilt.is_not_found { StatusCode::NOT_FOUND } else { StatusCode::OK };

            let mut builder = Response::builder()
                .status(status)
                .header("content-type", prebuilt.content_type.as_str())
                .header("cache-control", prebuilt.cache_control.as_str())
                .header("etag", &prebuilt.etag)
                .header("vary", static_html_vary_header(None))
                .header("x-cache", "HIT");

            if let Some(enc) = encoding_header {
                builder = builder.header("content-encoding", enc);
            }

            #[expect(
                clippy::expect_used,
                reason = "Response::builder() with valid components never fails"
            )]
            return Ok(builder.body(Body::from(body)).expect("Valid fast-path response"));
        }
    }
    // The fast tier above needs nothing below: route matching and the request
    // context are built only once a render (or one of the slower caches) is
    // actually needed, so a cached hit stays a hash lookup and a response.
    let Some(app_router) = &state.app_router else {
        tracing::error!(
            "App router not initialized - routes.json may be missing or invalid. Path: {}",
            path
        );
        return Err(StatusCode::NOT_FOUND);
    };

    let mut route_match = match app_router.match_route(path) {
        Ok(m) => m,
        Err(_) => match app_router.create_not_found_match(path) {
            Some(not_found_match) => not_found_match,
            None => return Err(StatusCode::NOT_FOUND),
        },
    };

    let request_context = Arc::new(
        RequestContext::new(path.to_string())
            .with_http_headers(extract_headers(&headers))
            .with_action_form_state(parse_action_form_state_from_cookie(request_cookie_header(
                &headers,
            ))),
    );

    let search_params = extract_search_params(query_params_for_cache.clone().unwrap_or_default());

    let request_headers = extract_headers(&headers);

    let mut context = create_layout_context(
        route_match.params.clone(),
        search_params.clone(),
        request_headers,
        route_match.pathname.clone(),
    );
    context.template_navigation_id = utils::http::parse_navigation_id(&context.headers);

    if matches!(render_mode, RenderMode::RscNavigation)
        && context.template_navigation_id.is_some()
        && let Some(state_header) = router_state_from_headers(&context.headers)
        && let Some(from_pathname) = pathname_from_router_state_header(&state_header)
    {
        let client_tree = tree_from_router_state_header(&state_header);
        context.reuse_layout_paths = shared_layout_paths_for_navigation(
            app_router,
            &from_pathname,
            &context.pathname,
            client_tree.as_ref(),
        );
    }

    let layout_renderer = LayoutRenderer::with_shared_cache(
        Arc::clone(&state.pipelines),
        Arc::clone(&state.layout_html_cache),
    );

    if route_match.not_found.is_none() && route_match.route.is_dynamic {
        match layout_renderer.check_page_not_found(&route_match, &context).await {
            Ok(true) => {
                if let Some(not_found_entry) = resolve_not_found_entry(app_router, &route_match) {
                    route_match.not_found = Some(not_found_entry);
                }
            }
            Ok(false) => {}
            Err(e) => {
                tracing::error!("Failed to check if page is not found: {}", e);
            }
        }
    }

    match render_mode {
        RenderMode::RscNavigation => {
            let use_streaming = should_use_streaming(&route_match, &state.config);

            if use_streaming {
                context.metadata =
                    collect_page_metadata(&state, &route_match, &context, &request_context).await;

                return render_rsc_navigation_streaming(
                    Arc::new(state),
                    route_match,
                    context,
                    accept_encoding,
                    request_context,
                )
                .await;
            }
            let partial_navigation_id =
                context.template_navigation_id.filter(|_| !context.reuse_layout_paths.is_empty());
            let cache_mode = match partial_navigation_id {
                Some(_) => navigation_render_mode(&context.reuse_layout_paths),
                None => "rsc".to_string(),
            };
            let cache_key = response_cache_key(
                path,
                query_params_ref,
                Some(&cache_mode),
                cookie_header,
                origin,
            );

            if let Some(navigation_id) = partial_navigation_id
                && route_match.not_found.is_none()
                && let Some(cached) = state.response_cache.get(&cache_key).await
                && let Some(key) = NavigationKey::of_cached(&cached)
            {
                let mut response_builder = Response::builder()
                    .header("content-type", "text/x-component")
                    .header("vary", rsc_vary_header(cookie_header, true))
                    .header("x-cache", "HIT");

                for (name, value) in &cached.headers {
                    if name != "vary" && name != NavigationKey::HEADER {
                        response_builder = response_builder.header(name, value);
                    }
                }

                #[expect(
                    clippy::expect_used,
                    reason = "Response::builder() with valid components never fails"
                )]
                return Ok(response_builder
                    .body(Body::from(key.fill(&cached.body, navigation_id)))
                    .expect("Valid cached navigation response"));
            }

            if context.template_navigation_id.is_none()
                && let Some(cached) = state.response_cache.get(&cache_key).await
            {
                let status_code = if route_match.not_found.is_some() {
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::OK
                };

                let merged_vary = merge_vary_with_accept(cached.headers.get("vary"));

                let mut response_builder = Response::builder()
                    .status(status_code)
                    .header("content-type", "text/x-component")
                    .header("vary", merged_vary)
                    .header("x-cache", "HIT");

                for (key, value) in &cached.headers {
                    if key.as_str() != "vary" {
                        response_builder = response_builder.header(key, value);
                    }
                }

                #[expect(
                    clippy::expect_used,
                    reason = "Response::builder() with valid components never fails"
                )]
                return Ok(response_builder
                    .body(Body::from(cached.body))
                    .expect("Valid cached RSC response"));
            }

            let navigation = partial_navigation_id.map(|id| (id, NavigationKey::random()));
            context.navigation_key_placeholder =
                navigation.as_ref().map(|(_, key)| key.placeholder().to_string());

            context.metadata =
                collect_page_metadata(&state, &route_match, &context, &request_context).await;

            let flight_result = layout_renderer
                .render_route(&route_match, &context, Some(Arc::clone(&request_context)))
                .await;

            let flight_protocol = match flight_result {
                Ok(payload) => payload,
                Err(e) => {
                    if let Some(app_router) = state.app_router.as_ref()
                        && mark_route_not_found_if_signaled(&e, &mut route_match, app_router)
                    {
                        context.metadata =
                            collect_page_metadata(&state, &route_match, &context, &request_context)
                                .await;
                        match layout_renderer
                            .render_route(
                                &route_match,
                                &context,
                                Some(Arc::clone(&request_context)),
                            )
                            .await
                        {
                            Ok(payload) => payload,
                            Err(retry_err) => {
                                tracing::error!("Failed to render RSC: {}", retry_err);
                                return Err(error_response::status(&retry_err));
                            }
                        }
                    } else {
                        tracing::error!("Failed to render RSC: {}", e);
                        return Err(error_response::status(&e));
                    }
                }
            };

            {
                let status_code = if route_match.not_found.is_some() {
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::OK
                };

                let router_state_sensitive = context.template_navigation_id.is_some()
                    || !context.reuse_layout_paths.is_empty();

                let mut response_builder = Response::builder()
                    .status(status_code)
                    .header("content-type", "text/x-component")
                    .header("vary", rsc_vary_header(cookie_header, router_state_sensitive))
                    .header("x-cache", "MISS");

                let mut cache_headers = HeaderMap::new();

                if let Some(ref metadata) = context.metadata
                    && let Ok(metadata_json) = serde_json::to_string(metadata)
                {
                    let encoded_metadata = urlencoding::encode(&metadata_json);
                    response_builder =
                        response_builder.header("x-rari-metadata", encoded_metadata.as_ref());
                    if let Ok(header_value) = encoded_metadata.as_ref().parse() {
                        cache_headers.insert("x-rari-metadata", header_value);
                    }
                }

                if let Some(stale) = request_context.page_stale_time()
                    && state.config.is_production()
                {
                    response_builder = response_builder.header(STALE_TIME_HEADER, stale);
                    cache_headers.insert(STALE_TIME_HEADER, HeaderValue::from(stale));
                }

                let cache_control = state.config.get_cache_control_for_route(path);
                let cache_policy =
                    response::RouteCachePolicy::from_cache_control(cache_control, path);

                let reuses_static_layouts =
                    state.static_layouts.contains_all(&context.reuse_layout_paths);
                if reuses_static_layouts {
                    state.static_layouts.record_render(&route_match.layouts, &request_context);
                }
                let can_cache_navigation = navigation.is_some() && reuses_static_layouts;
                let can_cache_rsc = (!router_state_sensitive || can_cache_navigation)
                    && route_match.not_found.is_none()
                    && should_store_response_cache(&state, &cache_policy, &request_context);
                if can_cache_rsc {
                    let response_cache_tags =
                        merge_page_cache_tags(cache_policy.tags.clone(), &request_context);
                    if cookie_header.is_some() {
                        insert_response_cache_vary_header(&mut cache_headers, cookie_header, false);
                    }
                    if let Some((_, key)) = &navigation
                        && let Some(placeholder) = key.header_value()
                    {
                        cache_headers.insert(NavigationKey::HEADER, placeholder);
                    }
                    let cached_response = response::CachedResponse {
                        body: Bytes::from(flight_protocol.clone()),
                        headers: cache_headers,
                        metadata: response::CacheMetadata {
                            cached_at: Instant::now(),
                            ttl: request_context.limit_page_ttl(cache_policy.ttl),
                            etag: None,
                            tags: response_cache_tags,
                            revalidations: request_context.revalidations_at_start(),
                            started_at_ms: request_context.computed_since().at_ms,
                        },
                        compressed_zstd: None,
                        compressed_br: None,
                        compressed_gzip: None,
                    };

                    state.response_cache.set(cache_key, cached_response).await;
                }

                #[expect(
                    clippy::expect_used,
                    reason = "Response::builder() with valid components never fails"
                )]
                Ok(response_builder
                    .body(match &navigation {
                        Some((id, key)) => Body::from(key.fill(&flight_protocol, *id)),
                        None => Body::from(flight_protocol),
                    })
                    .expect("Valid RSC response"))
            }
        }
        RenderMode::Ssr => {
            let cache_key = response_cache_key(path, query_params_ref, None, cookie_header, origin);

            let client_etag = headers.get("if-none-match").and_then(|v| v.to_str().ok());

            if let Some(cached) = state.response_cache.get(&cache_key).await {
                if let (Some(cached_etag), Some(client_etag)) = (&cached.metadata.etag, client_etag)
                    && cached_etag == client_etag
                {
                    let merged_vary = merge_vary_with_accept(cached.headers.get("vary"));

                    #[expect(
                        clippy::expect_used,
                        reason = "Response::builder() with valid components never fails"
                    )]
                    return Ok(Response::builder()
                        .status(StatusCode::NOT_MODIFIED)
                        .header("etag", cached_etag)
                        .header("vary", merged_vary)
                        .body(Body::empty())
                        .expect("Valid 304 response"));
                }

                let status_code = if route_match.not_found.is_some() {
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::OK
                };

                let merged_vary = merge_vary_with_accept(cached.headers.get("vary"));

                let encoding = cached.encoding_for(accept_encoding);

                let (body_bytes, actual_encoding) =
                    if let Some(pre_compressed) = cached.get_compressed(&encoding) {
                        (pre_compressed.clone(), encoding)
                    } else if matches!(encoding, CompressionEncoding::Identity) {
                        (cached.body.clone(), CompressionEncoding::Identity)
                    } else {
                        let (compressed, actual_enc) =
                            compress_body(cached.body.clone(), encoding).await;
                        if !matches!(actual_enc, CompressionEncoding::Identity) {
                            let mut updated = cached.clone();
                            match actual_enc {
                                CompressionEncoding::Zstd => {
                                    updated.compressed_zstd = Some(compressed.clone());
                                }
                                CompressionEncoding::Brotli => {
                                    updated.compressed_br = Some(compressed.clone());
                                }
                                CompressionEncoding::Gzip => {
                                    updated.compressed_gzip = Some(compressed.clone());
                                }
                                CompressionEncoding::Identity => {}
                            }
                            state.response_cache.update_in_place(&cache_key, updated).await;
                        }
                        (compressed, actual_enc)
                    };

                let mut response_builder = Response::builder()
                    .status(status_code)
                    .header("content-type", "text/html; charset=utf-8")
                    .header("vary", merged_vary)
                    .header("x-cache", "HIT");

                if let Some(encoding_header) = actual_encoding.as_header_value() {
                    response_builder = response_builder.header("content-encoding", encoding_header);
                }

                if let Some(etag) = &cached.metadata.etag {
                    response_builder = response_builder.header("etag", etag);
                }

                for (key, value) in &cached.headers {
                    if key.as_str() != "vary"
                        && key.as_str() != "content-encoding"
                        && key.as_str() != "content-length"
                        && key.as_str() != "content-type"
                        && key.as_str() != "etag"
                    {
                        response_builder = response_builder.header(key, value);
                    }
                }

                #[expect(
                    clippy::expect_used,
                    reason = "Response::builder() with valid components never fails"
                )]
                return Ok(response_builder
                    .body(Body::from(body_bytes))
                    .expect("Valid cached response"));
            }

            let use_streaming = should_use_streaming(&route_match, &state.config);

            if use_streaming {
                let (metadata_tx, metadata_rx) = oneshot::channel();
                let state_meta = state.clone();
                let route_match_meta = route_match.clone();
                let context_meta = context.clone();
                let request_context_meta = Arc::clone(&request_context);
                tokio::spawn(async move {
                    let metadata = collect_page_metadata(
                        &state_meta,
                        &route_match_meta,
                        &context_meta,
                        &request_context_meta,
                    )
                    .await;
                    let _ = metadata_tx.send(metadata);
                });

                let response = Box::pin(render_with_fallback(
                    Arc::new(state.clone()),
                    route_match.clone(),
                    context.clone(),
                    accept_encoding,
                    Arc::clone(&request_context),
                    Some(metadata_rx),
                ))
                .await?;

                if response.status() == StatusCode::OK
                    && let Some(render_mode) = response.headers().get("x-render-mode")
                    && render_mode == "static"
                {
                    let (parts, body) = response.into_parts();
                    let body_bytes = body::to_bytes(body, usize::MAX).await.map_err(|e| {
                        tracing::error!("Failed to read response body for cache: {}", e);
                        error_response::status(&RariError::internal(format!(
                            "Failed to read response body for cache: {e}"
                        )))
                    })?;

                    let cache_control_value =
                        parts.headers.get("cache-control").and_then(|v| v.to_str().ok());

                    let cache_policy = if let Some(cc) = cache_control_value {
                        response::RouteCachePolicy::from_cache_control(cc, path)
                    } else {
                        let mut policy = response::RouteCachePolicy {
                            ttl: state.response_cache.config.memory.default_ttl,
                            ..Default::default()
                        };
                        policy.tags.push(path.to_string());
                        policy
                    };

                    state.static_layouts.record_render(&route_match.layouts, &request_context);
                    if should_store_response_cache(&state, &cache_policy, &request_context) {
                        let response_encoding = parts
                            .headers
                            .get("content-encoding")
                            .and_then(|v| v.to_str().ok())
                            .map(|enc| match enc {
                                "gzip" => CompressionEncoding::Gzip,
                                "br" => CompressionEncoding::Brotli,
                                "zstd" => CompressionEncoding::Zstd,
                                _ => CompressionEncoding::Identity,
                            })
                            .unwrap_or(CompressionEncoding::Identity);

                        let (raw_body, compressed_gzip, compressed_br, compressed_zstd) =
                            if matches!(response_encoding, CompressionEncoding::Identity) {
                                (body_bytes.clone(), None, None, None)
                            } else {
                                let decompressed =
                                    decompress_bytes(&body_bytes, response_encoding).await;
                                match decompressed {
                                    Ok(raw) => {
                                        let compressed_variant = body_bytes.clone();
                                        let (gzip, br, zstd) = match response_encoding {
                                            CompressionEncoding::Gzip => {
                                                (Some(compressed_variant), None, None)
                                            }
                                            CompressionEncoding::Brotli => {
                                                (None, Some(compressed_variant), None)
                                            }
                                            CompressionEncoding::Zstd => {
                                                (None, None, Some(compressed_variant))
                                            }
                                            CompressionEncoding::Identity => (None, None, None),
                                        };
                                        (raw, gzip, br, zstd)
                                    }
                                    Err(_) => (body_bytes.clone(), None, None, None),
                                }
                            };

                        let etag = response::ResponseCache::generate_etag(&raw_body);
                        let mut response_headers = HeaderMap::new();
                        for (key, value) in &parts.headers {
                            if key.as_str() != "content-encoding"
                                && key.as_str() != "content-length"
                            {
                                response_headers.insert(key.clone(), value.clone());
                            }
                        }
                        insert_response_cache_vary_header(
                            &mut response_headers,
                            cookie_header,
                            true,
                        );

                        let merged_tags =
                            merge_page_cache_tags(cache_policy.tags.clone(), &request_context);

                        let cached_response = response::CachedResponse {
                            body: raw_body,
                            headers: response_headers,
                            metadata: response::CacheMetadata {
                                cached_at: Instant::now(),
                                ttl: request_context.limit_page_ttl(cache_policy.ttl),
                                etag: Some(etag.clone()),
                                tags: merged_tags,
                                revalidations: request_context.revalidations_at_start(),
                                started_at_ms: request_context.computed_since().at_ms,
                            },
                            compressed_zstd,
                            compressed_br,
                            compressed_gzip,
                        };

                        state.response_cache.set(cache_key.clone(), cached_response).await;

                        let merged_vary = static_html_vary_header(cookie_header);

                        let mut response_builder = Response::builder().status(parts.status);

                        for (key, value) in &parts.headers {
                            if key.as_str() != "vary" {
                                response_builder = response_builder.header(key, value);
                            }
                        }

                        #[expect(
                            clippy::expect_used,
                            reason = "Response::builder() with valid components never fails"
                        )]
                        return Ok(response_builder
                            .header("etag", etag)
                            .header("vary", merged_vary)
                            .header("x-cache", "MISS")
                            .body(Body::from(body_bytes))
                            .expect("Valid response"));
                    }

                    return Ok(Response::from_parts(parts, Body::from(body_bytes)));
                }

                return Ok(response);
            }

            let metadata =
                collect_page_metadata(&state, &route_match, &context, &request_context).await;
            context.metadata = metadata;

            let render_result = match layout_renderer
                .render_route_with_streaming(
                    &route_match,
                    &context,
                    Some(Arc::clone(&request_context)),
                    false,
                    None,
                )
                .await
            {
                Ok(result) => result,
                Err(e) => {
                    if let Some(app_router) = state.app_router.as_ref()
                        && mark_route_not_found_if_signaled(&e, &mut route_match, app_router)
                    {
                        context.metadata =
                            collect_page_metadata(&state, &route_match, &context, &request_context)
                                .await;
                        match layout_renderer
                            .render_route_with_streaming(
                                &route_match,
                                &context,
                                Some(Arc::clone(&request_context)),
                                false,
                                None,
                            )
                            .await
                        {
                            Ok(result) => result,
                            Err(retry_err) => {
                                tracing::error!(
                                    "Direct HTML rendering failed after not-found retry: {}",
                                    retry_err
                                );
                                return render_fallback_html(
                                    &state,
                                    route_match.not_found.is_some()
                                        || is_rari_page_not_found(&retry_err),
                                )
                                .await;
                            }
                        }
                    } else {
                        tracing::error!(
                            "Direct HTML rendering failed: {}, falling back to shell",
                            e
                        );
                        return render_fallback_html(
                            &state,
                            route_match.not_found.is_some() || is_rari_page_not_found(&e),
                        )
                        .await;
                    }
                }
            };

            let render_result = match render_result {
                RenderResult::Chunked {
                    content_type: ChunkedContentType::Html,
                    shell,
                    closing,
                    chunks,
                } if route_match.not_found.is_none() => {
                    return Ok(render_chunked_response(
                        &Arc::new(state.clone()),
                        &context,
                        ChunkedContentType::Html,
                        shell,
                        closing,
                        chunks,
                        false,
                        accept_encoding,
                    ));
                }
                other => other,
            };

            let cache_control_value = state.config.get_cache_control_for_route(path);
            let cache_policy =
                response::RouteCachePolicy::from_cache_control(cache_control_value, path);
            state.static_layouts.record_render(&route_match.layouts, &request_context);
            let mut for_response_cache =
                should_store_response_cache(&state, &cache_policy, &request_context);
            if route_match.not_found.is_some() {
                for_response_cache = false;
            }

            let (final_html, etag) = match render_result {
                RenderResult::Static(html_content) => {
                    let final_html = inject_assets_into_html(html_content, &state.config).await;
                    schedule_image_prewarm(&state, &final_html);

                    let etag = response::ResponseCache::generate_etag(final_html.as_bytes());

                    (final_html, etag)
                }
                RenderResult::Chunked {
                    content_type: ChunkedContentType::Html,
                    shell,
                    closing,
                    mut chunks,
                } => {
                    let final_html = match drain_chunked_stream(shell, closing, &mut chunks).await {
                        Ok(html) => html,
                        Err(error) => {
                            tracing::error!(
                                "Failed to drain chunked HTML stream for build cache: {error}"
                            );
                            return render_fallback_html(&state, route_match.not_found.is_some())
                                .await;
                        }
                    };
                    schedule_image_prewarm(&state, &final_html);
                    let etag = response::ResponseCache::generate_etag(final_html.as_bytes());
                    (final_html, etag)
                }
                RenderResult::StaticBinary(_bytes) => {
                    tracing::error!("StaticBinary not supported in build mode");
                    return render_fallback_html(&state, route_match.not_found.is_some()).await;
                }
                RenderResult::Chunked { content_type: ChunkedContentType::Flight, .. } => {
                    tracing::error!(
                        "RSC chunked render not supported in build mode HTML rendering"
                    );
                    return render_fallback_html(&state, route_match.not_found.is_some()).await;
                }
            };

            let status_code = if route_match.not_found.is_some() {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::OK
            };

            let mut response_builder = Response::builder()
                .status(status_code)
                .header("content-type", "text/html; charset=utf-8")
                .header("etag", &etag)
                .header("vary", static_html_vary_header(cookie_header))
                .header("x-cache", "MISS");

            let mut response_headers = HeaderMap::new();

            response_builder = response_builder.header("cache-control", cache_control_value);
            if let Ok(header_value) = HeaderValue::from_str(cache_control_value) {
                response_headers.insert(CACHE_CONTROL, header_value);
            }
            insert_response_cache_vary_header(&mut response_headers, cookie_header, true);

            // One refcounted buffer serves the response cache, the fast
            // cache, and the response body, the page was previously cloned
            // in full for the cache and again for the body.
            let final_html = Bytes::from(final_html);
            let encoding = CompressionEncoding::from_accept_encoding(accept_encoding);
            let mut response_body: Option<(Bytes, CompressionEncoding)> = None;

            if for_response_cache {
                let response_cache_tags =
                    merge_page_cache_tags(cache_policy.tags.clone(), &request_context);
                let body_bytes = final_html.clone();

                let (compressed_gzip, compressed_zstd, compressed_br) =
                    compress_all_encodings(body_bytes.clone(), CompressionProfile::PerRequest)
                        .await;

                let for_client = match encoding {
                    CompressionEncoding::Gzip => compressed_gzip.as_ref(),
                    CompressionEncoding::Zstd => compressed_zstd.as_ref(),
                    CompressionEncoding::Brotli => compressed_br.as_ref(),
                    CompressionEncoding::Identity => None,
                };
                response_body = Some(match for_client {
                    Some(bytes) => (bytes.clone(), encoding),
                    None => (body_bytes.clone(), CompressionEncoding::Identity),
                });

                if can_use_static_fast_cache(cookie_header) {
                    response::insert_static_fast_cache(
                        &state.static_fast_cache,
                        &fast_key,
                        Arc::new(response::PrebuiltResponse {
                            identity: body_bytes.clone(),
                            gzip: compressed_gzip.clone(),
                            br: compressed_br.clone(),
                            zstd: compressed_zstd.clone(),
                            etag: etag.clone(),
                            content_type: "text/html; charset=utf-8".to_string(),
                            cache_control: cache_control_value.to_string(),
                            is_not_found: route_match.not_found.is_some(),
                            cached_at: Instant::now(),
                            tags: response_cache_tags.clone(),
                            revalidations: request_context.revalidations_at_start(),
                            started_at_ms: request_context.computed_since().at_ms,
                            route: None,
                            max_age: request_context.page_max_age(),
                        }),
                        state.response_cache.config.memory.max_entries,
                    );
                }

                let cached_response = response::CachedResponse {
                    body: body_bytes,
                    headers: response_headers,
                    metadata: response::CacheMetadata {
                        cached_at: Instant::now(),
                        ttl: request_context.limit_page_ttl(cache_policy.ttl),
                        etag: Some(etag.clone()),
                        tags: response_cache_tags,
                        revalidations: request_context.revalidations_at_start(),
                        started_at_ms: request_context.computed_since().at_ms,
                    },
                    compressed_zstd,
                    compressed_br,
                    compressed_gzip,
                };

                state.response_cache.set(cache_key, cached_response).await;
            }

            {
                let (body_bytes, actual_encoding) = match response_body {
                    Some(prepared) => prepared,
                    None => compress_body(final_html, encoding).await,
                };

                if let Some(encoding_header) = actual_encoding.as_header_value() {
                    response_builder = response_builder.header("content-encoding", encoding_header);
                }

                #[expect(
                    clippy::expect_used,
                    reason = "Response::builder() with valid components never fails"
                )]
                Ok(response_builder.body(Body::from(body_bytes)).expect("Valid HTML response"))
            }
        }
    }
}
