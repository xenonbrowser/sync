use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::ops::RangeInclusive;
use uuid::Uuid;

use crate::auth::extractors::{
    write_device_revocation_cache_entry, AuthenticatedDevice, CsrfProtectedUser,
};
use crate::auth::request_email;
use crate::crypto::{hash_password_async, hash_token, validate_auth_key, verify_password_async};
use crate::error::{AppError, AppResult};
use crate::middleware::client_ip::{client_ip, rate_limit_ip_key};
use crate::middleware::rate_limit::{
    enforce, DEVICE_REGISTER_EMAIL_LIMIT, DEVICE_REGISTER_LIMIT, TAB_ACKNOWLEDGE_LIMIT,
    TAB_SEND_LIMIT, TOKEN_REFRESH_AUTHENTICATED_LIMIT, TOKEN_REFRESH_IP_LIMIT, TOKEN_REFRESH_LIMIT,
};
use crate::notifications::{Delivery, SentLink};
use crate::state::AppState;

use super::model::{DeviceListEntry, DevicePublic, NewDevice};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/register", post(register_device))
        .route("/credentials/refresh", post(refresh_credentials))
        .route("/", get(list_devices))
        .route("/{id}", patch(rename_device))
        .route("/{id}/revoke", post(revoke_device))
        // Read in full before the handler runs; the envelope cap is checked
        // there, after the cheaper checks.
        .route(
            "/{id}/send-tab",
            post(send_tab).layer(DefaultBodyLimit::max(SEND_TAB_MAX_BODY_BYTES)),
        )
        // Static segments win over `/:id/...` in the router, so "self" is
        // never parsed as a device id.
        .route("/self/revoke", post(revoke_self))
        .route("/self/sent-links/{id}", delete(acknowledge_sent_link))
        .route(
            "/auth-requests",
            get(crate::auth::requests::list_auth_requests),
        )
        .route(
            "/auth-requests/{id}/respond",
            post(crate::auth::requests::respond_auth_request),
        )
}

/// Longest device name accepted, in bytes.
const MAX_DEVICE_NAME_LEN: usize = 200;

pub(crate) fn validate_device_name(name: &str) -> AppResult<()> {
    if name.trim().is_empty() || name.len() > MAX_DEVICE_NAME_LEN {
        return Err(AppError::Validation("invalid device name".into()));
    }
    Ok(())
}

/// Longest browser, version or platform string accepted, in bytes.
const MAX_DEVICE_FIELD_LEN: usize = 100;
/// Longest stored User-Agent, in bytes. Longer ones are cut, not rejected.
const MAX_USER_AGENT_LEN: usize = 512;
/// Longest wrapped account key accepted, in bytes (a real one is under 300).
const MAX_WRAPPED_KEY_LEN: usize = 1024;

fn validate_field_len(field: &str, value: Option<&str>, max: usize) -> AppResult<()> {
    if value.is_some_and(|v| v.len() > max) {
        return Err(AppError::Validation(format!("{field} is too long")));
    }
    Ok(())
}

pub(crate) fn validate_device_info(
    browser: Option<&str>,
    browser_version: Option<&str>,
    platform: Option<&str>,
    extension_version: Option<&str>,
) -> AppResult<()> {
    validate_field_len("browser", browser, MAX_DEVICE_FIELD_LEN)?;
    validate_field_len("browserVersion", browser_version, MAX_DEVICE_FIELD_LEN)?;
    validate_field_len("platform", platform, MAX_DEVICE_FIELD_LEN)?;
    validate_field_len("extensionVersion", extension_version, MAX_DEVICE_FIELD_LEN)
}

pub(crate) fn validate_wrapped_key(field: &str, wrapped: &str) -> AppResult<()> {
    validate_field_len(field, Some(wrapped), MAX_WRAPPED_KEY_LEN)
}

/// Argon2id bounds the clients enforce (`assertSaneKdfParams` in
/// extension/src/crypto/index.ts and web/src/crypto/index.ts).
const KDF_M_RANGE: RangeInclusive<u64> = 19456..=262144;
const KDF_T_RANGE: RangeInclusive<u64> = 2..=10;
const KDF_P_RANGE: RangeInclusive<u64> = 1..=4;

pub(crate) fn validate_kdf_salt(field: &str, salt: &str) -> AppResult<()> {
    let decoded = base64::Engine::decode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, salt);
    if !matches!(decoded, Ok(bytes) if bytes.len() == 16) {
        return Err(AppError::Validation(format!(
            "{field} must be 16 bytes of base64url"
        )));
    }
    Ok(())
}

pub(crate) fn validate_kdf_params(field: &str, params: &serde_json::Value) -> AppResult<()> {
    let invalid = || {
        AppError::Validation(format!(
            "{field} must be {{ m, t, p }} integers within bounds"
        ))
    };
    let obj = params.as_object().ok_or_else(invalid)?;
    if obj.len() != 3 {
        return Err(invalid());
    }
    let within = |key: &str, range: &RangeInclusive<u64>| {
        obj.get(key)
            .and_then(|v| v.as_u64())
            .is_some_and(|v| range.contains(&v))
    };
    if within("m", &KDF_M_RANGE) && within("t", &KDF_T_RANGE) && within("p", &KDF_P_RANGE) {
        Ok(())
    } else {
        Err(invalid())
    }
}

/// The request's User-Agent, cut to `MAX_USER_AGENT_LEN` bytes on a char boundary.
pub(crate) fn user_agent_from_headers(headers: &HeaderMap) -> Option<String> {
    let ua = headers.get(header::USER_AGENT)?.to_str().ok()?;
    let mut end = ua.len().min(MAX_USER_AGENT_LEN);
    while !ua.is_char_boundary(end) {
        end -= 1;
    }
    Some(ua[..end].to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterDeviceRequest {
    email: String,
    auth_key: String,
    name: String,
    browser: Option<String>,
    browser_version: Option<String>,
    platform: Option<String>,
    extension_version: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RegisterDeviceResponse {
    device_id: Uuid,
    access_token: String,
    refresh_token: String,
    access_token_expires_at: chrono::DateTime<Utc>,
    api_version: &'static str,
    protocol_version: u32,
    minimum_supported_protocol_version: u32,
    // Lets the device unwrap the account key locally with the KEK it
    // already derived via `POST /auth/prelogin` (docs/encryption.md §2).
    wrapped_account_key: String,
    account_key_version: i32,
}

/// Registers a device in one step (docs/protocol.md §7, steps 1-6). The
/// caller must have already called `POST /auth/prelogin` for this email and
/// derived `authKey` from the account password — never the password itself.
async fn register_device(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<RegisterDeviceRequest>,
) -> AppResult<Json<RegisterDeviceResponse>> {
    // Real client IP, even behind nginx (see middleware::client_ip).
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(
        &state.rate_limiter,
        DEVICE_REGISTER_LIMIT,
        &rate_limit_ip_key(ip),
    )?;

    validate_device_name(&req.name)?;
    validate_device_info(
        req.browser.as_deref(),
        req.browser_version.as_deref(),
        req.platform.as_deref(),
        req.extension_version.as_deref(),
    )?;
    validate_auth_key(&req.auth_key).map_err(|e| AppError::Validation(e.to_string()))?;

    // Per-account limit, like `auth::routes::login`. Checked before the DB
    // lookup and Argon2.
    let email = request_email(&req.email)?;
    enforce(&state.rate_limiter, DEVICE_REGISTER_EMAIL_LIMIT, &email)?;

    let user = state.db.login_account(&email).await?;

    let Some((user, password_hash)) = user else {
        // Hash anyway so timing doesn't reveal whether the email exists.
        let _ = hash_password_async(
            "dummy-to-equalize-timing".to_string(),
            &state.argon2_semaphore,
        )
        .await;
        crate::audit::log(&state, None, None, "device_registration_failed").await;
        return Err(AppError::Unauthorized);
    };

    if !verify_password_async(req.auth_key, password_hash.clone(), &state.argon2_semaphore).await {
        crate::audit::log(&state, Some(user.id), None, "device_registration_failed").await;
        return Err(AppError::Unauthorized);
    }

    let new_device = NewDevice {
        name: req.name,
        browser: req.browser,
        browser_version: req.browser_version,
        platform: req.platform,
        extension_version: req.extension_version,
    };
    let registered = state
        .db
        .register_device(user.id, new_device, &state.config, &password_hash)
        .await;
    if let Err(AppError::Unauthorized) = registered {
        // The password changed after it was verified.
        crate::audit::log(&state, Some(user.id), None, "device_registration_failed").await;
    }
    let Some(issued) = registered? else {
        crate::audit::log(
            &state,
            Some(user.id),
            None,
            "device_registration_limit_reached",
        )
        .await;
        return Err(AppError::Conflict("device_limit_reached".into()));
    };

    crate::audit::log(
        &state,
        Some(user.id),
        Some(issued.device_id),
        "device_registered",
    )
    .await;

    Ok(Json(RegisterDeviceResponse {
        device_id: issued.device_id,
        access_token: issued.access_token,
        refresh_token: issued.refresh_token,
        access_token_expires_at: issued.access_token_expires_at,
        api_version: "v1",
        protocol_version: state.config.protocol_version,
        minimum_supported_protocol_version: state.config.minimum_supported_protocol_version,
        wrapped_account_key: user.wrapped_account_key,
        account_key_version: user.account_key_version,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRequest {
    refresh_token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RefreshResponse {
    access_token: String,
    refresh_token: String,
    access_token_expires_at: chrono::DateTime<Utc>,
}

/// A token presented within this long of its own rotation is treated as a
/// lost-response retry rather than theft, and only recorded as
/// `refresh_token_reused_in_grace`. Outside the window, reuse revokes the
/// whole device (SEC-09).
const REFRESH_TOKEN_REUSE_GRACE_SECS: i64 = 30;

/// Rotates a refresh token (docs/security.md §1.2). The old token is revoked
/// right away. Presenting it again outside `REFRESH_TOKEN_REUSE_GRACE_SECS`
/// of its rotation is treated as theft: the whole device is revoked and an
/// audit event is written (SEC-09).
///
/// Three rate limits:
/// - per IP, before any DB work;
/// - per token hash, so one token can't be hammered from many IPs;
/// - per device, after lookup, since the device id stays the same across rotations.
async fn refresh_credentials(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<RefreshRequest>,
) -> AppResult<Json<RefreshResponse>> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(
        &state.rate_limiter,
        TOKEN_REFRESH_IP_LIMIT,
        &rate_limit_ip_key(ip),
    )?;

    let hash = hash_token(&req.refresh_token);

    enforce(&state.rate_limiter, TOKEN_REFRESH_LIMIT, &hash)?;

    let cred = state.db.credential(&hash).await?;

    if let Some(cred_revoked_at) = cred.cred_revoked_at {
        let in_grace =
            Utc::now() - cred_revoked_at <= Duration::seconds(REFRESH_TOKEN_REUSE_GRACE_SECS);
        if cred.device_revoked_at.is_none() && in_grace {
            // A retry, or a second holder of the token who refreshed first.
            crate::audit::log(
                &state,
                Some(cred.user_id),
                Some(cred.device_id),
                "refresh_token_reused_in_grace",
            )
            .await;
        } else if cred.device_revoked_at.is_none() {
            match revoke(
                &state,
                cred.user_id,
                cred.device_id,
                "refresh_token_reuse_detected",
            )
            .await
            {
                // Another revocation committed after the lookup above. Its
                // handler may not have reached the cache and socket, so finish
                // both here and still record the reuse.
                Ok(None) => {
                    after_revocation(
                        &state,
                        cred.user_id,
                        cred.device_id,
                        "refresh_token_reuse_detected",
                    )
                    .await
                }
                Ok(Some(_)) => {}
                Err(e) => {
                    tracing::error!(error=%e,device_id=%cred.device_id,"failed to revoke device on refresh token reuse");
                }
            }
        }
        return Err(AppError::Unauthorized);
    }

    if cred.device_revoked_at.is_some() {
        return Err(AppError::Unauthorized);
    }

    enforce(
        &state.rate_limiter,
        TOKEN_REFRESH_AUTHENTICATED_LIMIT,
        &cred.device_id.to_string(),
    )?;

    let issued = state.db.rotate_credential(cred, &state.config).await?;

    Ok(Json(RefreshResponse {
        access_token: issued.access_token,
        refresh_token: issued.refresh_token,
        access_token_expires_at: issued.access_token_expires_at,
    }))
}

async fn list_devices(
    user: crate::auth::extractors::AnyAuthenticatedUser,
    State(state): State<AppState>,
) -> AppResult<Json<Vec<DeviceListEntry>>> {
    let devices = state.db.devices(user.user_id).await?;

    let online = state.notifications().online_device_ids(user.user_id);
    let devices = devices
        .into_iter()
        .map(|device| DeviceListEntry {
            online: device.revoked_at.is_none() && online.contains(&device.id),
            device,
        })
        .collect();

    Ok(Json(devices))
}

/// Largest accepted `envelope`, in bytes of its JSON.
const SEND_TAB_MAX_ENVELOPE_BYTES: usize = 8 * 1024;
/// Raw body cap: the envelope plus the `id` and JSON overhead.
const SEND_TAB_MAX_BODY_BYTES: usize = SEND_TAB_MAX_ENVELOPE_BYTES + 1024;

#[derive(Deserialize)]
struct SendTabRequest {
    id: Uuid,
    envelope: serde_json::Value,
}

#[derive(Serialize)]
struct SendTabResponse {
    delivered: bool,
}

/// Keeps an encrypted envelope for one of the caller's other devices and
/// pushes it over that device's open websocket (docs/protocol.md §12.5).
/// `delivered: false` means it waits for the device to connect. The server
/// can't read the envelope.
async fn send_tab(
    device: AuthenticatedDevice,
    Path(target_id): Path<Uuid>,
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> AppResult<Json<SendTabResponse>> {
    crate::sync::routes::reject_if_protocol_too_old(&headers, &state)?;

    enforce(
        &state.rate_limiter,
        TAB_SEND_LIMIT,
        &device.device_id.to_string(),
    )?;

    if target_id == device.device_id {
        return Err(AppError::Validation(
            "cannot send a tab to this device".into(),
        ));
    }

    // Same answer for another user's device and an unknown one.
    let target_active = state.db.active_device(target_id, device.user_id).await?;
    if !target_active {
        return Err(AppError::NotFound);
    }

    let req: SendTabRequest = serde_json::from_slice(&body)
        .map_err(|_| AppError::Validation("invalid send-tab body".into()))?;
    if !req.envelope.is_object() {
        return Err(AppError::Validation("envelope must be an object".into()));
    }
    let envelope_len = serde_json::to_vec(&req.envelope)
        .map(|v| v.len())
        .unwrap_or(usize::MAX);
    if envelope_len > SEND_TAB_MAX_ENVELOPE_BYTES {
        return Err(AppError::Validation("envelope is too large".into()));
    }

    let link = SentLink {
        id: req.id,
        from_device_id: device.device_id,
        envelope: req.envelope,
    };
    state.db.save_sent_link(target_id, &link).await?;
    let outcome = state
        .notifications()
        .send_tab(device.user_id, target_id, &link);
    Ok(Json(SendTabResponse {
        delivered: outcome == Delivery::Delivered,
    }))
}

/// The calling device opened or dismissed a link sent to it. The same answer
/// for one that is already gone or was never its own.
async fn acknowledge_sent_link(
    device: AuthenticatedDevice,
    Path(id): Path<Uuid>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    crate::sync::routes::reject_if_protocol_too_old(&headers, &state)?;
    enforce(
        &state.rate_limiter,
        TAB_ACKNOWLEDGE_LIMIT,
        &device.device_id.to_string(),
    )?;
    state.db.delete_sent_link(device.device_id, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct RenameRequest {
    name: String,
}

async fn rename_device(
    CsrfProtectedUser(user): CsrfProtectedUser,
    Path(id): Path<Uuid>,
    State(state): State<AppState>,
    Json(req): Json<RenameRequest>,
) -> AppResult<Json<DevicePublic>> {
    validate_device_name(&req.name)?;

    let device = state.db.rename_device(user.user_id, id, req.name).await?;

    Ok(Json(device))
}

async fn revoke_device(
    CsrfProtectedUser(user): CsrfProtectedUser,
    Path(id): Path<Uuid>,
    State(state): State<AppState>,
) -> AppResult<Json<DevicePublic>> {
    let device = revoke(&state, user.user_id, id, "device_revoked")
        .await?
        .ok_or(AppError::NotFound)?;

    Ok(Json(device))
}

/// A device revokes itself (the extension's "Disconnect"), authenticated with
/// its own access token rather than a web session. Without this, disconnecting
/// only forgot the credentials locally: the device row and its refresh token
/// stayed valid, kept holding back compaction, and counted toward the device
/// cap until someone revoked it from the dashboard.
///
/// 204 on success. Afterwards the device's access token is rejected, so a
/// repeat call gets 401, like any other request from a revoked device.
async fn revoke_self(
    device: AuthenticatedDevice,
    State(state): State<AppState>,
) -> AppResult<StatusCode> {
    revoke(
        &state,
        device.user_id,
        device.device_id,
        "device_self_revoked",
    )
    .await?
    .ok_or(AppError::Unauthorized)?;

    Ok(StatusCode::NO_CONTENT)
}

/// All revocation paths invalidate cached grants and sockets only after commit.
async fn revoke(
    state: &AppState,
    user_id: Uuid,
    device_id: Uuid,
    event: &str,
) -> AppResult<Option<DevicePublic>> {
    let Some(device) = state.db.revoke_device(user_id, device_id).await? else {
        return Ok(None);
    };
    after_revocation(state, user_id, device_id, event).await;
    Ok(Some(device))
}

async fn after_revocation(state: &AppState, user_id: Uuid, device_id: Uuid, event: &str) {
    write_device_revocation_cache_entry(
        &state.device_revocation_cache,
        device_id,
        std::time::Instant::now(),
        false,
    );

    state.notifications().disconnect_device(user_id, device_id);
    crate::audit::log(state, Some(user_id), Some(device_id), event).await;
}

/// Must match the `INTERVAL '1 minute'` in `touch_last_seen`.
const LAST_SEEN_TOUCH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

/// Fire-and-forget `touch_last_seen`. Nothing waits on `last_seen_at`, so
/// requests don't pay for it.
///
/// Skips entirely if `last_seen_cache` says the device was touched recently.
/// The cache is empty after a restart, so the SQL guard is still needed.
pub fn touch_last_seen_background(state: &AppState, device_id: Uuid) {
    if let Some(last) = state.last_seen_cache.get(&device_id) {
        if last.elapsed() < LAST_SEEN_TOUCH_INTERVAL {
            return;
        }
    }
    state
        .last_seen_cache
        .insert(device_id, std::time::Instant::now());
    let state = state.clone();
    tokio::spawn(async move {
        state.db.touch_last_seen(device_id).await;
    });
}
