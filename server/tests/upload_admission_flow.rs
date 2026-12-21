//! Admission to the large upload routes with bodies sent in controlled
//! chunks: one account's stalled bodies cannot take every slot
//! (`middleware::upload_gate`, docs/security.md §6). The idle timeout and the
//! per-account map are covered by that module's unit tests on a paused clock.

mod common;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::http::{header, Request, StatusCode};
use axum::Router;
use serde_json::json;
use sqlx::PgPool;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tower::ServiceExt;
use uuid::Uuid;
use xenon_sync_server::state::AppState;

#[path = "common/storage.rs"]
mod storage;

const SYNC_UPLOAD: &str = "/api/xenon/v1/sync/operations";
const RESTORE_POINT_UPLOAD: &str = "/api/xenon/v1/restore-points";
const EMPTY_BATCH: &str = r#"{"operations":[]}"#;

/// A request body the test feeds chunk by chunk. `polled` turns true once the
/// server starts reading it, which happens only after admission.
struct StreamedBody {
    chunks: mpsc::Sender<Bytes>,
    polled: Arc<AtomicBool>,
}

impl StreamedBody {
    fn new() -> (Self, Body) {
        let (chunks, rx) = mpsc::channel(4);
        let polled = Arc::new(AtomicBool::new(false));
        let stream = futures::stream::unfold((rx, polled.clone()), |(mut rx, polled)| async move {
            polled.store(true, Ordering::SeqCst);
            let chunk = rx.recv().await?;
            Some((Ok::<_, std::io::Error>(chunk), (rx, polled)))
        });
        (Self { chunks, polled }, Body::from_stream(stream))
    }

    fn polled(&self) -> bool {
        self.polled.load(Ordering::SeqCst)
    }

    /// Sends `body` in two chunks and ends it.
    async fn finish(self, body: &str) {
        let (head, tail) = body.split_at(body.len() / 2);
        for chunk in [head, tail] {
            self.chunks
                .send(Bytes::from(chunk.to_owned()))
                .await
                .unwrap();
        }
    }
}

fn send(app: &Router, path: &str, token: Option<&str>, body: Body) -> JoinHandle<StatusCode> {
    let mut request = Request::post(path)
        .header("x-protocol-version", "1")
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let request = request.body(body).unwrap();
    let app = app.clone();
    tokio::spawn(async move { app.oneshot(request).await.unwrap().status() })
}

/// Starts an upload whose body sends nothing until the test feeds it.
fn stalled(
    app: &Router,
    path: &str,
    token: Option<&str>,
) -> (StreamedBody, JoinHandle<StatusCode>) {
    let (body, request_body) = StreamedBody::new();
    (body, send(app, path, token, request_body))
}

/// Lets every spawned request run until it waits on its body or a permit.
/// The test runtime has one thread and, with device auth cached by
/// `account`, these requests do no I/O before that point.
async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

/// Registers an account with one device and makes one upload, so later
/// requests authenticate from the device cache. Returns its access token.
async fn account(app: &Router, setup: &axum_test::TestServer, email: &str) -> String {
    storage::register(setup, email).await;
    let (_, token) = storage::register_device(setup, email, "Laptop").await;
    let status = send(app, SYNC_UPLOAD, Some(&token), Body::from(EMPTY_BATCH))
        .await
        .unwrap();
    assert_eq!(status, StatusCode::OK);
    token
}

struct Fixture {
    app: Router,
    setup: axum_test::TestServer,
}

fn fixture(pool: PgPool) -> Fixture {
    let state = AppState::new(pool, storage::test_config());
    Fixture {
        app: xenon_sync_server::app(state.clone()),
        setup: storage::server_for(state, false),
    }
}

fn restore_point_body() -> String {
    json!({
        "id": Uuid::now_v7(),
        "kind": "manual",
        "bookmarkCount": 1,
        "encryptionVersion": 1,
        "envelope": { "v": 2, "keyVersion": 1, "alg": "A256GCM", "nonce": "AAAAAAAAAAAAAAAA", "ciphertext": "AAAA" },
    })
    .to_string()
}

#[sqlx::test(migrations = "./migrations")]
async fn one_account_stalling_sync_uploads_leaves_slots_for_others(pool: PgPool) {
    let f = fixture(pool);
    let attacker = account(&f.app, &f.setup, "attacker@example.com").await;
    let other = account(&f.app, &f.setup, "other@example.com").await;

    // As many stalled uploads as there are global slots.
    let _stalled: Vec<_> = (0..16)
        .map(|_| stalled(&f.app, SYNC_UPLOAD, Some(&attacker)))
        .collect();
    settle().await;

    let (body, status) = stalled(&f.app, SYNC_UPLOAD, Some(&other));
    settle().await;
    assert!(body.polled(), "the other account's upload must not wait");
    body.finish(EMPTY_BATCH).await;
    assert_eq!(status.await.unwrap(), StatusCode::OK);
}

#[sqlx::test(migrations = "./migrations")]
async fn an_account_third_sync_upload_waits_for_one_of_its_first_two(pool: PgPool) {
    let f = fixture(pool);
    let token = account(&f.app, &f.setup, "three@example.com").await;

    let (first, first_status) = stalled(&f.app, SYNC_UPLOAD, Some(&token));
    let (second, _second_status) = stalled(&f.app, SYNC_UPLOAD, Some(&token));
    settle().await;
    assert!(first.polled() && second.polled());

    let (third, third_status) = stalled(&f.app, SYNC_UPLOAD, Some(&token));
    settle().await;
    assert!(!third.polled(), "the third upload must wait for a permit");

    first.finish(EMPTY_BATCH).await;
    assert_eq!(first_status.await.unwrap(), StatusCode::OK);
    settle().await;
    assert!(third.polled(), "the freed permit goes to the third upload");
    third.finish(EMPTY_BATCH).await;
    assert_eq!(third_status.await.unwrap(), StatusCode::OK);
}

/// Two accounts with two stalled uploads each hold all four restore-point
/// upload slots.
async fn fill_restore_point_slots(f: &Fixture) -> Vec<(StreamedBody, JoinHandle<StatusCode>)> {
    let mut uploads = Vec::new();
    for email in ["one@example.com", "two@example.com"] {
        let token = account(&f.app, &f.setup, email).await;
        for _ in 0..2 {
            uploads.push(stalled(&f.app, RESTORE_POINT_UPLOAD, Some(&token)));
        }
    }
    settle().await;
    assert!(uploads.iter().all(|(body, _)| body.polled()));
    uploads
}

#[sqlx::test(migrations = "./migrations")]
async fn restore_point_uploads_read_at_most_the_global_slot_count(pool: PgPool) {
    let f = fixture(pool);
    let mut held = fill_restore_point_slots(&f).await;
    let token = account(&f.app, &f.setup, "third@example.com").await;

    let (waiting, waiting_status) = stalled(&f.app, RESTORE_POINT_UPLOAD, Some(&token));
    settle().await;
    assert!(!waiting.polled(), "a fifth body must wait for a slot");

    let (body, status) = held.remove(0);
    body.finish(&restore_point_body()).await;
    assert_eq!(status.await.unwrap(), StatusCode::OK);
    settle().await;
    assert!(
        waiting.polled(),
        "the freed slot goes to the waiting upload"
    );
    waiting.finish(&restore_point_body()).await;
    assert_eq!(waiting_status.await.unwrap(), StatusCode::OK);
}

#[sqlx::test(migrations = "./migrations")]
async fn an_unauthenticated_upload_is_refused_without_waiting_for_a_slot(pool: PgPool) {
    let f = fixture(pool);
    let _held = fill_restore_point_slots(&f).await;

    let (body, status) = stalled(&f.app, RESTORE_POINT_UPLOAD, None);
    settle().await;
    assert!(status.is_finished(), "refused without waiting for a slot");
    assert_eq!(status.await.unwrap(), StatusCode::UNAUTHORIZED);
    assert!(!body.polled());
}
