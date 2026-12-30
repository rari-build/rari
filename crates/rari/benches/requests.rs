//! Benchmarks for the Rust work done on every request, without starting V8.

use std::time::Instant;

use bytes::Bytes;
use divan::{Bencher, black_box};
use futures::executor::block_on;
use rari::server::{
    cache::response::{CacheConfig, CachedResponse, ResponseCache},
    routing::app_router::{AppRouteManifest, AppRouter},
};
use serde_json::json;

fn main() {
    divan::main();
}

const ROUTES_PER_SECTION: usize = 10;

#[expect(clippy::expect_used, reason = "A fixture that stops matching the type must fail")]
fn router(routes: usize) -> AppRouter {
    let pages: Vec<_> = (0..routes)
        .map(|index| {
            let section = index / ROUTES_PER_SECTION;
            json!({
                "path": format!("/section-{section}/page-{index}/[id]"),
                "filePath": format!("section-{section}/page-{index}/[id]/page.tsx"),
                "segments": [
                    { "type": "static", "value": format!("section-{section}") },
                    { "type": "static", "value": format!("page-{index}") },
                    { "type": "dynamic", "value": "[id]", "param": "id" },
                ],
                "params": ["id"],
                "isDynamic": true,
            })
        })
        .collect();
    let mut layouts = vec![json!({ "path": "/", "filePath": "layout.tsx", "isRoot": true })];
    layouts.extend((0..routes.div_ceil(ROUTES_PER_SECTION)).map(|section| {
        json!({
            "path": format!("/section-{section}"),
            "filePath": format!("section-{section}/layout.tsx"),
            "parentPath": "/",
        })
    }));

    let manifest: AppRouteManifest = serde_json::from_value(json!({
        "routes": pages,
        "layouts": layouts,
        "loading": [{ "path": "/", "filePath": "loading.tsx" }],
        "errors": [{ "path": "/", "filePath": "error.tsx" }],
        "notFound": [{ "path": "/", "filePath": "not-found.tsx" }],
        "generated": "",
    }))
    .expect("route manifest fixture");
    AppRouter::new(manifest)
}

fn page_url(index: usize) -> String {
    format!("/section-{}/page-{index}/caf%C3%A9", index / ROUTES_PER_SECTION)
}

fn match_page(bencher: Bencher, routes: usize, url: &str, found: bool) {
    let router = router(routes);
    assert_eq!(router.match_route(url).is_ok(), found);
    bencher.bench_local(|| router.match_route(black_box(url)));
}

#[divan::bench(args = [10, 100, 1000])]
fn match_first_route(bencher: Bencher, routes: usize) {
    match_page(bencher, routes, &page_url(0), true);
}

#[divan::bench(args = [10, 100, 1000])]
fn match_last_route(bencher: Bencher, routes: usize) {
    match_page(bencher, routes, &page_url(routes - 1), true);
}

#[divan::bench(args = [10, 100, 1000])]
fn match_no_route(bencher: Bencher, routes: usize) {
    match_page(bencher, routes, "/wp-admin/setup/config.php", false);
}

const ROW: &str = "<tr><td>Ada Lovelace</td><td>ada@example.com</td><td>1815-12-10</td></tr>\n";
const KEY: &str = "/customers";

#[expect(clippy::expect_used, reason = "A fixture that stops matching the type must fail")]
fn cached_page(kilobytes: usize) -> CachedResponse {
    let mut page: CachedResponse = serde_json::from_value(json!({
        "body": [],
        "headers": [],
        "metadata": {
            "cached_at": 0,
            "ttl": 3600,
            "etag": "\"5d41402abc4b2a76\"",
            "tags": ["/customers", "customers"],
        },
        "compressed_zstd": null,
        "compressed_br": null,
        "compressed_gzip": null,
    }))
    .expect("cached page fixture");
    page.metadata.cached_at = Instant::now();
    page.body = Bytes::from(ROW.repeat((kilobytes * 1024).div_ceil(ROW.len())));
    page
}

#[divan::bench(args = [10, 100])]
fn store_cached_page(bencher: Bencher, kilobytes: usize) {
    let cache = ResponseCache::new(CacheConfig::default());
    bencher
        .with_inputs(|| (KEY.to_string(), cached_page(kilobytes)))
        .bench_local_values(|(key, page)| block_on(cache.set(key, black_box(page))));
}

#[divan::bench(args = [10, 100])]
fn read_cached_page(bencher: Bencher, kilobytes: usize) {
    let cache = ResponseCache::new(CacheConfig::default());
    block_on(cache.set(KEY.to_string(), cached_page(kilobytes)));
    assert!(block_on(cache.get(KEY)).is_some());
    bencher.bench_local(|| block_on(cache.get(black_box(KEY))));
}
