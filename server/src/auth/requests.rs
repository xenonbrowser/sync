//! Login with device (docs/protocol.md §7.4, docs/encryption.md §9.2),
//! modeled on Bitwarden's: a dashboard or a new browser asks to sign in
//! without the password, and an already-connected extension approves it.
//!
//! A `reset` request (docs/encryption.md §9.4) resets a forgotten password
//! and needs two different connected extensions to approve; only the second
//! approval carries the account key.
//!
//! Every approval carries the account's signature of that one request
//! (docs/encryption.md §9.2), which only a holder of the account key can
//! make, so a device's access token alone approves nothing.
//!
//! A dashboard approval only starts a web session; the dashboard never holds
//! the account key. A new-browser approval also carries the account key,
//! encrypted by the approving extension to the requester's one-time public
//! key, so the server never sees it.

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Path, State};
use axum::http::HeaderMap;
use axum::Json;
use axum_extra::extract::CookieJar;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::auth::extractors::{write_web_session_cache_entry, AuthenticatedDevice};
use crate::auth::request_email;
use crate::crypto::{
    approval_signature_valid, generate_opaque_token, hash_password_async, hash_token,
    token_hash_matches, validate_ecdh_public_key,
};
use crate::devices::model::NewDevice;
use crate::devices::routes::{
    user_agent_from_headers, validate_device_info, validate_device_name, validate_kdf_params,
    validate_kdf_salt, validate_wrapped_key,
};
use crate::error::{AppError, AppResult};
use crate::middleware::client_ip::{client_ip, rate_limit_ip_key};
use crate::middleware::rate_limit::{
    enforce, AUTH_REQUEST_DEVICE_LIMIT, AUTH_REQUEST_EMAIL_LIMIT, AUTH_REQUEST_LIMIT,
    AUTH_REQUEST_POLL_LIMIT, AUTH_REQUEST_RESET_LIMIT,
};
use crate::state::AppState;

use super::routes::{finish_login, validate_request_auth_key};

/// How long a request waits for an answer, as in Bitwarden.
const AUTH_REQUEST_TTL_SECS: i64 = 15 * 60;

/// When a request with this ID stops waiting for an answer: the time in its
/// UUIDv7 plus the lifetime. `None` for an ID that is not a UUIDv7.
fn deadline(id: Uuid) -> Option<DateTime<Utc>> {
    if id.get_version() != Some(uuid::Version::SortRand) {
        return None;
    }
    let (secs, nanos) = id.get_timestamp()?.to_unix();
    let created = DateTime::from_timestamp(i64::try_from(secs).ok()?, nanos)?;
    Some(created + Duration::seconds(AUTH_REQUEST_TTL_SECS))
}

/// Upper bound on the encrypted account key an approver sends. A real one
/// (a JSON envelope around a 32-byte key, 24-byte nonce and 16-byte tag, in
/// base64url) is under 200 bytes.
const MAX_ENCRYPTED_ACCOUNT_KEY_LEN: usize = 1024;

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum AuthRequestKind {
    Web,
    Device,
    Reset,
}

impl AuthRequestKind {
    fn as_str(self) -> &'static str {
        match self {
            AuthRequestKind::Web => "web",
            AuthRequestKind::Device => "device",
            AuthRequestKind::Reset => "reset",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateAuthRequest {
    email: String,
    kind: AuthRequestKind,
    public_key: String,
    device_name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateAuthRequestResponse {
    id: Uuid,
    secret: String,
    expires_at: DateTime<Utc>,
}

/// Starts a request and pings the account's connected extensions. The
/// response carries a secret only the requester holds, needed to collect the
/// answer. An unknown email gets the same response with nothing stored, so
/// this can't be used to find out which emails have accounts (as with
/// `prelogin`). Every ID is a UUIDv7 whose time sets the expiry, and a poll
/// that matches no request answers from the ID alone (`poll_auth_request`),
/// so polling an unknown email's request reads like a real one nobody
/// answers: `pending`, then `expired`.
pub(crate) async fn create_auth_request(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<CreateAuthRequest>,
) -> AppResult<Json<CreateAuthRequestResponse>> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(
        &state.rate_limiter,
        AUTH_REQUEST_LIMIT,
        &rate_limit_ip_key(ip),
    )?;

    let email = request_email(&req.email)?;
    enforce(&state.rate_limiter, AUTH_REQUEST_EMAIL_LIMIT, &email)?;

    validate_ecdh_public_key(&req.public_key).map_err(|e| AppError::Validation(e.to_string()))?;
    // Only a new browser registers under a name; a dashboard login has none.
    let device_name = match req.kind {
        AuthRequestKind::Device => {
            let name = req
                .device_name
                .ok_or_else(|| AppError::Validation("deviceName is required".into()))?;
            validate_device_name(&name)?;
            Some(name)
        }
        AuthRequestKind::Web | AuthRequestKind::Reset => None,
    };

    let (secret, secret_hash) = generate_opaque_token();
    let id = Uuid::now_v7();
    let expires_at = deadline(id).expect("a new UUIDv7 has a deadline");

    let user_agent = user_agent_from_headers(&headers);

    let Some(user_id) = state
        .db
        .request_approval(
            &email,
            NewRequest {
                id,
                kind: req.kind.as_str(),
                secret_hash,
                public_key: req.public_key,
                device_name,
                ip: ip.to_string(),
                user_agent,
                expires_at,
            },
        )
        .await?
    else {
        crate::audit::log(&state, None, None, "auth_request_created").await;

        return Ok(Json(CreateAuthRequestResponse {
            id,
            secret,
            expires_at,
        }));
    };

    state.notifications().notify_auth_request(user_id);
    crate::audit::log(&state, Some(user_id), None, "auth_request_created").await;

    Ok(Json(CreateAuthRequestResponse {
        id,
        secret,
        expires_at,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PollAuthRequest {
    secret: String,
    // A new browser's details for its device row. Its name was fixed when
    // the request was created, since that is what the approver saw.
    browser: Option<String>,
    browser_version: Option<String>,
    platform: Option<String>,
    extension_version: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceApprovalResponse {
    device_id: Uuid,
    access_token: String,
    refresh_token: String,
    access_token_expires_at: DateTime<Utc>,
    api_version: &'static str,
    protocol_version: u32,
    minimum_supported_protocol_version: u32,
    // The account key, encrypted by the approver to the request's public
    // key, and the approver's one-time public key needed to decrypt it.
    encrypted_account_key: String,
    approver_public_key: String,
    account_key_version: i32,
}

fn status_only(status: &str) -> Json<serde_json::Value> {
    Json(json!({ "status": status }))
}

fn approved(body: impl Serialize) -> AppResult<Json<serde_json::Value>> {
    let mut value = serde_json::to_value(body).map_err(|e| AppError::Internal(e.into()))?;
    value["status"] = json!("approved");
    Ok(Json(value))
}

/// Collects the answer. `pending`, `denied` and `expired` are plain
/// statuses. An unknown id or a wrong secret reads as `pending` until the
/// id's own deadline, then `expired`, like a request nobody answers; an id
/// that is not a UUIDv7 reads `expired`. An
/// approval is handed out once, then reads as `expired`: for a dashboard it
/// starts a web session (cookies and CSRF token, like login), for a new
/// browser it registers the device and returns its credentials plus the
/// encrypted account key.
pub(crate) async fn poll_auth_request(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    Path(id): Path<String>,
    Json(req): Json<PollAuthRequest>,
) -> AppResult<(CookieJar, Json<serde_json::Value>)> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(
        &state.rate_limiter,
        AUTH_REQUEST_POLL_LIMIT,
        &rate_limit_ip_key(ip),
    )?;

    let Some((id, deadline)) = Uuid::parse_str(&id)
        .ok()
        .and_then(|id| Some((id, deadline(id)?)))
    else {
        return Ok((jar, status_only("expired")));
    };
    let row = state.db.request_status(id).await?;
    let Some(row) = row.filter(|row| token_hash_matches(&req.secret, &row.secret_hash)) else {
        let status = if deadline > Utc::now() {
            "pending"
        } else {
            "expired"
        };
        return Ok((jar, status_only(status)));
    };
    if row.consumed_at.is_some() || row.expires_at <= Utc::now() {
        return Ok((jar, status_only("expired")));
    }
    if row.status != "approved" {
        return Ok((jar, status_only(&row.status)));
    }

    if row.kind == "web" {
        collect_web_approval(&state, jar, headers, id, ip).await
    } else if row.kind == "reset" {
        let body = collect_reset_approval(&state, id).await?;
        Ok((jar, body))
    } else {
        validate_device_info(
            req.browser.as_deref(),
            req.browser_version.as_deref(),
            req.platform.as_deref(),
            req.extension_version.as_deref(),
        )?;
        let body = collect_device_approval(&state, id, req).await?;
        Ok((jar, body))
    }
}

async fn collect_web_approval(
    state: &AppState,
    jar: CookieJar,
    headers: HeaderMap,
    id: Uuid,
    ip: std::net::IpAddr,
) -> AppResult<(CookieJar, Json<serde_json::Value>)> {
    let claimed = state.db.claim_web_login(id).await?;
    let Some(user) = claimed else {
        // Another poll collected it first.
        return Ok((jar, status_only("expired")));
    };

    crate::audit::log(state, Some(user.id), None, "login_with_device_succeeded").await;

    let (jar, Json(auth)) = finish_login(
        state,
        jar,
        headers,
        user.id,
        user.email,
        user.wrapped_account_key,
        user.kdf_salt,
        user.kdf_params,
        user.account_key_version,
        ip,
        None,
    )
    .await?;
    Ok((jar, approved(auth)?))
}

/// A reset approval is read without consuming it: the dashboard decrypts the
/// account key, lets the user pick a new password, and `complete_reset`
/// consumes the request. Only an approved request has key material (the
/// second approval sets it).
async fn collect_reset_approval(state: &AppState, id: Uuid) -> AppResult<Json<serde_json::Value>> {
    let row = state.db.reset_approval(id).await?;
    let Some((Some(encrypted_account_key), Some(approver_public_key))) = row else {
        return Ok(status_only("expired"));
    };
    approved(json!({
        "encryptedAccountKey": encrypted_account_key,
        "approverPublicKey": approver_public_key,
    }))
}

async fn collect_device_approval(
    state: &AppState,
    id: Uuid,
    req: PollAuthRequest,
) -> AppResult<Json<serde_json::Value>> {
    let Some(DeviceApproval {
        user_id,
        issued,
        encrypted_account_key,
        approver_public_key,
        account_key_version,
    }) = state
        .db
        .claim_device_login(id, &state.config, |device_name| NewDevice {
            name: device_name,
            browser: req.browser,
            browser_version: req.browser_version,
            platform: req.platform,
            extension_version: req.extension_version,
        })
        .await?
    else {
        return Ok(status_only("expired"));
    };
    let Some(issued) = issued else {
        crate::audit::log(
            state,
            Some(user_id),
            None,
            "device_registration_limit_reached",
        )
        .await;
        return Err(AppError::Conflict("device_limit_reached".into()));
    };

    crate::audit::log(
        state,
        Some(user_id),
        Some(issued.device_id),
        "device_registered",
    )
    .await;
    crate::audit::log(
        state,
        Some(user_id),
        Some(issued.device_id),
        "login_with_device_succeeded",
    )
    .await;

    approved(DeviceApprovalResponse {
        device_id: issued.device_id,
        access_token: issued.access_token,
        refresh_token: issued.refresh_token,
        access_token_expires_at: issued.access_token_expires_at,
        api_version: "v1",
        protocol_version: state.config.protocol_version,
        minimum_supported_protocol_version: state.config.minimum_supported_protocol_version,
        encrypted_account_key,
        approver_public_key,
        account_key_version,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(sqlx::FromRow)]
pub(crate) struct AuthRequestPublic {
    pub(crate) id: Uuid,
    pub(crate) kind: String,
    pub(crate) public_key: String,
    pub(crate) device_name: Option<String>,
    pub(crate) request_ip: Option<String>,
    pub(crate) user_agent: Option<String>,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) expires_at: DateTime<Utc>,
    /// Devices that have approved so far (only a `reset` request collects
    /// more than one; it needs two).
    pub(crate) approvals: i64,
}

/// The account's unanswered, unexpired requests, for a connected extension
/// to show. The extension derives each one's fingerprint phrase from
/// `publicKey` and the user compares it with the requester's screen.
pub(crate) async fn list_auth_requests(
    device: AuthenticatedDevice,
    State(state): State<AppState>,
) -> AppResult<Json<Vec<AuthRequestPublic>>> {
    enforce(
        &state.rate_limiter,
        AUTH_REQUEST_DEVICE_LIMIT,
        &device.device_id.to_string(),
    )?;

    // A reset request this device already approved stays hidden from it.
    let requests = state.db.pending_requests(&device).await?;

    Ok(Json(requests))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RespondAuthRequest {
    approve: bool,
    approval_signature: Option<String>,
    encrypted_account_key: Option<String>,
    approver_public_key: Option<String>,
}

/// Approves or denies a request on behalf of the account. Every approval
/// must carry the account's signature of this request (docs/encryption.md
/// §9.2), which a device token alone cannot make: without a valid one it is
/// a `403`, audited, and the request stays pending. Approving a new browser
/// must include the account key encrypted to the request's public key; a
/// dashboard approval must not, since the dashboard never holds the account
/// key. `404` once the request is answered or expired.
pub(crate) async fn respond_auth_request(
    device: AuthenticatedDevice,
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Json(req): Json<RespondAuthRequest>,
) -> AppResult<Json<serde_json::Value>> {
    enforce(
        &state.rate_limiter,
        AUTH_REQUEST_DEVICE_LIMIT,
        &device.device_id.to_string(),
    )?;

    let request = state.db.pending_request(device.user_id, id).await?;
    let kind = request.kind.as_str();
    if req.approve
        && !approval_signature_valid(
            request.approval_public_key.as_deref(),
            req.approval_signature.as_deref(),
            id,
            kind,
            &request.public_key,
        )
    {
        crate::audit::log(
            &state,
            Some(device.user_id),
            Some(device.device_id),
            "auth_request_approval_rejected",
        )
        .await;
        return Err(AppError::Forbidden);
    }

    if req.approve && kind == "reset" {
        return approve_reset(&state, &device, id, req).await;
    }

    let (encrypted_account_key, approver_public_key) = if req.approve && kind == "device" {
        let (encrypted_account_key, approver_public_key) = require_key_material(
            req.encrypted_account_key,
            req.approver_public_key,
            "approving a new browser",
        )?;
        (Some(encrypted_account_key), Some(approver_public_key))
    } else {
        if req.encrypted_account_key.is_some() || req.approver_public_key.is_some() {
            return Err(AppError::Validation(
                "only an approved new browser receives the account key".into(),
            ));
        }
        (None, None)
    };

    let status = if req.approve { "approved" } else { "denied" };
    state
        .db
        .respond(
            &device,
            id,
            status,
            encrypted_account_key,
            approver_public_key,
        )
        .await?;

    // The account's other extensions drop the request from their lists.
    state.notifications().notify_auth_request(device.user_id);
    crate::audit::log(
        &state,
        Some(device.user_id),
        Some(device.device_id),
        if req.approve {
            "auth_request_approved"
        } else {
            "auth_request_denied"
        },
    )
    .await;

    Ok(Json(json!({ "ok": true })))
}

/// The approver's encrypted account key and one-time public key, both
/// required and well-formed.
fn require_key_material(
    encrypted_account_key: Option<String>,
    approver_public_key: Option<String>,
    what: &str,
) -> AppResult<(String, String)> {
    let (Some(encrypted_account_key), Some(approver_public_key)) =
        (encrypted_account_key, approver_public_key)
    else {
        return Err(AppError::Validation(format!(
            "{what} needs encryptedAccountKey and approverPublicKey"
        )));
    };
    if encrypted_account_key.is_empty()
        || encrypted_account_key.len() > MAX_ENCRYPTED_ACCOUNT_KEY_LEN
    {
        return Err(AppError::Validation("invalid encryptedAccountKey".into()));
    }
    validate_ecdh_public_key(&approver_public_key)
        .map_err(|e| AppError::Validation(e.to_string()))?;
    Ok((encrypted_account_key, approver_public_key))
}

/// Approves a `reset` request. The first device's approval is only recorded
/// and must carry no key material; the request stays `pending`. A second,
/// different device's approval must carry the account key and makes the
/// request `approved`. One device approving twice is a `409`, and so is a
/// second device that does not count together with the first
/// (docs/encryption.md §9.4): that refusal is audited and leaves the request
/// `pending` for another browser. Locking the
/// request row makes two simultaneous approvals take turns, so exactly one
/// of them is the second.
async fn approve_reset(
    state: &AppState,
    device: &AuthenticatedDevice,
    id: Uuid,
    req: RespondAuthRequest,
) -> AppResult<Json<serde_json::Value>> {
    let first = state
        .db
        .approve_reset(device, id, |first| {
            if first {
                if req.encrypted_account_key.is_some() || req.approver_public_key.is_some() {
                    return Err(AppError::Validation(
                        "the first approval of a password reset carries no key".into(),
                    ));
                }
                return Ok(None);
            }
            require_key_material(
                req.encrypted_account_key,
                req.approver_public_key,
                "the second approval of a password reset",
            )
            .map(Some)
        })
        .await;
    if let Err(AppError::Conflict(code)) = &first {
        if code == APPROVERS_NOT_INDEPENDENT {
            crate::audit::log(
                state,
                Some(device.user_id),
                Some(device.device_id),
                "password_reset_approval_refused",
            )
            .await;
        }
    }
    if first? {
        // The approver's other extensions now show "1 of 2" instead.
        state.notifications().notify_auth_request(device.user_id);
        crate::audit::log(
            state,
            Some(device.user_id),
            Some(device.device_id),
            "password_reset_first_approval",
        )
        .await;
        return Ok(Json(json!({ "ok": true, "approvals": 1 })));
    }

    state.notifications().notify_auth_request(device.user_id);
    crate::audit::log(
        state,
        Some(device.user_id),
        Some(device.device_id),
        "password_reset_second_approval",
    )
    .await;
    Ok(Json(json!({ "ok": true, "approvals": 2 })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompleteResetRequest {
    secret: String,
    new_auth_key: String,
    new_kdf_salt: String,
    new_kdf_params: serde_json::Value,
    new_wrapped_ak: String,
    new_recovery_auth_key: String,
    new_recovery_wrapped_ak: String,
}

/// Finishes a two-device password reset (docs/encryption.md §9.4): the
/// dashboard decrypted the account key from the approval, and wraps it under
/// a new password and a new recovery code. Needs the request's secret, and
/// the request approved, unconsumed, unexpired and approved by two distinct
/// devices that are still active. In one transaction it consumes the request,
/// swaps in the new fields, marks the new recovery code unconfirmed and
/// revokes every web session; device credentials are left alone. An unknown
/// id, a wrong secret and a request that isn't completable are the same `401`.
pub(crate) async fn complete_reset(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<CompleteResetRequest>,
) -> AppResult<axum::http::StatusCode> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(
        &state.rate_limiter,
        AUTH_REQUEST_RESET_LIMIT,
        &rate_limit_ip_key(ip),
    )?;

    validate_request_auth_key(&req.new_auth_key)?;
    validate_request_auth_key(&req.new_recovery_auth_key)?;
    validate_kdf_salt("newKdfSalt", &req.new_kdf_salt)?;
    validate_kdf_params("newKdfParams", &req.new_kdf_params)?;
    validate_wrapped_key("newWrappedAk", &req.new_wrapped_ak)?;
    validate_wrapped_key("newRecoveryWrappedAk", &req.new_recovery_wrapped_ak)?;

    let secret_hash = state.db.reset_secret_hash(id).await?;
    if !secret_hash.is_some_and(|hash| token_hash_matches(&req.secret, &hash)) {
        return Err(AppError::Unauthorized);
    }

    let new_hash = hash_password_async(req.new_auth_key, &state.argon2_semaphore)
        .await
        .map_err(AppError::Internal)?;

    let (user_id, revoked_sessions) = state
        .db
        .complete_reset(
            id,
            super::model::PasswordReset {
                password: super::model::PasswordChange {
                    password_hash: new_hash,
                    kdf_salt: req.new_kdf_salt,
                    kdf_params: req.new_kdf_params,
                    wrapped_ak: req.new_wrapped_ak,
                },
                recovery_hash: hash_token(&req.new_recovery_auth_key),
                recovery_wrapped_ak: req.new_recovery_wrapped_ak,
            },
        )
        .await?;

    // Tombstones, not removals; see `revoke_session`.
    let revoked_at = std::time::Instant::now();
    for session_hash in revoked_sessions {
        write_web_session_cache_entry(&state.web_session_cache, session_hash, revoked_at, None);
    }

    crate::audit::log(&state, Some(user_id), None, "password_reset_by_devices").await;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// A second reset approval from a device that does not count together with
/// the first (`409`).
pub(crate) const APPROVERS_NOT_INDEPENDENT: &str = "approvers_not_independent";

/// How long before a reset request two devices of one enrolment root must
/// both have been created to count as its two approvers (docs/encryption.md
/// §9.4): the time the owner has to notice an unknown browser.
pub(crate) const RESET_APPROVER_MIN_AGE: std::time::Duration =
    std::time::Duration::from_secs(7 * 24 * 60 * 60);

pub(crate) struct NewRequest {
    pub id: Uuid,
    pub kind: &'static str,
    pub secret_hash: String,
    pub public_key: String,
    pub device_name: Option<String>,
    pub ip: String,
    pub user_agent: Option<String>,
    pub expires_at: DateTime<Utc>,
}

/// What answering a pending request checks: its kind, the requester's public
/// key, and the account's approval key (`None` for an account without one).
#[derive(sqlx::FromRow)]
pub(crate) struct PendingRequest {
    pub kind: String,
    pub public_key: String,
    pub approval_public_key: Option<String>,
}

#[derive(sqlx::FromRow)]
pub(crate) struct RequestStatus {
    pub kind: String,
    pub secret_hash: String,
    pub status: String,
    pub expires_at: DateTime<Utc>,
    pub consumed_at: Option<DateTime<Utc>>,
}

pub(crate) struct DeviceApproval {
    pub user_id: Uuid,
    pub issued: Option<crate::devices::model::IssuedDevice>,
    pub encrypted_account_key: String,
    pub approver_public_key: String,
    pub account_key_version: i32,
}
