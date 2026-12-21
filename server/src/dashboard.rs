//! Serves the compiled dashboard from `DASHBOARD_DIR` beside the API, so one
//! process answers the whole origin: the single-container image
//! (docs/installation.md, "Quick start"). Unset, as in the Compose
//! installation, the server serves the API alone and nginx
//! (web/nginx.conf) serves the dashboard.

use std::path::{Path, PathBuf};

use axum::extract::{OriginalUri, Request};
use axum::http::{header, HeaderName, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Router;
use tower::{Layer, ServiceExt};
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};

/// web/security-headers.conf, which the nginx image sends. The test below
/// reads that file, so the two installations keep the same policy.
const SECURITY_HEADERS: [(&str, &str); 5] = [
    (
        "content-security-policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    ),
    ("x-content-type-options", "nosniff"),
    ("x-frame-options", "DENY"),
    ("referrer-policy", "same-origin"),
    (
        "permissions-policy",
        "accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=()",
    ),
];

/// `DASHBOARD_DIR`, checked to hold a built dashboard.
pub fn dir_from_env() -> anyhow::Result<Option<PathBuf>> {
    let Some(dir) = std::env::var_os("DASHBOARD_DIR").filter(|dir| !dir.is_empty()) else {
        return Ok(None);
    };
    let dir = PathBuf::from(dir);
    anyhow::ensure!(
        dir.join("index.html").is_file(),
        "DASHBOARD_DIR {} has no index.html; point it at a built dashboard (web/dist)",
        dir.display()
    );
    Ok(Some(dir))
}

/// Adds the dashboard to `router`: its files, `index.html` for every client
/// route, and the security headers web/security-headers.conf gives the
/// nginx image.
pub fn serve(router: Router, dir: &Path) -> Router {
    // Like nginx's try_files: a path that is not a file is a client route.
    // A missing hashed asset stays 404, so no page is cached under its name.
    let pages = ServeDir::new(dir).fallback(ServeFile::new(dir.join("index.html")));
    let pages = CompressionLayer::new().layer(pages);
    let assets = CompressionLayer::new().layer(ServeDir::new(dir));
    router
        .fallback(move |uri: OriginalUri, request: Request| {
            let (pages, assets) = (pages.clone(), assets.clone());
            async move {
                // A nested API router hands its misses here too; they stay 404.
                if uri.path() == "/api" || uri.path().starts_with("/api/") {
                    return StatusCode::NOT_FOUND.into_response();
                }
                let asset = request.uri().path().starts_with("/assets/");
                let text = text_file(request.uri().path());
                let mut response = if asset {
                    assets.oneshot(request).await.into_response()
                } else {
                    pages.oneshot(request).await.into_response()
                };
                let cache = if !asset {
                    // index.html names the current bundles.
                    "no-cache"
                } else if response.status().is_success()
                    || response.status() == StatusCode::NOT_MODIFIED
                {
                    // Vite puts a content hash in each name.
                    "public, max-age=31536000, immutable"
                } else {
                    // A bundle requested before its deploy lands exists later.
                    "no-store"
                };
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
                if text && response.status() == StatusCode::OK {
                    response.headers_mut().insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/plain; charset=utf-8"),
                    );
                }
                response
            }
        })
        .layer(axum::middleware::from_fn(security_headers))
}

/// The legal notices and license texts open in the browser.
fn text_file(path: &str) -> bool {
    path.ends_with("/LICENSE") || path.ends_with(".md") || path.ends_with(".txt")
}

async fn security_headers(request: Request, next: Next) -> Response {
    // Only a TLS-terminating proxy makes the connection HTTPS, as in nginx.
    let https = request
        .headers()
        .get("x-forwarded-proto")
        .is_some_and(|proto| proto == "https");
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    for (name, value) in SECURITY_HEADERS {
        headers
            .entry(HeaderName::from_static(name))
            .or_insert(HeaderValue::from_static(value));
    }
    if https {
        headers.insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static("max-age=31536000"),
        );
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use axum::routing::get;

    /// A built dashboard beside an API with one route.
    fn app() -> (Router, PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("xenonsync-dashboard-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("index.html"), "<!doctype html>dashboard").unwrap();
        std::fs::write(dir.join("assets/index-abc123.js"), "console.log(1)").unwrap();
        std::fs::write(dir.join("LICENSE"), "GNU GENERAL PUBLIC LICENSE").unwrap();
        let api = Router::new().nest(
            "/api/xenon/v1",
            Router::new().route("/version", get(|| async { "v1" })),
        );
        (serve(api, &dir), dir)
    }

    async fn get_with(path: &str, headers: &[(&str, &str)]) -> axum::response::Response {
        let (app, dir) = app();
        let mut request = Request::get(path);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let response = app
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        response
    }

    async fn body(response: axum::response::Response) -> String {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn client_routes_get_the_dashboard_revalidated() {
        let response = get_with("/devices", &[]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-cache");
        assert_eq!(body(response).await, "<!doctype html>dashboard");
    }

    #[tokio::test]
    async fn unknown_api_paths_stay_not_found() {
        let response = get_with("/api/xenon/v1/missing", &[]).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_ne!(body(response).await, "<!doctype html>dashboard");
    }

    #[tokio::test]
    async fn hashed_assets_are_cached_and_missing_ones_stay_not_found() {
        let asset = get_with("/assets/index-abc123.js", &[]).await;
        assert_eq!(asset.status(), StatusCode::OK);
        assert_eq!(
            asset.headers()[header::CACHE_CONTROL],
            "public, max-age=31536000, immutable"
        );
        // Revalidating a cached bundle keeps it cached.
        let fresh = get_with(
            "/assets/index-abc123.js",
            &[("if-modified-since", "Fri, 01 Jan 2100 00:00:00 GMT")],
        )
        .await;
        assert_eq!(fresh.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            fresh.headers()[header::CACHE_CONTROL],
            "public, max-age=31536000, immutable"
        );
        // A name requested before its deploy lands must not stick as a 404.
        let missing = get_with("/assets/index-gone.js", &[]).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert_eq!(missing.headers()[header::CACHE_CONTROL], "no-store");
    }

    #[tokio::test]
    async fn notices_read_as_text() {
        let license = get_with("/LICENSE", &[]).await;
        assert_eq!(
            license.headers()[header::CONTENT_TYPE],
            "text/plain; charset=utf-8"
        );
    }

    /// The same headers as the nginx image, read from its configuration.
    #[tokio::test]
    async fn responses_carry_the_nginx_security_headers() {
        let conf = include_str!("../../web/security-headers.conf");
        let expected: Vec<(&str, &str)> = conf
            .lines()
            .filter_map(|line| line.strip_prefix("add_header "))
            .filter_map(|rest| {
                let (name, rest) = rest.split_once(' ')?;
                let value = rest.strip_prefix('"')?.split_once('"')?.0;
                Some((name, value))
            })
            .collect();
        assert_eq!(expected.len(), 5, "security-headers.conf changed shape");

        for path in ["/", "/api/xenon/v1/version"] {
            let response = get_with(path, &[]).await;
            for (name, value) in &expected {
                assert_eq!(response.headers()[*name], *value, "{name} on {path}");
            }
            assert!(!response
                .headers()
                .contains_key(header::STRICT_TRANSPORT_SECURITY));
        }

        let https = get_with("/", &[("x-forwarded-proto", "https")]).await;
        assert_eq!(
            https.headers()[header::STRICT_TRANSPORT_SECURITY],
            "max-age=31536000"
        );
    }
}
