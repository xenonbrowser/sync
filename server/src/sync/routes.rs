use std::time::Duration;

use axum::extract::{Query, Request, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};

use serde::Deserialize;

use crate::auth::extractors::AnyAuthenticatedUser;
use crate::auth::model::AuthenticatedDevice;
use crate::error::{AppError, AppResult};
use crate::middleware::rate_limit::{
    enforce, SYNC_DOWNLOAD_LIMIT, SYNC_SNAPSHOT_LIMIT, SYNC_UPLOAD_LIMIT,
};
use crate::state::AppState;

use super::model::{
    DownloadResponse, OperationIn, SnapshotResponse, UploadRequest, UploadResponse,
};

use super::batch::MAX_PAYLOAD_BYTES;

const MAX_OPERATIONS_PER_BATCH: usize = 500;
const DEFAULT_DOWNLOAD_LIMIT: i64 = 500;
const MAX_DOWNLOAD_LIMIT: i64 = 1000;
/// Max payload bytes per `/changes` page, on top of the row limit. A page
/// always has at least one row, so paging never gets stuck.
const MAX_DOWNLOAD_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
/// Max `/snapshot` builds running at once across the process. Each loads a
/// whole account into memory, and the per-device rate limit doesn't cap the total.
pub const SNAPSHOT_CONCURRENCY_LIMIT: usize = 8;
pub const PROTOCOL_VERSION_HEADER: &str = "x-protocol-version";

/// Body limit for `/operations`. Axum's 2MB default is far below what a full
/// batch may be (500 ops x 256KB), so large batches failed with no clear
/// reason. Sized to that max plus JSON overhead.
const MAX_UPLOAD_BODY_BYTES: usize = MAX_OPERATIONS_PER_BATCH * MAX_PAYLOAD_BYTES + 1024 * 1024;

/// Max `/operations` requests read at once, across all users. Caps memory
/// at `MAX_CONCURRENT_UPLOADS * MAX_UPLOAD_BODY_BYTES`; extra requests wait.
/// One account holds at most two (`middleware::upload_gate`).
pub const MAX_CONCURRENT_UPLOADS: usize = 16;

/// Clients below the minimum protocol version can't write, but can still
/// read (docs/protocol.md §13). The header is required.
pub(crate) fn reject_if_protocol_too_old(headers: &HeaderMap, state: &AppState) -> AppResult<()> {
    let version = headers
        .get(PROTOCOL_VERSION_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or(AppError::ProtocolTooOld)?;
    if version < state.config.minimum_supported_protocol_version {
        return Err(AppError::ProtocolTooOld);
    }
    Ok(())
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/operations", post(upload))
        .route("/changes", get(download))
        .route("/snapshot", get(snapshot))
        .route("/stats", get(super::stats::stats))
        .nest("/settings", super::settings::router())
}

async fn upload(
    State(state): State<AppState>,
    request: Request,
) -> AppResult<Json<UploadResponse>> {
    let upload = state
        .sync_upload_gate
        .receive(&state, request, MAX_UPLOAD_BODY_BYTES)
        .await?;
    let device = &upload.device;
    reject_if_protocol_too_old(&upload.headers, &state)?;

    // Rate limit before parsing JSON, which is the costly part. The gate only
    // buffers the raw body.
    enforce(
        &state.rate_limiter,
        SYNC_UPLOAD_LIMIT,
        &device.device_id.to_string(),
    )?;

    let mut req: UploadRequest = serde_json::from_slice(&upload.body)
        .map_err(|e| AppError::Validation(format!("invalid request body: {e}")))?;

    if req.operations.len() > MAX_OPERATIONS_PER_BATCH {
        return Err(AppError::Validation(format!(
            "too many operations in one batch (max {MAX_OPERATIONS_PER_BATCH})"
        )));
    }

    crate::devices::touch_last_seen_background(&state, device.device_id);

    let outcome = process_batch(&state, device, &mut req.operations).await?;

    if !outcome.accepted.is_empty() {
        state.notifications().notify_changes(
            device.user_id,
            outcome.server_cursor,
            Some(device.device_id),
        );
    }

    Ok(Json(outcome))
}

/// Validates and saves a whole upload batch in one transaction. All ops come
/// from one device, so the lock, sequence check, and cursor allocation run
/// once per batch instead of once per op.
async fn process_batch(
    state: &AppState,
    device: &AuthenticatedDevice,
    ops: &mut [OperationIn],
) -> AppResult<UploadResponse> {
    if ops.is_empty() {
        return state.db.append(device, ops, &state.config).await;
    }
    // One upload at a time per device, waited for before taking a DB
    // connection. Otherwise waiting uploads could hold every pool connection.
    let upload_semaphore = state
        .upload_locks
        .entry(device.device_id)
        .or_insert_with(|| std::sync::Arc::new(tokio::sync::Semaphore::new(1)))
        .clone();
    // Don't wait forever; waiting requests hold their body in memory.
    let acquire_timeout = Duration::from_secs(state.config.upload_semaphore_acquire_timeout_secs);
    let _upload_permit =
        match tokio::time::timeout(acquire_timeout, upload_semaphore.acquire_owned()).await {
            Ok(permit) => permit.expect("upload semaphore is never closed"),
            Err(_) => {
                tracing::warn!(
                    device_id = %device.device_id,
                    timeout = ?acquire_timeout,
                    "upload semaphore acquire timed out, rejecting batch"
                );
                return Err(AppError::Busy);
            }
        };

    state.db.append(device, ops, &state.config).await
}
#[derive(Debug, Deserialize)]
pub struct DownloadQuery {
    cursor: Option<i64>,
    #[serde(rename = "cursorGeneration")]
    cursor_generation: Option<String>,
    limit: Option<i64>,
}

async fn download(
    device: AuthenticatedDevice,
    State(state): State<AppState>,
    Query(q): Query<DownloadQuery>,
) -> AppResult<Json<DownloadResponse>> {
    enforce(
        &state.rate_limiter,
        SYNC_DOWNLOAD_LIMIT,
        &device.device_id.to_string(),
    )?;

    crate::devices::touch_last_seen_background(&state, device.device_id);

    let cursor = q.cursor.unwrap_or(0).max(0);
    let limit = q
        .limit
        .unwrap_or(DEFAULT_DOWNLOAD_LIMIT)
        .clamp(1, MAX_DOWNLOAD_LIMIT);

    Ok(Json(
        state
            .db
            .changes(
                &device,
                cursor,
                limit,
                MAX_DOWNLOAD_PAYLOAD_BYTES,
                q.cursor_generation.as_deref(),
            )
            .await?,
    ))
}

/// Builds a point-in-time snapshot on demand (docs/protocol.md §10.3).
///
/// Takes a device token or a web session: the dashboard's read-only vault
/// reads it with the session cookie. The body is ciphertext and the request
/// is a `GET`, so no CSRF token is needed. Nothing else in `/sync` accepts a
/// session.
async fn snapshot(
    caller: AnyAuthenticatedUser,
    State(state): State<AppState>,
) -> AppResult<Json<SnapshotResponse>> {
    enforce(
        &state.rate_limiter,
        SYNC_SNAPSHOT_LIMIT,
        &caller.rate_limit_key,
    )?;

    // A session is not a device: it has no `last_seen_at` to update.
    if let Some(device_id) = caller.device_id {
        crate::devices::touch_last_seen_background(&state, device_id);
    }

    // Limit concurrent snapshot builds across the process (see
    // `SNAPSHOT_CONCURRENCY_LIMIT`). Held until the response is built.
    let _snapshot_permit = state
        .snapshot_semaphore
        .acquire()
        .await
        .expect("snapshot semaphore is never closed");

    Ok(Json(state.db.snapshot(caller.user_id).await?))
}
