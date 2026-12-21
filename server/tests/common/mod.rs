//! Shared test-only helpers for the integration suite.
//!
//! `authKey` (SEC-01) is an opaque 32-byte secret as far as the server is
//! concerned — it's derived client-side (Argon2id + HKDF) from the account
//! password, and the server never re-derives or validates it against
//! anything. Tests therefore don't need real KDF logic: any 32 bytes,
//! base64url-encoded (no padding), is a valid `authKey`. The server only
//! checks the shape of `kdf_salt` (16 bytes of base64url), `kdf_params`
//! (bounded `m`/`t`/`p`) and `wrapped_ak` (a length cap), so fixed
//! placeholders of the right shape are fine.

use sha2::{Digest, Sha256};

/// A deterministic, valid `authKey` for `seed` — 32 bytes (SHA-256 of the
/// seed string), base64url-encoded with no padding. Deterministic so tests
/// that log in with "the same password" twice can just reuse the same seed.
#[allow(dead_code)]
pub fn test_auth_key(seed: &str) -> String {
    let digest = Sha256::digest(seed.as_bytes());
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, digest)
}

/// Placeholder `kdfSalt` for tests: bytes 0..16, base64url without padding,
/// the shape the server requires of a real salt.
#[allow(dead_code)]
pub fn test_kdf_salt() -> &'static str {
    "AAECAwQFBgcICQoLDA0ODw"
}

/// Placeholder `kdfParams` for tests — opaque to the server, must be valid JSON.
#[allow(dead_code)]
pub fn test_kdf_params() -> serde_json::Value {
    serde_json::json!({ "m": 19456, "t": 2, "p": 1 })
}

/// Placeholder `wrappedAk` for tests — opaque to the server.
#[allow(dead_code)]
pub fn test_wrapped_ak() -> &'static str {
    "test-wrapped-account-key"
}

/// The `recoveryAuthKey` every test registration uses. Like `authKey`, any
/// 32 bytes of base64url pass; a test that recovers an account derives
/// other codes with `test_auth_key`.
#[allow(dead_code)]
pub fn test_recovery_auth_key() -> String {
    test_auth_key("test recovery code")
}

/// Placeholder `recoveryWrappedAk` for tests — opaque to the server.
#[allow(dead_code)]
pub fn test_recovery_wrapped_ak() -> &'static str {
    "test-recovery-wrapped-account-key"
}

/// The account key (AK) every test account stands for. The server never sees
/// it; tests use it only for what an extension holding it would make: the
/// approval key and approval signatures (docs/encryption.md §9.2).
#[allow(dead_code)]
pub const TEST_ACCOUNT_KEY: [u8; 32] = [7; 32];

/// The Ed25519 key pair whose seed is HKDF-SHA256(AK, "xenonsync-approval-v1").
fn approval_key_pair(account_key: &[u8]) -> ring::signature::Ed25519KeyPair {
    let mut seed = [0u8; 32];
    ring::hkdf::Salt::new(ring::hkdf::HKDF_SHA256, &[])
        .extract(account_key)
        .expand(&[b"xenonsync-approval-v1"], ring::hkdf::HKDF_SHA256)
        .and_then(|okm| okm.fill(&mut seed))
        .expect("HKDF yields 32 bytes");
    ring::signature::Ed25519KeyPair::from_seed_unchecked(&seed).expect("any 32 bytes are a seed")
}

/// `approvalPublicKey` for `TEST_ACCOUNT_KEY`, as the dashboard registers it.
#[allow(dead_code)]
pub fn test_approval_public_key() -> String {
    use ring::signature::KeyPair;
    let key_pair = approval_key_pair(&TEST_ACCOUNT_KEY);
    base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        key_pair.public_key(),
    )
}

/// `approvalSignature` an extension holding `account_key` sends to approve
/// request `request_id` of `kind` with `requester_public_key`.
#[allow(dead_code)]
pub fn approval_signature(
    account_key: &[u8],
    request_id: &str,
    kind: &str,
    requester_public_key: &str,
) -> String {
    let message = format!("xenonsync-approval-v1\n{request_id}\n{kind}\n{requester_public_key}");
    let signature = approval_key_pair(account_key).sign(message.as_bytes());
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, signature)
}

/// [`approval_signature`] by the holder of `TEST_ACCOUNT_KEY`.
#[allow(dead_code)]
pub fn test_approval_signature(request_id: &str, kind: &str, requester_public_key: &str) -> String {
    approval_signature(&TEST_ACCOUNT_KEY, request_id, kind, requester_public_key)
}

/// Request body for `POST /auth/register`. `password_seed` is a label for
/// [`test_auth_key`]: the same seed logs in with "the same password".
#[allow(dead_code)]
pub fn test_registration(email: &str, password_seed: &str) -> serde_json::Value {
    serde_json::json!({
        "email": email,
        "authKey": test_auth_key(password_seed),
        "kdfSalt": test_kdf_salt(),
        "kdfParams": test_kdf_params(),
        "wrappedAk": test_wrapped_ak(),
        "recoveryAuthKey": test_recovery_auth_key(),
        "recoveryWrappedAk": test_recovery_wrapped_ak(),
        "approvalPublicKey": test_approval_public_key(),
    })
}
