use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::value::RawValue;
use uuid::Uuid;

use crate::auth::extractors::{AnyAuthenticatedUser, AnyAuthorizedMutator};
use crate::auth::model::AuthenticatedDevice;
use crate::error::{AppError, AppResult};
use crate::middleware::rate_limit::{
    enforce, RESTORE_POINT_DOWNLOAD_LIMIT, RESTORE_POINT_READ_LIMIT, RESTORE_POINT_UPLOAD_LIMIT,
    RESTORE_POINT_WRITE_LIMIT,
};
use crate::state::AppState;
use crate::sync::routes::reject_if_protocol_too_old;
use crate::sync::stats::invalidate_stats_cache;

use super::model::{
    AppliedRequest, DownloadResponse, ListResponse, PinRequest, RestorePointMeta, UploadRequest,
    CODEC_DEFLATE_RAW, KINDS, MAX_BOOKMARK_COUNT,
};

/// Slack on top of the per-point cap for the JSON wrapper around the envelope.
const BODY_OVERHEAD_BYTES: usize = 64 * 1024;

/// Max uploads read at once across all users, like `/sync/operations`.
pub const MAX_CONCURRENT_UPLOADS: usize = 4;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", post(upload).get(list))
        .route(
            "/{id}",
            get(download).patch(set_pinned).delete(delete_point),
        )
        .route("/{id}/applied", post(applied))
}

async fn upload(
    State(state): State<AppState>,
    request: Request,
) -> AppResult<Json<RestorePointMeta>> {
    // The route's own body limit: the per-point cap plus the JSON wrapper.
    let body_limit = usize::try_from(state.config.restore_points.max_bytes)
        .unwrap_or(usize::MAX - BODY_OVERHEAD_BYTES)
        .saturating_add(BODY_OVERHEAD_BYTES);
    let upload = state
        .restore_point_upload_gate
        .receive(&state, request, body_limit)
        .await?;
    let device = &upload.device;
    reject_if_protocol_too_old(&upload.headers, &state)?;
    enforce(
        &state.rate_limiter,
        RESTORE_POINT_UPLOAD_LIMIT,
        &device.device_id.to_string(),
    )?;

    let req: UploadRequest = serde_json::from_slice(&upload.body)
        .map_err(|e| AppError::Validation(format!("invalid request body: {e}")))?;
    let limits = &state.config.restore_points;

    if !KINDS.contains(&req.kind.as_str()) {
        return Err(AppError::Validation("unknown restore point kind".into()));
    }
    if !(0..=MAX_BOOKMARK_COUNT).contains(&req.bookmark_count) {
        return Err(AppError::Validation("invalid bookmarkCount".into()));
    }
    if req.encryption_version < 0 {
        return Err(AppError::Validation("invalid encryptionVersion".into()));
    }
    if let Some(codec) = &req.codec {
        if codec != CODEC_DEFLATE_RAW {
            return Err(AppError::Validation("unknown codec".into()));
        }
    }
    let envelope_text = req.envelope.get();
    if !envelope_text.starts_with('{') {
        return Err(AppError::Validation("envelope must be an object".into()));
    }
    let size = envelope_text.len() as i64;
    if size > limits.max_bytes {
        return Err(AppError::Validation("restore point too large".into()));
    }

    crate::devices::touch_last_seen_background(&state, device.device_id);

    let meta = state
        .db
        .save_restore_point(device, &req, &state.config)
        .await?;
    invalidate_stats_cache(device.user_id);
    Ok(Json(meta))
}

async fn list(
    user: AnyAuthenticatedUser,
    State(state): State<AppState>,
) -> AppResult<Json<ListResponse>> {
    enforce(
        &state.rate_limiter,
        RESTORE_POINT_READ_LIMIT,
        &user.rate_limit_key,
    )?;
    let points = state.db.restore_points(user.user_id).await?;
    Ok(Json(ListResponse { points }))
}

async fn download(
    device: AuthenticatedDevice,
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
) -> AppResult<Json<DownloadResponse>> {
    enforce(
        &state.rate_limiter,
        RESTORE_POINT_DOWNLOAD_LIMIT,
        &device.device_id.to_string(),
    )?;
    let (meta, bytes) = state.db.load_restore_point(device.user_id, id).await?;
    let text = String::from_utf8(bytes)
        .map_err(|e| AppError::Internal(anyhow::anyhow!("stored envelope is not UTF-8: {e}")))?;
    let envelope = RawValue::from_string(text)
        .map_err(|e| AppError::Internal(anyhow::anyhow!("stored envelope is not JSON: {e}")))?;
    Ok(Json(DownloadResponse { meta, envelope }))
}

async fn set_pinned(
    user: AnyAuthorizedMutator,
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<PinRequest>,
) -> AppResult<Json<RestorePointMeta>> {
    reject_if_protocol_too_old(&headers, &state)?;
    enforce(
        &state.rate_limiter,
        RESTORE_POINT_WRITE_LIMIT,
        &user.rate_limit_key,
    )?;

    let (meta, changed) = state
        .db
        .pin_restore_point(
            user.user_id,
            id,
            req.pinned,
            state.config.restore_points.max_pinned,
        )
        .await?;
    if !changed {
        return Ok(Json(meta));
    }

    let event = if req.pinned {
        "restore_point_pinned"
    } else {
        "restore_point_unpinned"
    };
    crate::audit::log(&state, Some(user.user_id), None, event).await;
    Ok(Json(meta))
}

async fn delete_point(
    user: AnyAuthorizedMutator,
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<StatusCode> {
    reject_if_protocol_too_old(&headers, &state)?;
    enforce(
        &state.rate_limiter,
        RESTORE_POINT_WRITE_LIMIT,
        &user.rate_limit_key,
    )?;

    state.db.delete_restore_point(user.user_id, id).await?;
    invalidate_stats_cache(user.user_id);

    crate::audit::log(&state, Some(user.user_id), None, "restore_point_deleted").await;
    Ok(StatusCode::NO_CONTENT)
}

async fn applied(
    device: AuthenticatedDevice,
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<AppliedRequest>,
) -> AppResult<StatusCode> {
    reject_if_protocol_too_old(&headers, &state)?;
    enforce(
        &state.rate_limiter,
        RESTORE_POINT_WRITE_LIMIT,
        &device.device_id.to_string(),
    )?;
    if !matches!(req.mode.as_str(), "merge" | "exact") {
        return Err(AppError::Validation("invalid restore mode".into()));
    }

    state.db.mark_restored(device.user_id, id).await?;

    crate::audit::log(
        &state,
        Some(device.user_id),
        Some(device.device_id),
        "restore_point_applied",
    )
    .await;
    Ok(StatusCode::NO_CONTENT)
}
