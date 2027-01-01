#![expect(clippy::too_many_lines)]

use std::{env, io::Error, string::String, sync::Arc, time::Instant};

use axum::{
    body::Body,
    http::{HeaderValue, StatusCode},
    response::Response,
};
use bytes::Bytes;
use tokio::{
    fs,
    sync::{
        mpsc::{Receiver, error::TryRecvError},
        oneshot,
    },
    time::{self, Duration},
};

use super::cache::{rsc_vary_header, static_html_vary_header};
use crate::{
    error::RariError,
    rendering::{
        html_shell::HtmlShell,
        layout::{
            ChunkedContentType, LayoutRenderContext, LayoutRenderer, OpenGraphImage,
            OpenGraphImageDescriptor, OpenGraphMetadata, PageMetadata, RenderResult,
            TwitterMetadata, is_rari_page_not_found, route_exports, sort_flight_protocol,
        },
    },
    server::{
        ServerState,
        compression::{CompressionEncoding, compress_stream},
        config::Config,
        document::{metadata::parse_page_metadata, utils::inject_assets_into_html},
        error_response,
        host::utils::http::merge_vary_with_accept,
        image::schedule_image_prewarm,
        middleware::request_context::RequestContext,
        routing::{
            app_icons::inject_app_icons_into_metadata,
            app_router::{AppRouteMatch, AppRouter, NotFoundEntry},
        },
    },
    utils::path_to_file_url,
};

pub fn should_use_streaming(route_match: &AppRouteMatch, config: &Config) -> bool {
    if route_match.not_found.is_some() {
        return false;
    }
    config.loading.enabled && route_match.loading.is_some()
}

pub fn mark_route_not_found_if_signaled(
    err: &RariError,
    route_match: &mut AppRouteMatch,
    app_router: &AppRouter,
) -> bool {
    if route_match.not_found.is_some() || !is_rari_page_not_found(err) {
        return false;
    }
    if let Some(entry) = resolve_not_found_entry(app_router, route_match) {
        route_match.not_found = Some(entry);
        true
    } else {
        false
    }
}

pub fn resolve_not_found_entry(
    app_router: &AppRouter,
    route_match: &AppRouteMatch,
) -> Option<NotFoundEntry> {
    app_router
        .find_not_found_for_route(&route_match.route)
        .or_else(|| app_router.find_not_found(&route_match.pathname))
}

async fn collect_metadata_from_runtime(
    state: &ServerState,
    route_match: &AppRouteMatch,
    context: &LayoutRenderContext,
    request_context: &Arc<RequestContext>,
    page_source_path: &str,
    cache_key: Option<String>,
) -> Option<Result<serde_json::Value, RariError>> {
    let mut lookup_failed = false;
    let mut layout_paths = Vec::with_capacity(route_match.layouts.len());
    for layout in &route_match.layouts {
        match route_exports::built_module_path(&layout.file_path).await {
            Ok(Some(file_path)) => layout_paths.push(path_to_file_url(&file_path)),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(layout = %layout.file_path, %error, "could not check built layout");
                lookup_failed = true;
            }
        }
    }
    let cache_key = cache_key.filter(|_| !lookup_failed);

    let page_file_path = match route_exports::built_module_path(page_source_path).await {
        Ok(Some(path)) => path,
        Ok(None) => {
            tracing::debug!("No built module for {page_source_path}; skipping metadata collection");
            return None;
        }
        Err(error) => {
            tracing::warn!(page = %page_source_path, %error, "could not check built page");
            return None;
        }
    };

    let runtime = Arc::clone(state.pipelines.runtime());

    let collected = runtime
        .collect_request_metadata(
            Arc::clone(request_context),
            layout_paths,
            path_to_file_url(&page_file_path),
            context.params.clone(),
            context.search_params.clone(),
        )
        .await;

    Some(collected.map(|collected| {
        if collected.cacheable
            && let Some(key) = cache_key
        {
            route_exports::remember_metadata(key, collected.metadata.clone());
        }
        collected.metadata
    }))
}

pub async fn collect_page_metadata(
    state: &ServerState,
    route_match: &AppRouteMatch,
    context: &LayoutRenderContext,
    request_context: &Arc<RequestContext>,
) -> Option<PageMetadata> {
    let page_source_path = route_match
        .not_found
        .as_ref()
        .map(|entry| entry.file_path.as_str())
        .unwrap_or(route_match.route.file_path.as_str());

    // Production only: a dev server reloads modules, which can change exports.
    let cache_key = state.config.is_production().then(|| {
        route_exports::metadata_key(
            route_match.layouts.iter().map(|layout| layout.file_path.as_str()),
            page_source_path,
        )
    });

    let metadata_result = match cache_key.as_deref().and_then(route_exports::cached_metadata) {
        Some(metadata) => Ok(metadata),
        None => {
            collect_metadata_from_runtime(
                state,
                route_match,
                context,
                request_context,
                page_source_path,
                cache_key,
            )
            .await?
        }
    };

    match metadata_result {
        Ok(metadata_value) => {
            let mut metadata = parse_page_metadata(metadata_value);
            inject_og_image_into_metadata(state, &route_match.pathname, &mut metadata, context)
                .await;
            inject_app_icons_into_metadata(
                &state.app_icons,
                &route_match.route.path,
                &mut metadata,
            );
            Some(metadata)
        }
        Err(e) => {
            tracing::error!("Failed to collect metadata from runtime: {}", e);
            None
        }
    }
}

async fn inject_og_image_into_metadata(
    state: &ServerState,
    route_path: &str,
    metadata: &mut PageMetadata,
    context: &LayoutRenderContext,
) {
    let Some(base_url) = get_base_url_from_context(context, &state.config) else {
        return;
    };
    let current_url = format!("{base_url}{route_path}");

    if let Some(ref mut og) = metadata.open_graph {
        if og.url.is_none() {
            og.url = Some(current_url.clone());
        }
    } else {
        metadata.open_graph = Some(OpenGraphMetadata {
            title: None,
            description: None,
            url: Some(current_url.clone()),
            site_name: None,
            images: None,
            og_type: None,
            locale: None,
        });
    }

    if let Some(og_generator) = &state.og_generator
        && let Some(og_entry) = og_generator.find_og_image_for_route(route_path).await
    {
        let og_image_url = og_generator.image_url(&base_url, route_path);

        let og_image = if og_entry.width.is_some() || og_entry.height.is_some() {
            OpenGraphImage::Detailed(OpenGraphImageDescriptor {
                url: og_image_url.clone(),
                width: og_entry.width,
                height: og_entry.height,
                alt: None,
            })
        } else {
            OpenGraphImage::Simple(og_image_url.clone())
        };

        if let Some(ref mut og) = metadata.open_graph {
            if og.images.is_none() {
                og.images = Some(vec![og_image]);
            } else if let Some(ref mut images) = og.images {
                images.insert(0, og_image);
            }
        }

        if let Some(ref mut twitter) = metadata.twitter {
            if twitter.card.is_none() {
                twitter.card = Some("summary_large_image".to_string());
            }
            if twitter.images.is_none() {
                twitter.images = Some(vec![og_image_url]);
            } else if let Some(ref mut images) = twitter.images {
                images.insert(0, og_image_url);
            }
        } else {
            metadata.twitter = Some(TwitterMetadata {
                card: Some("summary_large_image".to_string()),
                site: None,
                creator: None,
                title: None,
                description: None,
                images: Some(vec![og_image_url]),
            });
        }
    }
}

fn get_base_url_from_context(context: &LayoutRenderContext, config: &Config) -> Option<String> {
    config.base_url(|name| context.headers.get(name).map(String::as_str))
}

fn layout_cookie_header(context: &LayoutRenderContext) -> Option<&str> {
    context.headers.get("cookie").map(String::as_str).filter(|value| !value.is_empty())
}

pub async fn render_with_fallback(
    state: Arc<ServerState>,
    route_match: AppRouteMatch,
    context: LayoutRenderContext,
    accept_encoding: Option<&str>,
    request_context: Arc<RequestContext>,
    metadata_rx: Option<oneshot::Receiver<Option<PageMetadata>>>,
) -> Result<Response, StatusCode> {
    let layout_renderer = LayoutRenderer::with_shared_cache(
        Arc::clone(&state.pipelines),
        Arc::clone(&state.layout_html_cache),
    );

    match render_streaming_with_layout(
        Arc::clone(&state),
        route_match.clone(),
        context.clone(),
        &layout_renderer,
        accept_encoding,
        Arc::clone(&request_context),
        metadata_rx,
    )
    .await
    {
        Ok(response) => Ok(response),
        Err(e) => {
            tracing::error!("Streaming render failed, falling back to synchronous: {}", e);
            let mut context = context;
            if context.metadata.is_none() {
                context.metadata =
                    collect_page_metadata(&state, &route_match, &context, &request_context).await;
            }
            render_synchronous(state, route_match, context, accept_encoding, request_context).await
        }
    }
}

pub async fn render_rsc_navigation_streaming(
    state: Arc<ServerState>,
    mut route_match: AppRouteMatch,
    mut context: LayoutRenderContext,
    accept_encoding: Option<&str>,
    request_context: Arc<RequestContext>,
) -> Result<Response, StatusCode> {
    let layout_renderer = LayoutRenderer::with_shared_cache(
        Arc::clone(&state.pipelines),
        Arc::clone(&state.layout_html_cache),
    );

    let render_result = match layout_renderer
        .render_route_with_streaming(
            &route_match,
            &context,
            Some(Arc::clone(&request_context)),
            true,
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
                    collect_page_metadata(&state, &route_match, &context, &request_context).await;
                match layout_renderer
                    .render_route_with_streaming(
                        &route_match,
                        &context,
                        Some(Arc::clone(&request_context)),
                        true,
                        None,
                    )
                    .await
                {
                    Ok(result) => result,
                    Err(retry_err) => {
                        tracing::error!(
                            "Failed to render RSC navigation for streaming '{}': {}",
                            route_match.route.path,
                            retry_err
                        );
                        return Err(error_response::status(&retry_err));
                    }
                }
            } else {
                tracing::error!(
                    "Failed to render RSC navigation for streaming '{}': {}",
                    route_match.route.path,
                    e
                );
                return Err(error_response::status(&e));
            }
        }
    };

    let is_not_found = route_match.not_found.is_some();

    match render_result {
        RenderResult::Chunked {
            content_type: ChunkedContentType::Flight,
            shell,
            closing,
            chunks,
        } => Ok(render_chunked_response(
            &state,
            &context,
            ChunkedContentType::Flight,
            shell,
            closing,
            chunks,
            is_not_found,
            accept_encoding,
        )),
        RenderResult::Chunked { content_type: ChunkedContentType::Html, .. } => {
            tracing::error!("HTML chunked render not supported in RSC-only mode");
            Err(error_response::status(&RariError::internal(
                "HTML chunked render not supported in RSC-only mode",
            )))
        }
        RenderResult::Static(flight_protocol) => {
            let status_code = if is_not_found { StatusCode::NOT_FOUND } else { StatusCode::OK };

            let sorted_flight_protocol = sort_flight_protocol(&flight_protocol);

            let final_payload = if sorted_flight_protocol.ends_with('\n') {
                sorted_flight_protocol
            } else {
                format!("{sorted_flight_protocol}\n")
            };

            let router_state_sensitive =
                context.template_navigation_id.is_some() || !context.reuse_layout_paths.is_empty();
            let vary = rsc_vary_header(layout_cookie_header(&context), router_state_sensitive);

            let mut response_builder = Response::builder()
                .status(status_code)
                .header("content-type", "text/x-component")
                .header("vary", vary);

            if let Some(ref metadata) = context.metadata
                && let Ok(metadata_json) = serde_json::to_string(metadata)
            {
                let encoded_metadata = urlencoding::encode(&metadata_json);
                response_builder =
                    response_builder.header("x-rari-metadata", encoded_metadata.as_ref());
            }

            #[expect(
                clippy::expect_used,
                reason = "Response::builder() with valid components never fails"
            )]
            Ok(response_builder.body(Body::from(final_payload)).expect("Valid RSC response"))
        }
        RenderResult::StaticBinary(binary_payload) => {
            let status_code = if is_not_found { StatusCode::NOT_FOUND } else { StatusCode::OK };

            let router_state_sensitive =
                context.template_navigation_id.is_some() || !context.reuse_layout_paths.is_empty();
            let vary = rsc_vary_header(layout_cookie_header(&context), router_state_sensitive);

            let mut response_builder = Response::builder()
                .status(status_code)
                .header("content-type", "text/x-component")
                .header("vary", vary);

            if let Some(ref metadata) = context.metadata
                && let Ok(metadata_json) = serde_json::to_string(metadata)
            {
                let encoded_metadata = urlencoding::encode(&metadata_json);
                response_builder =
                    response_builder.header("x-rari-metadata", encoded_metadata.as_ref());
            }

            #[expect(
                clippy::expect_used,
                reason = "Response::builder() with valid components never fails"
            )]
            Ok(response_builder.body(Body::from(binary_payload)).expect("Valid RSC response"))
        }
    }
}

#[expect(clippy::too_many_arguments)]
pub(super) fn render_chunked_response(
    state: &Arc<ServerState>,
    context: &LayoutRenderContext,
    content_type: ChunkedContentType,
    shell: Bytes,
    closing: Bytes,
    mut chunks: Receiver<Result<Vec<u8>, RariError>>,
    is_not_found: bool,
    accept_encoding: Option<&str>,
) -> http::Response<Body> {
    let stall_timeout = Duration::from_millis(chunked_stream_stall_timeout_ms());

    let byte_stream = async_stream::stream! {
        match content_type {
            ChunkedContentType::Html => {
                // After Suspense starts resolving, a large HTML chunk is often
                // followed within ~1ms by the final flight/complete tail on the
                // isolate thread. Wait only after large chunks so we don't tax
                // every small endgame write.
                const ENDGAME_AFTER: Duration = Duration::from_millis(800);
                const ENDGAME_WAIT: Duration = Duration::from_micros(500);
                const ENDGAME_LARGE_MIN: usize = 1024;

                let t0 = Instant::now();
                let mut finished = false;

                yield Ok::<_, Error>(shell);

                while !finished {
                    match time::timeout(stall_timeout, chunks.recv()).await {
                        Ok(Some(Ok(chunk_bytes))) => {
                            if chunk_bytes.is_empty() {
                                continue;
                            }
                            let mut buf = chunk_bytes;
                            let mut stream_error: Option<RariError> = None;

                            loop {
                                match chunks.try_recv() {
                                    Ok(Ok(more)) => {
                                        if !more.is_empty() {
                                            buf.extend_from_slice(&more);
                                        }
                                    }
                                    Ok(Err(e)) => {
                                        stream_error = Some(e);
                                        finished = true;
                                        break;
                                    }
                                    Err(TryRecvError::Empty) => break,
                                    Err(TryRecvError::Disconnected) => {
                                        finished = true;
                                        break;
                                    }
                                }
                            }

                            if !finished
                                && stream_error.is_none()
                                && t0.elapsed() >= ENDGAME_AFTER
                                && buf.len() >= ENDGAME_LARGE_MIN
                            {
                                match time::timeout(ENDGAME_WAIT, chunks.recv()).await {
                                    Ok(Some(Ok(more))) => {
                                        if !more.is_empty() {
                                            buf.extend_from_slice(&more);
                                        }
                                        loop {
                                            match chunks.try_recv() {
                                                Ok(Ok(more)) => {
                                                    if !more.is_empty() {
                                                        buf.extend_from_slice(&more);
                                                    }
                                                }
                                                Ok(Err(e)) => {
                                                    stream_error = Some(e);
                                                    finished = true;
                                                    break;
                                                }
                                                Err(TryRecvError::Empty) => break,
                                                Err(TryRecvError::Disconnected) => {
                                                    finished = true;
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                    Ok(Some(Err(e))) => {
                                        stream_error = Some(e);
                                        finished = true;
                                    }
                                    Ok(None) => {
                                        finished = true;
                                    }
                                    Err(_) => {}
                                }
                            }

                            yield Ok(Bytes::from(buf));

                            if let Some(e) = stream_error {
                                tracing::error!("Error in chunked HTML stream: {}", e);
                                yield Err(Error::other(e.to_string()));
                            }
                        }
                        Ok(Some(Err(e))) => {
                            tracing::error!("Error in chunked HTML stream: {}", e);
                            yield Err(Error::other(e.to_string()));
                            finished = true;
                        }
                        Ok(None) => {
                            finished = true;
                        }
                        Err(_) => {
                            tracing::error!(
                                "Chunked HTML stream stalled: no chunk received within {} ms",
                                stall_timeout.as_millis()
                            );
                            yield Ok(chunked_stream_error_chunk(
                                "Stream timed out waiting for content",
                            ));
                            finished = true;
                        }
                    }
                }

                if !closing.is_empty() {
                    yield Ok(closing);
                }
            }
            ChunkedContentType::Flight => {
                loop {
                    match time::timeout(stall_timeout, chunks.recv()).await {
                        Ok(Some(Ok(chunk_bytes))) => {
                            if chunk_bytes.is_empty() {
                                continue;
                            }
                            let data = String::from_utf8_lossy(&chunk_bytes);
                            if data.trim() == "STREAM_COMPLETE" {
                                continue;
                            }
                            yield Ok(Bytes::from(chunk_bytes));
                        }
                        Ok(Some(Err(e))) => {
                            tracing::error!("Error in chunked RSC stream: {}", e);
                            yield Err(Error::other(e.to_string()));
                            break;
                        }
                        Ok(None) => break,
                        Err(_) => {
                            tracing::error!(
                                "Chunked RSC stream stalled: no chunk received within {} ms",
                                stall_timeout.as_millis()
                            );
                            yield Err(Error::other("RSC stream timed out waiting for content"));
                            break;
                        }
                    }
                }
            }
        }
    };

    let encoding = CompressionEncoding::from_accept_encoding(accept_encoding);
    let compressed_stream = compress_stream(byte_stream, encoding);
    let cookie_header = layout_cookie_header(context);
    let vary = match content_type {
        ChunkedContentType::Flight => {
            let router_state_sensitive =
                context.template_navigation_id.is_some() || !context.reuse_layout_paths.is_empty();
            let vary = rsc_vary_header(cookie_header, router_state_sensitive);
            merge_vary_with_accept(
                HeaderValue::from_str(&format!("{vary}, Accept-Encoding")).ok().as_ref(),
            )
        }
        ChunkedContentType::Html => static_html_vary_header(cookie_header),
    };

    let status_code = if is_not_found { StatusCode::NOT_FOUND } else { StatusCode::OK };
    let cache_control = state.config.get_cache_control_for_route(&context.pathname);

    let mut response_builder = Response::builder()
        .status(status_code)
        .header("transfer-encoding", "chunked")
        .header("x-render-mode", "streaming")
        .header("cache-control", cache_control)
        .header("vary", vary)
        .header("x-content-type-options", "nosniff");

    match content_type {
        ChunkedContentType::Html => {
            response_builder = response_builder.header("content-type", "text/html; charset=utf-8");
        }
        ChunkedContentType::Flight => {
            response_builder = response_builder.header("content-type", "text/x-component");

            if let Some(ref metadata) = context.metadata
                && let Ok(metadata_json) = serde_json::to_string(metadata)
            {
                let encoded_metadata = urlencoding::encode(&metadata_json);
                response_builder =
                    response_builder.header("x-rari-metadata", encoded_metadata.as_ref());
            }
        }
    }

    if let Some(encoding_header) = encoding.as_header_value() {
        response_builder = response_builder.header("content-encoding", encoding_header);
    }

    let body = Body::from_stream(compressed_stream);
    #[expect(clippy::expect_used, reason = "Response::builder() with valid components never fails")]
    response_builder.body(body).expect("Valid chunked response")
}

fn chunked_stream_stall_timeout_ms() -> u64 {
    env::var("RARI_STREAMING_STALL_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(60_000)
}

fn chunked_stream_error_chunk(message: &str) -> Bytes {
    let escaped = message
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;");
    Bytes::from(format!(
        r#"<div class="rari-error" style="color: red; border: 1px solid red; padding: 10px; border-radius: 4px; background-color: #fff5f5;"><strong>Error loading content: </strong>{escaped}</div>"#
    ))
}

pub async fn render_synchronous(
    state: Arc<ServerState>,
    mut route_match: AppRouteMatch,
    mut context: LayoutRenderContext,
    accept_encoding: Option<&str>,
    request_context: Arc<RequestContext>,
) -> Result<Response, StatusCode> {
    let layout_renderer = LayoutRenderer::with_shared_cache(
        Arc::clone(&state.pipelines),
        Arc::clone(&state.layout_html_cache),
    );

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
                    collect_page_metadata(&state, &route_match, &context, &request_context).await;
                match layout_renderer
                    .render_route_with_streaming(
                        &route_match,
                        &context,
                        Some(request_context),
                        false,
                        None,
                    )
                    .await
                {
                    Ok(result) => result,
                    Err(retry_err) => {
                        tracing::error!(
                            "Failed to render route '{}': {}",
                            route_match.route.path,
                            retry_err
                        );
                        if is_rari_page_not_found(&retry_err) {
                            return render_fallback_html(&state, true).await;
                        }
                        return Err(error_response::status(&retry_err));
                    }
                }
            } else {
                tracing::error!("Failed to render route '{}': {}", route_match.route.path, e);
                return render_fallback_html(
                    &state,
                    route_match.not_found.is_some() || is_rari_page_not_found(&e),
                )
                .await;
            }
        }
    };

    let is_not_found = route_match.not_found.is_some();

    match render_result {
        RenderResult::Static(html_content) => {
            let final_html = inject_assets_into_html(html_content, &state.config).await;
            schedule_image_prewarm(&state, &final_html);

            let status_code = if is_not_found { StatusCode::NOT_FOUND } else { StatusCode::OK };
            let cache_control = state.config.get_cache_control_for_route(&context.pathname);

            #[expect(
                clippy::expect_used,
                reason = "Response::builder() with valid components never fails"
            )]
            Ok(Response::builder()
                .status(status_code)
                .header("content-type", "text/html; charset=utf-8")
                .header("x-render-mode", "synchronous")
                .header("cache-control", cache_control)
                .header("vary", "Accept")
                .body(Body::from(final_html))
                .expect("Valid HTML response"))
        }
        RenderResult::Chunked {
            content_type: ChunkedContentType::Html,
            shell,
            closing,
            chunks,
        } => Ok(render_chunked_response(
            &state,
            &context,
            ChunkedContentType::Html,
            shell,
            closing,
            chunks,
            is_not_found,
            accept_encoding,
        )),
        RenderResult::StaticBinary(bytes) => {
            let html_content = String::from_utf8_lossy(&bytes).into_owned();
            let status_code = if is_not_found { StatusCode::NOT_FOUND } else { StatusCode::OK };
            #[expect(
                clippy::expect_used,
                reason = "Response::builder() with valid components never fails"
            )]
            Ok(Response::builder()
                .status(status_code)
                .header("content-type", "text/html; charset=utf-8")
                .header("vary", "Accept")
                .body(Body::from(html_content))
                .expect("Valid response"))
        }
        RenderResult::Chunked { content_type: ChunkedContentType::Flight, .. } => {
            tracing::error!("RSC chunked render not supported in HTML synchronous mode");
            Err(error_response::status(&RariError::internal(
                "RSC chunked render not supported in HTML synchronous mode",
            )))
        }
    }
}

pub async fn render_streaming_with_layout(
    state: Arc<ServerState>,
    route_match: AppRouteMatch,
    context: LayoutRenderContext,
    layout_renderer: &LayoutRenderer,
    accept_encoding: Option<&str>,
    request_context: Arc<RequestContext>,
    metadata_rx: Option<oneshot::Receiver<Option<PageMetadata>>>,
) -> Result<Response, StatusCode> {
    let layout_count = route_match.layouts.len();
    let is_not_found = route_match.not_found.is_some();

    let render_result = match layout_renderer
        .render_route_with_streaming(
            &route_match,
            &context,
            Some(Arc::clone(&request_context)),
            false,
            metadata_rx,
        )
        .await
    {
        Ok(result) => result,
        Err(e) => {
            tracing::error!(
                "Failed to render route for streaming '{}': {}",
                route_match.route.path,
                e
            );
            tracing::error!(
                "Route rendering failure context - Route: {}, Page component: {}, Layout count: {}",
                route_match.route.path,
                route_match.route.file_path,
                layout_count
            );

            for (idx, layout) in route_match.layouts.iter().enumerate() {
                tracing::error!(
                    "  Layout {}: {} (is_root: {})",
                    idx,
                    layout.file_path,
                    layout.is_root
                );
            }

            let mut context = context;
            if context.metadata.is_none() {
                context.metadata =
                    collect_page_metadata(&state, &route_match, &context, &request_context).await;
            }

            return render_synchronous(
                state,
                route_match,
                context,
                accept_encoding,
                request_context,
            )
            .await;
        }
    };

    match render_result {
        RenderResult::Chunked {
            content_type: ChunkedContentType::Html,
            shell,
            closing,
            chunks,
        } => Ok(render_chunked_response(
            &state,
            &context,
            ChunkedContentType::Html,
            shell,
            closing,
            chunks,
            is_not_found,
            accept_encoding,
        )),
        RenderResult::Static(html) => {
            use crate::server::compression::compress_body;

            let final_html = inject_assets_into_html(html, &state.config).await;
            schedule_image_prewarm(&state, &final_html);

            let status_code = if is_not_found { StatusCode::NOT_FOUND } else { StatusCode::OK };
            let cache_control = state.config.get_cache_control_for_route(&context.pathname);

            let encoding = CompressionEncoding::from_accept_encoding(accept_encoding);
            let (body_bytes, actual_encoding) =
                compress_body(Bytes::from(final_html), encoding).await;

            let mut response_builder = Response::builder()
                .status(status_code)
                .header("content-type", "text/html; charset=utf-8")
                .header("x-render-mode", "static")
                .header("cache-control", cache_control)
                .header("vary", "Accept, Accept-Encoding");

            if let Some(encoding_header) = actual_encoding.as_header_value() {
                response_builder = response_builder.header("content-encoding", encoding_header);
            }

            #[expect(
                clippy::expect_used,
                reason = "Response::builder() with valid components never fails"
            )]
            Ok(response_builder.body(Body::from(body_bytes)).expect("Valid HTML response"))
        }
        RenderResult::StaticBinary(_) => Err(error_response::status(&RariError::internal(
            "Binary render result not supported in HTML streaming mode",
        ))),
        RenderResult::Chunked { content_type: ChunkedContentType::Flight, .. } => {
            tracing::error!("RSC chunked render not supported in HTML streaming mode");
            Err(error_response::status(&RariError::internal(
                "RSC chunked render not supported in HTML streaming mode",
            )))
        }
    }
}

fn fallback_html_response(html: Bytes, is_not_found: bool) -> Response {
    let status_code = if is_not_found { StatusCode::NOT_FOUND } else { StatusCode::OK };
    #[expect(clippy::expect_used, reason = "Response::builder() with valid components never fails")]
    Response::builder()
        .status(status_code)
        .header("content-type", "text/html; charset=utf-8")
        .header("vary", "Accept")
        .body(Body::from(html))
        .expect("Valid HTML response")
}

fn emergency_fallback_shell(client_head: &str) -> String {
    format!(
        r#"<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
{client_head}</head>
<body></body>
</html>"#
    )
}

pub async fn render_fallback_html(
    state: &ServerState,
    is_not_found: bool,
) -> Result<Response, StatusCode> {
    if state.config.is_production()
        && let Some(html) = state.html_cache.get()
    {
        return Ok(fallback_html_response(html, is_not_found));
    }

    let vite_port = state.config.vite.port;
    let cache_generation = state.html_cache.generation();
    let client_head = if state.config.is_development() {
        HtmlShell::generate_dev_client_head(&state.config.vite.host, vite_port)
    } else {
        fs::read_to_string(state.config.public_dir().join("rari-client-head.html"))
            .await
            .unwrap_or_default()
    };

    let body = Bytes::from(emergency_fallback_shell(&client_head));
    if state.config.is_production() {
        state.html_cache.set_if_generation(body.clone(), cache_generation);
    }

    Ok(fallback_html_response(body, is_not_found))
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{
        fs, path, process,
        time::{SystemTime, UNIX_EPOCH},
    };

    use async_compression::tokio::bufread::{BrotliDecoder, GzipDecoder, ZstdDecoder};
    use axum::body::to_bytes;
    use futures::StreamExt;
    use rustc_hash::FxHashMap;
    use tokio::{
        io::{AsyncRead, AsyncReadExt},
        sync::mpsc,
    };

    use super::*;
    use crate::server::{FallbackHtmlCache, config::Mode, routing::app::cache::decompress_bytes};

    #[test]
    fn test_og_base_url_prefers_configured_origin() {
        let mut config = Config::new(Mode::Production);
        config.server.origin = Some("https://rari.build/".to_string());

        let mut context = empty_layout_context();
        context.headers.insert("host".to_string(), "localhost".to_string());

        assert_eq!(
            get_base_url_from_context(&context, &config).as_deref(),
            Some("https://rari.build")
        );
    }

    #[test]
    fn test_og_base_url_uses_host_when_origin_unset() {
        let config = Config::new(Mode::Production);
        let mut context = empty_layout_context();
        context.headers.insert("host".to_string(), "rari.build".to_string());

        assert_eq!(
            get_base_url_from_context(&context, &config).as_deref(),
            Some("https://rari.build")
        );
    }

    #[test]
    fn test_og_base_url_none_without_host_or_origin() {
        let config = Config::new(Mode::Production);
        assert_eq!(get_base_url_from_context(&empty_layout_context(), &config), None);
    }

    #[test]
    fn test_fallback_html_response_status_from_is_not_found() {
        let body = Bytes::from("<html>fallback</html>");

        let ok = fallback_html_response(body.clone(), false);
        assert_eq!(ok.status(), StatusCode::OK);

        let not_found = fallback_html_response(body, true);
        assert_eq!(not_found.status(), StatusCode::NOT_FOUND);
    }

    fn production_state_with_html_cache(
        html_cache: FallbackHtmlCache,
        public_dir: path::PathBuf,
    ) -> ServerState {
        let mut config = Config::new(Mode::Production);
        config.static_files.prod_public_dir = public_dir;
        ServerState { html_cache, ..ServerState::for_tests(config) }
    }

    #[tokio::test]
    async fn test_render_fallback_html_cache_hit_returns_not_found() {
        let public_dir = env::temp_dir().join(format!(
            "rari-fallback-html-{}-{}",
            process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).expect("time").as_nanos()
        ));
        fs::create_dir_all(&public_dir).expect("temp public dir");
        fs::write(public_dir.join("rari-client-head.html"), "<!-- client -->")
            .expect("rari-client-head.html");

        let html_cache = FallbackHtmlCache::default();
        html_cache.set(Bytes::from("<html>cached</html>"));

        let state = production_state_with_html_cache(html_cache, public_dir.clone());
        let response = render_fallback_html(&state, true).await.expect("cache hit response");
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        let _ = fs::remove_dir_all(public_dir);
    }

    async fn decoded_prefix(data: &[u8], encoding: CompressionEncoding, length: usize) -> Vec<u8> {
        let mut decoder: Box<dyn AsyncRead + Unpin + '_> = match encoding {
            CompressionEncoding::Zstd => Box::new(ZstdDecoder::new(data)),
            CompressionEncoding::Brotli => Box::new(BrotliDecoder::new(data)),
            CompressionEncoding::Gzip => Box::new(GzipDecoder::new(data)),
            CompressionEncoding::Identity => Box::new(data),
        };
        let mut prefix = vec![0; length];
        decoder.read_exact(&mut prefix).await.expect("first bytes must decode on their own");
        prefix
    }

    fn chunked_html_response(
        accept_encoding: Option<&str>,
    ) -> (http::Response<Body>, mpsc::Sender<Result<Vec<u8>, RariError>>) {
        chunked_response(ChunkedContentType::Html, accept_encoding)
    }

    fn chunked_response(
        content_type: ChunkedContentType,
        accept_encoding: Option<&str>,
    ) -> (http::Response<Body>, mpsc::Sender<Result<Vec<u8>, RariError>>) {
        let state = Arc::new(ServerState::for_tests(Config::new(Mode::Production)));
        let (sender, chunks) = mpsc::channel(4);
        let response = render_chunked_response(
            &state,
            &empty_layout_context(),
            content_type,
            Bytes::from_static(b"<!DOCTYPE html>"),
            Bytes::from_static(b"</html>"),
            chunks,
            false,
            accept_encoding,
        );
        (response, sender)
    }

    #[tokio::test]
    async fn test_streamed_html_is_compressed_without_holding_back_the_shell() {
        for (accept, encoding) in [
            ("gzip, deflate, br, zstd", CompressionEncoding::Zstd),
            ("gzip, br", CompressionEncoding::Brotli),
            ("gzip", CompressionEncoding::Gzip),
        ] {
            let (response, sender) = chunked_html_response(Some(accept));
            assert_eq!(
                response.headers().get("content-encoding").and_then(|v| v.to_str().ok()),
                encoding.as_header_value()
            );
            let vary = response.headers().get("vary").and_then(|v| v.to_str().ok());
            assert!(vary.is_some_and(|v| v.contains("Accept-Encoding")), "{vary:?}");

            let mut body = response.into_body().into_data_stream();
            let shell = time::timeout(Duration::from_secs(5), body.next())
                .await
                .expect("shell must arrive before the page renders")
                .expect("shell chunk")
                .expect("shell bytes");
            assert_eq!(decoded_prefix(&shell, encoding, 15).await, b"<!DOCTYPE html>");

            sender.send(Ok(b"<main>late</main>".to_vec())).await.expect("send page");
            drop(sender);

            let mut received = shell.to_vec();
            while let Some(chunk) = body.next().await {
                received.extend_from_slice(&chunk.expect("page bytes"));
            }
            let html = decompress_bytes(&received.into(), encoding).await.expect("valid stream");
            assert_eq!(html, Bytes::from_static(b"<!DOCTYPE html><main>late</main></html>"));
        }
    }

    #[tokio::test]
    async fn test_streamed_navigations_vary_by_encoding() {
        for accept in [Some("br"), None] {
            let (response, _sender) = chunked_response(ChunkedContentType::Flight, accept);
            let vary = response.headers().get("vary").and_then(|v| v.to_str().ok());
            assert_eq!(vary, Some("Accept, Accept-Encoding"), "{accept:?}");
        }
    }

    #[tokio::test]
    async fn test_streamed_html_stays_plain_without_accept_encoding() {
        let (response, sender) = chunked_html_response(None);
        drop(sender);
        assert!(!response.headers().contains_key("content-encoding"));
        let vary = response.headers().get("vary").and_then(|v| v.to_str().ok());
        assert!(vary.is_some_and(|v| v.contains("Accept-Encoding")), "{vary:?}");
        let body = to_bytes(response.into_body(), usize::MAX).await.expect("body");
        assert_eq!(body, Bytes::from_static(b"<!DOCTYPE html></html>"));
    }

    fn empty_layout_context() -> LayoutRenderContext {
        LayoutRenderContext {
            params: FxHashMap::default(),
            search_params: FxHashMap::default(),
            headers: FxHashMap::default(),
            pathname: "/".to_string(),
            template_navigation_id: None,
            navigation_key_placeholder: None,
            metadata: None,
            reuse_layout_paths: Vec::new(),
        }
    }
}
