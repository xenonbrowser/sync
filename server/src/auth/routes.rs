use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{patch, post};
use axum::{Json, Router};
use axum_extra::extract::CookieJar;
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use uuid::Uuid;

use super::model::{PasswordChange, PasswordReset};
use crate::auth::request_email;
use crate::crypto::{
    fake_kdf_salt_for_unknown_email, hash_password_async, hash_token, token_hash_matches,
    validate_approval_public_key, validate_auth_key, verify_password_async,
};
use crate::devices::routes::{validate_kdf_params, validate_kdf_salt, validate_wrapped_key};
use crate::error::{AppError, AppResult};
use crate::middleware::client_ip::{client_ip, rate_limit_ip_key};
use crate::middleware::rate_limit::{
    enforce, ACCOUNT_DELETE_LIMIT, LOGIN_EMAIL_LIMIT, LOGIN_LIMIT, PASSWORD_CHANGE_LIMIT,
    PRELOGIN_EMAIL_LIMIT, PRELOGIN_LIMIT, RECOVERY_CODE_LIMIT, RECOVERY_CONFIRM_LIMIT,
    RECOVER_EMAIL_LIMIT, RECOVER_LIMIT, REGISTER_LIMIT,
};
use crate::state::AppState;

use super::extractors::{
    write_device_revocation_cache_entry, write_web_session_cache_entry, AuthenticatedUser,
    CsrfProtectedUser, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME,
};
use super::model::{RecoveryAccount, UserPublic, WebSessionPublic};
use super::session::{create_session, expired_cookie, revoke_session};

/// Routes that are safe to compress. See [`sensitive_router`] for the others.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/logout", post(logout))
        .route("/me", axum::routing::get(me))
        .route("/password", patch(change_password))
        .route("/recovery-code", patch(regenerate_recovery_code))
        .route("/recovery-code/confirm", post(confirm_recovery_code))
        .route("/sessions", axum::routing::get(list_sessions))
        .route("/sessions/{id}/revoke", post(revoke_session_route))
        .route("/account", axum::routing::delete(delete_account))
}

/// Routes whose response contains the CSRF token or other secret material.
/// `crate::app` mounts them outside `CompressionLayer` to avoid BREACH-style
/// attacks.
pub fn sensitive_router() -> Router<AppState> {
    Router::new()
        .route("/register", post(register))
        .route("/login", post(login))
        .route("/prelogin", post(prelogin))
        .route("/recover/prepare", post(recover_prepare))
        .route("/recover/complete", post(recover_complete))
        .route("/requests", post(super::requests::create_auth_request))
        .route(
            "/requests/{id}/poll",
            post(super::requests::poll_auth_request),
        )
        .route(
            "/requests/{id}/reset",
            post(super::requests::complete_reset),
        )
}

/// Default Argon2id cost for a fresh `kdfParams`, returned for prelogin's
/// enumeration-resistant fake response (docs/encryption.md §2). Real
/// accounts store their own `kdf_params`, generated client-side; the server
/// never chooses them, only checks they are within the bounds the clients
/// accept (`validate_kdf_params`).
fn default_kdf_params() -> serde_json::Value {
    serde_json::json!({ "m": 19456, "t": 2, "p": 1 })
}

/// `authKey` replaces the password on every route that used to receive one
/// (SEC-01): it's what's left after the client derives
/// `M = Argon2id(password, kdfSalt, kdfParams)` and splits it into
/// `authKey` (sent here) and `KEK` (never leaves the client). Rejects
/// anything that isn't exactly 32 bytes of base64url — in particular, a
/// raw password by mistake.
pub(super) fn validate_request_auth_key(auth_key: &str) -> AppResult<()> {
    validate_auth_key(auth_key).map_err(|e| AppError::Validation(e.to_string()))
}

#[derive(Deserialize)]
struct PreloginRequest {
    email: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreloginResponse {
    kdf_salt: String,
    kdf_params: serde_json::Value,
}

/// Returns the KDF material a client needs to derive `M`/`authKey`/`KEK`
/// for `email`, without ever confirming whether that email has an account
/// (docs/encryption.md §2) — an unknown email gets a deterministic fake
/// salt instead of an error, indistinguishable from a real one to the
/// caller.
async fn prelogin(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<PreloginRequest>,
) -> AppResult<Json<PreloginResponse>> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(&state.rate_limiter, PRELOGIN_LIMIT, &rate_limit_ip_key(ip))?;

    let email = request_email(&req.email)?;
    enforce(&state.rate_limiter, PRELOGIN_EMAIL_LIMIT, &email)?;

    let user = state.db.prelogin(&email).await?;

    let (kdf_salt, kdf_params) = match user {
        Some(fields) => fields,
        None => (
            fake_kdf_salt_for_unknown_email(&state.config.jwt_signing_key, &email),
            default_kdf_params(),
        ),
    };

    Ok(Json(PreloginResponse {
        kdf_salt,
        kdf_params,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterRequest {
    email: String,
    auth_key: String,
    kdf_salt: String,
    kdf_params: serde_json::Value,
    wrapped_ak: String,
    /// Derived from the recovery code the dashboard shows once at
    /// registration (docs/encryption.md §9.1), stored as `hash_token`.
    recovery_auth_key: String,
    /// The account key wrapped under the recovery code's `recoveryKek`.
    recovery_wrapped_ak: String,
    /// Verifies every approval's signature (docs/encryption.md §9.2). Set
    /// only here; nothing replaces it.
    approval_public_key: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AuthResponse {
    user: UserPublic,
    csrf_token: String,
    wrapped_ak: String,
    kdf_salt: String,
    kdf_params: serde_json::Value,
    account_key_version: i32,
}

async fn register(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(req): Json<RegisterRequest>,
) -> AppResult<(CookieJar, Json<AuthResponse>)> {
    // Real client IP, even behind nginx (see middleware::client_ip).
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(&state.rate_limiter, REGISTER_LIMIT, &rate_limit_ip_key(ip))?;

    // After the rate limit, before any validation or Argon2 work, so a closed
    // instance can't be made to burn CPU by registration attempts.
    if !state.config.allow_registration {
        return Err(AppError::RegistrationDisabled);
    }

    let email = request_email(&req.email)?;
    if !email.contains('@') {
        return Err(AppError::Validation("invalid email".into()));
    }
    validate_request_auth_key(&req.auth_key)?;
    validate_request_auth_key(&req.recovery_auth_key)?;
    validate_kdf_salt("kdfSalt", &req.kdf_salt)?;
    validate_kdf_params("kdfParams", &req.kdf_params)?;
    validate_wrapped_key("wrappedAk", &req.wrapped_ak)?;
    validate_wrapped_key("recoveryWrappedAk", &req.recovery_wrapped_ak)?;
    validate_approval_public_key(&req.approval_public_key)
        .map_err(|e| AppError::Validation(e.to_string()))?;

    let password_hash = hash_password_async(req.auth_key.clone(), &state.argon2_semaphore)
        .await
        .map_err(AppError::Internal)?;

    let Some(user) = state
        .db
        .register(
            &email,
            PasswordReset {
                password: PasswordChange {
                    password_hash,
                    kdf_salt: req.kdf_salt,
                    kdf_params: req.kdf_params,
                    wrapped_ak: req.wrapped_ak,
                },
                recovery_hash: hash_token(&req.recovery_auth_key),
                recovery_wrapped_ak: req.recovery_wrapped_ak,
            },
            &req.approval_public_key,
        )
        .await?
    else {
        let existing = state.db.account_id(&email).await?;
        crate::audit::log(&state, existing, None, "registration_duplicate_attempt").await;
        return Err(AppError::Validation("registration failed".into()));
    };

    crate::audit::log(&state, Some(user.id), None, "account_registered").await;

    finish_login(
        &state,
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
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginRequest {
    email: String,
    auth_key: String,
}

async fn login(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(req): Json<LoginRequest>,
) -> AppResult<(CookieJar, Json<AuthResponse>)> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(&state.rate_limiter, LOGIN_LIMIT, &rate_limit_ip_key(ip))?;

    // Per-account limit, so guesses spread across many IPs are still
    // throttled. Checked before the DB lookup and Argon2 to save CPU.
    let email = request_email(&req.email)?;
    enforce(&state.rate_limiter, LOGIN_EMAIL_LIMIT, &email)?;

    validate_request_auth_key(&req.auth_key)?;

    let user = state.db.login_account(&email).await?;

    let Some((user, password_hash)) = user else {
        // Constant-shape response: don't leak whether the email exists.
        let _ = hash_password_async(
            "dummy-to-equalize-timing".to_string(),
            &state.argon2_semaphore,
        )
        .await;
        crate::audit::log(&state, None, None, "login_failed").await;
        return Err(AppError::Unauthorized);
    };

    if !verify_password_async(req.auth_key, password_hash.clone(), &state.argon2_semaphore).await {
        crate::audit::log(&state, Some(user.id), None, "login_failed").await;
        return Err(AppError::Unauthorized);
    }

    let user_id = user.id;
    let response = finish_login(
        &state,
        jar,
        headers,
        user.id,
        user.email,
        user.wrapped_account_key,
        user.kdf_salt,
        user.kdf_params,
        user.account_key_version,
        ip,
        Some(&password_hash),
    )
    .await;
    let event = match response {
        // The password changed after it was verified.
        Err(AppError::Unauthorized) => "login_failed",
        _ => "login_succeeded",
    };
    crate::audit::log(&state, Some(user_id), None, event).await;
    response
}

/// Starts a web session and builds the login response. Shared by register,
/// login, and an approved login-with-device request (`super::requests`).
/// Login passes the stored hash it verified as `verified_password`, so a
/// password change that lands during the check refuses the session.
#[allow(clippy::too_many_arguments)]
pub(super) async fn finish_login(
    state: &AppState,
    jar: CookieJar,
    headers: HeaderMap,
    user_id: uuid::Uuid,
    email: String,
    wrapped_ak: String,
    kdf_salt: String,
    kdf_params: serde_json::Value,
    account_key_version: i32,
    ip: std::net::IpAddr,
    verified_password: Option<&str>,
) -> AppResult<(CookieJar, Json<AuthResponse>)> {
    let user_agent = crate::devices::routes::user_agent_from_headers(&headers);

    let (session_cookie, csrf_cookie) = create_session(
        state,
        user_id,
        user_agent,
        Some(ip.to_string()),
        verified_password,
    )
    .await?;

    let csrf_value = csrf_cookie.value().to_string();
    let jar = jar.add(session_cookie).add(csrf_cookie);

    Ok((
        jar,
        Json(AuthResponse {
            user: UserPublic { id: user_id, email },
            csrf_token: csrf_value,
            wrapped_ak,
            kdf_salt,
            kdf_params,
            account_key_version,
        }),
    ))
}

async fn logout(
    State(state): State<AppState>,
    CsrfProtectedUser(_user): CsrfProtectedUser,
    jar: CookieJar,
) -> AppResult<(axum::http::StatusCode, CookieJar)> {
    if let Some(cookie) = jar.get(SESSION_COOKIE_NAME) {
        // `revoke_session` updates the cache. Don't `.remove()` here first,
        // or a stale in-flight read could re-add the session.
        revoke_session(&state, cookie.value()).await?;
    }
    let jar = jar
        .add(expired_cookie(SESSION_COOKIE_NAME))
        .add(expired_cookie(CSRF_COOKIE_NAME));
    // 204, so clients don't try to parse an empty JSON body.
    Ok((StatusCode::NO_CONTENT, jar))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteAccountRequest {
    auth_key: String,
}

/// Permanently deletes the account and everything under it.
///
/// Needs a session with a valid CSRF token *and* the current `authKey`: a
/// stolen session cookie alone must not be enough to destroy the account.
/// The database side is [`delete_user`]. What the cascade can't reach is
/// process memory, which is purged afterwards so no cached session or device
/// token keeps working for up to its cache TTL.
async fn delete_account(
    CsrfProtectedUser(user): CsrfProtectedUser,
    State(state): State<AppState>,
    jar: CookieJar,
    Json(req): Json<DeleteAccountRequest>,
) -> AppResult<(StatusCode, CookieJar)> {
    enforce(
        &state.rate_limiter,
        ACCOUNT_DELETE_LIMIT,
        &user.user_id.to_string(),
    )?;

    validate_request_auth_key(&req.auth_key)?;

    let password_hash = state.db.password_hash(user.user_id).await?;

    if !verify_password_async(req.auth_key, password_hash, &state.argon2_semaphore).await {
        crate::audit::log(&state, Some(user.user_id), None, "account_delete_failed").await;
        return Err(AppError::Unauthorized);
    }

    let Some(deleted) = state
        .db
        .delete_user(user.user_id, "account_deleted")
        .await?
    else {
        // A concurrent delete of this same account won the race.
        return Err(AppError::Unauthorized);
    };

    // Tombstones, not removals, with an `as_of` taken after the commit: a
    // slower in-flight auth check that read the rows before the delete must
    // not be able to re-cache them as valid (same rule as `revoke_session`).
    let purged_at = std::time::Instant::now();
    for session_hash in deleted.session_hashes {
        write_web_session_cache_entry(&state.web_session_cache, session_hash, purged_at, None);
    }
    for device_id in deleted.device_ids {
        write_device_revocation_cache_entry(
            &state.device_revocation_cache,
            device_id,
            purged_at,
            false,
        );
        state
            .notifications()
            .disconnect_device(user.user_id, device_id);
        // These two maps are never swept and are otherwise bounded by the
        // number of devices, so dropped devices must leave them.
        state.upload_locks.remove(&device_id);
        state.last_seen_cache.remove(&device_id);
    }

    let jar = jar
        .add(expired_cookie(SESSION_COOKIE_NAME))
        .add(expired_cookie(CSRF_COOKIE_NAME));
    Ok((StatusCode::NO_CONTENT, jar))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MeResponse {
    #[serde(flatten)]
    user: UserPublic,
    wrapped_ak: String,
    kdf_salt: String,
    kdf_params: serde_json::Value,
    account_key_version: i32,
    /// Whether the user has proved they hold the current recovery code
    /// (docs/encryption.md §9.1). A flag, not a secret.
    recovery_code_confirmed: bool,
}

/// Also returns the account's wrapped-key material (docs/encryption.md §2):
/// the web dashboard needs it to re-derive/rewrap the account key for a
/// password change after a page reload, when nothing from the original
/// login response is still held in memory. Safe to hand back to the
/// account's own authenticated session — it's exactly what login/register
/// already return, and it's meaningless without the password to unwrap it.
async fn me(user: AuthenticatedUser, State(state): State<AppState>) -> AppResult<Json<MeResponse>> {
    let (wrapped_account_key, kdf_salt, kdf_params, account_key_version, recovery_code_confirmed) =
        state.db.account_details(user.user_id).await?;

    Ok(Json(MeResponse {
        user: UserPublic {
            id: user.user_id,
            email: user.email,
        },
        wrapped_ak: wrapped_account_key,
        kdf_salt,
        kdf_params,
        account_key_version,
        recovery_code_confirmed,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangePasswordRequest {
    current_auth_key: String,
    new_auth_key: String,
    new_kdf_salt: String,
    new_kdf_params: serde_json::Value,
    new_wrapped_ak: String,
}

/// Rewraps the account key under a fresh `authKey`/`KEK` derived from the
/// new password (`account_key_version`, and therefore the account key
/// itself, is untouched — see docs/encryption.md §4) and revokes every
/// other web session for the account in the same transaction (SEC-10: a
/// stolen session cookie must not keep working after the password changes).
/// Device credentials are unaffected — a device only loses access once it's
/// explicitly revoked or reconnects with the old `authKey` and fails.
async fn change_password(
    CsrfProtectedUser(user): CsrfProtectedUser,
    State(state): State<AppState>,
    jar: CookieJar,
    Json(req): Json<ChangePasswordRequest>,
) -> AppResult<Json<serde_json::Value>> {
    enforce(
        &state.rate_limiter,
        PASSWORD_CHANGE_LIMIT,
        &user.user_id.to_string(),
    )?;

    validate_request_auth_key(&req.current_auth_key)?;
    validate_request_auth_key(&req.new_auth_key)?;
    // Same checks as at registration: a malformed salt or out-of-bounds
    // params stored here would lock the account out, since every client
    // refuses to derive keys from them.
    validate_kdf_salt("newKdfSalt", &req.new_kdf_salt)?;
    validate_kdf_params("newKdfParams", &req.new_kdf_params)?;
    validate_wrapped_key("newWrappedAk", &req.new_wrapped_ak)?;

    let password_hash = state.db.password_hash(user.user_id).await?;

    if !verify_password_async(req.current_auth_key, password_hash, &state.argon2_semaphore).await {
        crate::audit::log(&state, Some(user.user_id), None, "password_change_failed").await;
        return Err(AppError::Unauthorized);
    }

    let new_hash = hash_password_async(req.new_auth_key, &state.argon2_semaphore)
        .await
        .map_err(AppError::Internal)?;

    // The current session must stay valid — everything *else* gets revoked.
    let current_session_hash = jar
        .get(SESSION_COOKIE_NAME)
        .map(|c| crate::crypto::hash_token(c.value()));

    let revoked_sessions = state
        .db
        .change_password(
            user.user_id,
            PasswordChange {
                password_hash: new_hash,
                kdf_salt: req.new_kdf_salt,
                kdf_params: req.new_kdf_params,
                wrapped_ak: req.new_wrapped_ak,
            },
            current_session_hash,
        )
        .await?;

    let revoked_at = std::time::Instant::now();
    for session_hash in revoked_sessions {
        super::extractors::write_web_session_cache_entry(
            &state.web_session_cache,
            session_hash,
            revoked_at,
            None,
        );
    }

    crate::audit::log(&state, Some(user.user_id), None, "password_changed").await;

    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegenerateRecoveryCodeRequest {
    current_auth_key: String,
    recovery_auth_key: String,
    recovery_wrapped_ak: String,
}

/// Replaces the recovery code (docs/encryption.md §9.1): the dashboard
/// generated a new one, derived its `recoveryAuthKey`/`recoveryKek`, and
/// re-wrapped the account key it unwrapped with the current password. Needs
/// the current `authKey` as well as the session, like `change_password`, so
/// a stolen session cookie can't swap in a code the attacker knows. The old
/// code stops working.
async fn regenerate_recovery_code(
    CsrfProtectedUser(user): CsrfProtectedUser,
    State(state): State<AppState>,
    Json(req): Json<RegenerateRecoveryCodeRequest>,
) -> AppResult<Json<serde_json::Value>> {
    enforce(
        &state.rate_limiter,
        RECOVERY_CODE_LIMIT,
        &user.user_id.to_string(),
    )?;

    validate_request_auth_key(&req.current_auth_key)?;
    validate_request_auth_key(&req.recovery_auth_key)?;
    validate_wrapped_key("recoveryWrappedAk", &req.recovery_wrapped_ak)?;

    let password_hash = state.db.password_hash(user.user_id).await?;

    if !verify_password_async(req.current_auth_key, password_hash, &state.argon2_semaphore).await {
        crate::audit::log(
            &state,
            Some(user.user_id),
            None,
            "recovery_code_regenerate_failed",
        )
        .await;
        return Err(AppError::Unauthorized);
    }

    // A new code is unconfirmed until the user types it back, in the same
    // statement that replaces it.
    state
        .db
        .replace_recovery(
            user.user_id,
            hash_token(&req.recovery_auth_key),
            &req.recovery_wrapped_ak,
        )
        .await?;

    crate::audit::log(
        &state,
        Some(user.user_id),
        None,
        "recovery_code_regenerated",
    )
    .await;

    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfirmRecoveryCodeRequest {
    recovery_auth_key: String,
}

/// Records that the user holds the current recovery code: the dashboard
/// derived `recoveryAuthKey` from what they typed back, and it must match the
/// stored hash (compared in constant time). Sets a flag only; nothing new is
/// stored. A wrong key, including a stale code, is a `401`.
async fn confirm_recovery_code(
    CsrfProtectedUser(user): CsrfProtectedUser,
    State(state): State<AppState>,
    Json(req): Json<ConfirmRecoveryCodeRequest>,
) -> AppResult<Json<serde_json::Value>> {
    enforce(
        &state.rate_limiter,
        RECOVERY_CONFIRM_LIMIT,
        &user.user_id.to_string(),
    )?;
    validate_request_auth_key(&req.recovery_auth_key)?;

    let hash = state.db.recovery_hash(user.user_id).await?;
    if !token_hash_matches(&req.recovery_auth_key, &hash) {
        crate::audit::log(
            &state,
            Some(user.user_id),
            None,
            "recovery_code_confirm_failed",
        )
        .await;
        return Err(AppError::Unauthorized);
    }

    // Matching on the hash keeps a confirm that raced a regeneration from
    // marking the new code confirmed.
    state.db.confirm_recovery(user.user_id, hash).await?;

    crate::audit::log(&state, Some(user.user_id), None, "recovery_code_confirmed").await;

    Ok(Json(serde_json::json!({ "ok": true })))
}

/// The account behind `email` if `recovery_auth_key` matches its recovery
/// code, or `None` for an unknown email and a wrong code alike. A failure on
/// a real account is audited against it.
async fn verify_recovery_code(
    state: &AppState,
    email: &str,
    recovery_auth_key: &str,
) -> AppResult<Option<RecoveryAccount>> {
    let account = state.db.recovery_account(email).await?;

    match account {
        Some(account) if token_hash_matches(recovery_auth_key, &account.recovery_auth_hash) => {
            Ok(Some(account))
        }
        other => {
            crate::audit::log(
                state,
                other.map(|account| account.id),
                None,
                "password_recovery_failed",
            )
            .await;
            Ok(None)
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoverPrepareRequest {
    email: String,
    recovery_auth_key: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoverPrepareResponse {
    recovery_wrapped_ak: String,
}

/// Step 1 of a password reset with the recovery code (docs/encryption.md
/// §9.1): hands back the account key wrapped under the code's
/// `recoveryKek`, so the dashboard can unwrap it locally. An unknown email
/// and a wrong code are the same `401`.
async fn recover_prepare(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<RecoverPrepareRequest>,
) -> AppResult<Json<RecoverPrepareResponse>> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(&state.rate_limiter, RECOVER_LIMIT, &rate_limit_ip_key(ip))?;

    let email = request_email(&req.email)?;
    enforce(&state.rate_limiter, RECOVER_EMAIL_LIMIT, &email)?;

    validate_request_auth_key(&req.recovery_auth_key)?;

    let Some(account) = verify_recovery_code(&state, &email, &req.recovery_auth_key).await? else {
        return Err(AppError::Unauthorized);
    };

    Ok(Json(RecoverPrepareResponse {
        recovery_wrapped_ak: account.recovery_wrapped_account_key,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoverCompleteRequest {
    email: String,
    recovery_auth_key: String,
    new_auth_key: String,
    new_kdf_salt: String,
    new_kdf_params: serde_json::Value,
    new_wrapped_ak: String,
    new_recovery_auth_key: String,
    new_recovery_wrapped_ak: String,
}

/// Step 2 of a password reset with the recovery code: checks the code again
/// (nothing is kept between the two steps), then in one transaction swaps
/// in the new password's fields **and a new recovery code** (each code works
/// once) and revokes every web session. The account key itself is unchanged,
/// so all synced data stays readable. Device credentials are left alone, as
/// on a password change.
async fn recover_complete(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<RecoverCompleteRequest>,
) -> AppResult<StatusCode> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(&state.rate_limiter, RECOVER_LIMIT, &rate_limit_ip_key(ip))?;

    let email = request_email(&req.email)?;
    enforce(&state.rate_limiter, RECOVER_EMAIL_LIMIT, &email)?;

    validate_request_auth_key(&req.recovery_auth_key)?;
    validate_request_auth_key(&req.new_auth_key)?;
    validate_request_auth_key(&req.new_recovery_auth_key)?;
    validate_kdf_salt("newKdfSalt", &req.new_kdf_salt)?;
    validate_kdf_params("newKdfParams", &req.new_kdf_params)?;
    validate_wrapped_key("newWrappedAk", &req.new_wrapped_ak)?;
    validate_wrapped_key("newRecoveryWrappedAk", &req.new_recovery_wrapped_ak)?;

    let Some(account) = verify_recovery_code(&state, &email, &req.recovery_auth_key).await? else {
        return Err(AppError::Unauthorized);
    };

    let new_hash = hash_password_async(req.new_auth_key, &state.argon2_semaphore)
        .await
        .map_err(AppError::Internal)?;

    let revoked_sessions = state
        .db
        .recover(
            &account,
            PasswordReset {
                password: PasswordChange {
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

    crate::audit::log(&state, Some(account.id), None, "password_recovered").await;

    Ok(StatusCode::NO_CONTENT)
}

async fn list_sessions(
    user: AuthenticatedUser,
    jar: CookieJar,
    State(state): State<AppState>,
) -> AppResult<Json<Vec<WebSessionPublic>>> {
    let current_hash = jar
        .get(SESSION_COOKIE_NAME)
        .map(|c| crate::crypto::hash_token(c.value()));

    let sessions = state.db.web_sessions(user.user_id, current_hash).await?;

    Ok(Json(sessions))
}

async fn revoke_session_route(
    CsrfProtectedUser(user): CsrfProtectedUser,
    Path(id): Path<Uuid>,
    State(state): State<AppState>,
) -> AppResult<Json<serde_json::Value>> {
    let session_hash = state.db.revoke_web_session(user.user_id, id).await?;

    // Tombstone, not `.remove()`; see `revoke_session`.
    super::extractors::write_web_session_cache_entry(
        &state.web_session_cache,
        session_hash,
        std::time::Instant::now(),
        None,
    );

    crate::audit::log(&state, Some(user.user_id), None, "web_session_revoked").await;

    Ok(Json(serde_json::json!({ "ok": true })))
}
