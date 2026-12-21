use argon2::{Argon2, PasswordHasher, PasswordVerifier};
use hmac::{Hmac, KeyInit, Mac};
use rand::Rng;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tokio::sync::Semaphore;

/// Max Argon2 jobs running at once, process-wide. Each one burns tens of ms
/// of CPU, so a burst of logins could otherwise pin every core. Extra
/// requests wait for a permit.
pub const ARGON2_CONCURRENCY_LIMIT: usize = 4;

/// Hash a password with Argon2id using a fresh random salt.
pub fn hash_password(password: &str) -> anyhow::Result<String> {
    let hash = Argon2::default()
        .hash_password(password.as_bytes())
        .map_err(|e| anyhow::anyhow!("password hashing failed: {e}"))?;
    Ok(hash.to_string())
}

/// Verify a password against a stored Argon2id hash.
pub fn verify_password(password: &str, hash: &str) -> bool {
    Argon2::default()
        .verify_password(password.as_bytes(), hash)
        .is_ok()
}

/// Runs `job` on the blocking pool under an `ARGON2_CONCURRENCY_LIMIT` permit.
/// The permit moves into the blocking task, so it is released when the job
/// finishes, not when the caller's future is dropped: a blocking task can't
/// be cancelled, and a disconnecting client must not free a slot for the next
/// hash while its own keeps running. Errors if the semaphore is closed or the
/// job panics.
async fn run_with_argon2_permit<T: Send + 'static>(
    semaphore: &Arc<Semaphore>,
    job: impl FnOnce() -> T + Send + 'static,
) -> anyhow::Result<T> {
    let permit = semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| anyhow::anyhow!("argon2 semaphore is closed"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        job()
    })
    .await
    .map_err(|e| anyhow::anyhow!("password hashing task panicked: {e}"))
}

/// Runs `hash_password` on the blocking pool so the CPU-heavy hash doesn't
/// stall a Tokio worker. Holds an `ARGON2_CONCURRENCY_LIMIT` permit while it runs.
pub async fn hash_password_async(
    password: String,
    semaphore: &Arc<Semaphore>,
) -> anyhow::Result<String> {
    run_with_argon2_permit(semaphore, move || hash_password(&password)).await?
}

/// Async version of `verify_password`; see `hash_password_async`.
/// A closed semaphore or a panic in the task counts as a failed check.
pub async fn verify_password_async(
    password: String,
    hash: String,
    semaphore: &Arc<Semaphore>,
) -> bool {
    run_with_argon2_permit(semaphore, move || verify_password(&password, &hash))
        .await
        .unwrap_or(false)
}

/// Generate a cryptographically secure random opaque token, returned as a
/// URL-safe base64 string for transport and a SHA-256 hash for storage.
pub fn generate_opaque_token() -> (String, String) {
    let token = random_urlsafe_token::<32>();
    let hash = hash_token(&token);
    (token, hash)
}

/// `N` cryptographically secure random bytes as URL-safe base64 (no padding).
pub fn random_urlsafe_token<const N: usize>() -> String {
    let mut bytes = [0u8; N];
    rand::rng().fill_bytes(&mut bytes);
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
}

/// Deterministic hash of an opaque token for storage/lookup (never store the
/// raw token itself).
pub fn hash_token(token: &str) -> String {
    use std::fmt::Write;

    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    // Lowercase hex, the format already stored in `session_hash` and
    // `credential_hash`.
    hasher
        .finalize()
        .iter()
        .fold(String::with_capacity(64), |mut hex, byte| {
            write!(hex, "{byte:02x}").expect("writing to a String cannot fail");
            hex
        })
}

/// The `authKey` the client sends instead of a password (SEC-01, docs/
/// encryption.md §2) must be exactly 32 bytes, base64url-encoded, no
/// padding — the same shape `toB64`/`fromB64` in the extension/web crypto
/// modules produce. Anything else means the caller sent something that
/// isn't an authKey (most importantly: a raw password by mistake), so this
/// is checked before the value ever reaches Argon2.
pub fn validate_auth_key(auth_key: &str) -> anyhow::Result<()> {
    let decoded =
        base64::Engine::decode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, auth_key)
            .map_err(|_| anyhow::anyhow!("authKey must be base64url-encoded"))?;
    if decoded.len() != 32 {
        return Err(anyhow::anyhow!("authKey must decode to exactly 32 bytes"));
    }
    Ok(())
}

/// Whether `token` hashes to `stored_hash` (a [`hash_token`] value),
/// compared in constant time. For secrets checked after a lookup by some
/// other key (an email, a request id) rather than by the hash itself.
pub fn token_hash_matches(token: &str, stored_hash: &str) -> bool {
    constant_time_eq(hash_token(token).as_bytes(), stored_hash.as_bytes())
}

/// Whether `a` equals `b`, in time that depends only on their lengths.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// Domain-separation label for the web session cookie MAC. Changing it
/// signs out every web session.
const WEB_SESSION_MAC_LABEL: &[u8] = b"xenonsync-web-session-mac-v1";

/// The tag a web session cookie carries after its id: base64url (no
/// padding) of HMAC-SHA256 over the id under a labelled subkey.
fn web_session_tag(jwt_signing_key: &[u8], id: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(&derive_subkey(jwt_signing_key, WEB_SESSION_MAC_LABEL))
            .expect("HMAC accepts a key of any length");
    mac.update(id.as_bytes());
    base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        mac.finalize().into_bytes(),
    )
}

/// A new web session cookie value, `<id>.<tag>`, and its [`hash_token`]
/// for storage. The tag lets [`web_session_tag_verifies`] refuse a forged
/// cookie without a database lookup (docs/security.md §5).
pub fn generate_web_session_token(jwt_signing_key: &[u8]) -> (String, String) {
    let id = random_urlsafe_token::<32>();
    let token = format!("{id}.{}", web_session_tag(jwt_signing_key, &id));
    let hash = hash_token(&token);
    (token, hash)
}

/// Whether a session cookie value carries the tag this server gives its id.
/// A valid tag only means this server minted the cookie: the session must
/// still be looked up.
pub fn web_session_tag_verifies(jwt_signing_key: &[u8], token: &str) -> bool {
    token.split_once('.').is_some_and(|(id, tag)| {
        constant_time_eq(
            web_session_tag(jwt_signing_key, id).as_bytes(),
            tag.as_bytes(),
        )
    })
}

/// A login-with-device public key (docs/encryption.md §9.2) must be an
/// uncompressed ECDH P-256 point as WebCrypto exports it in `raw` format:
/// 65 bytes starting with `0x04`, base64url-encoded with no padding. Only
/// the shape is checked; the clients import it and would reject a point
/// that isn't on the curve.
pub fn validate_ecdh_public_key(public_key: &str) -> anyhow::Result<()> {
    let decoded = base64::Engine::decode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        public_key,
    )
    .map_err(|_| anyhow::anyhow!("publicKey must be base64url-encoded"))?;
    if decoded.len() != 65 || decoded[0] != 0x04 {
        return Err(anyhow::anyhow!(
            "publicKey must be an uncompressed P-256 point (65 bytes)"
        ));
    }
    Ok(())
}

/// A purpose-specific subkey of the server's signing key: HMAC-SHA256 of
/// `label` under `jwt_signing_key`. Each use of the signing key outside JWTs
/// takes its own label, so no output can coincide with another use (F-05).
fn derive_subkey(jwt_signing_key: &[u8], label: &[u8]) -> [u8; 32] {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(jwt_signing_key).expect("HMAC accepts a key of any length");
    mac.update(label);
    mac.finalize().into_bytes().into()
}

/// Domain-separation label of the approval key and of the messages it signs
/// (docs/encryption.md §9.2).
const APPROVAL_LABEL: &str = "xenonsync-approval-v1";

fn decode_b64url(value: &str, len: usize) -> Option<Vec<u8>> {
    base64::Engine::decode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, value)
        .ok()
        .filter(|bytes| bytes.len() == len)
}

/// An `approvalPublicKey` must be a 32-byte Ed25519 public key in base64url
/// without padding. Only the length is checked; a key that is not a valid
/// point verifies nothing.
pub fn validate_approval_public_key(public_key: &str) -> anyhow::Result<()> {
    decode_b64url(public_key, 32)
        .map(|_| ())
        .ok_or_else(|| anyhow::anyhow!("approvalPublicKey must be 32 bytes of base64url"))
}

/// Whether `signature` is the account's approval of one request
/// (docs/encryption.md §9.2): an Ed25519 signature by `approval_public_key`
/// over the label, the request id, its kind and its requester public key,
/// one per line, as the server stores them. No key, or a malformed key or
/// signature, is `false`.
pub fn approval_signature_valid(
    approval_public_key: Option<&str>,
    signature: Option<&str>,
    request_id: uuid::Uuid,
    kind: &str,
    requester_public_key: &str,
) -> bool {
    let (Some(public_key), Some(signature)) = (
        approval_public_key.and_then(|key| decode_b64url(key, 32)),
        signature.and_then(|signature| decode_b64url(signature, 64)),
    ) else {
        return false;
    };
    let message = format!("{APPROVAL_LABEL}\n{request_id}\n{kind}\n{requester_public_key}");
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key)
        .verify(message.as_bytes(), &signature)
        .is_ok()
}

/// Domain-separation label for the key behind `fake_kdf_salt_for_unknown_email`.
/// Changing it changes every fake salt, which would make an unknown email's
/// salt differ between releases; bump the `-v1` suffix only deliberately.
const FAKE_SALT_KEY_LABEL: &[u8] = b"xenonsync-prelogin-fake-salt-v1";

/// Deterministic fake `kdfSalt` for an email with no account, so
/// `POST /auth/prelogin` can't be used to enumerate which emails are
/// registered (docs/encryption.md §2) — a real lookup is indistinguishable
/// from this from the caller's side. Keyed from the server's own signing
/// key: already a required, ≥32-byte, server-only secret, so this needs no
/// new config value. The signing key is not used directly: a purpose-specific
/// subkey is derived first (F-05), so this HMAC output can never coincide
/// with any other use of the raw key (e.g. JWT signatures). Not a password
/// hash and never used to authenticate anything — purely there to make the
/// response shape stable per email.
///
/// Truncated to 16 bytes to match the length of a real `kdfSalt`
/// (`generateKdfSalt()` in web/extension crypto is `randomBytes(16)`) — a
/// full 32-byte HMAC digest would be a different, longer base64url string
/// and let the salt length alone distinguish real accounts from fake ones
/// (F-01).
pub fn fake_kdf_salt_for_unknown_email(jwt_signing_key: &[u8], email: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(&derive_subkey(jwt_signing_key, FAKE_SALT_KEY_LABEL))
            .expect("HMAC accepts a key of any length");
    mac.update(email.as_bytes());
    let digest = mac.finalize().into_bytes();
    base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        &digest[..16],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The server accepts the extension's real signature under the
    /// dashboard's real public key, and only for the request it signs.
    #[test]
    fn approval_signatures_agree_with_both_clients() {
        let vector: serde_json::Value = serde_json::from_str(include_str!(
            "../../../web/src/crypto/fixtures/approval-vector.json"
        ))
        .unwrap();
        let text = |value: &serde_json::Value| value.as_str().unwrap().to_owned();
        let public_key = text(&vector["approvalPublicKey"]);
        let signature = text(&vector["signature"]);
        let request = &vector["request"];
        let id: uuid::Uuid = text(&request["id"]).parse().unwrap();
        let (kind, requester) = (text(&request["kind"]), text(&request["publicKey"]));

        validate_approval_public_key(&public_key).unwrap();
        let valid = |kind: &str, requester: &str| {
            approval_signature_valid(Some(&public_key), Some(&signature), id, kind, requester)
        };
        assert!(valid(&kind, &requester));
        assert!(!valid("web", &requester));
        assert!(!valid(&kind, &requester[1..]));
        assert!(!approval_signature_valid(
            None,
            Some(&signature),
            id,
            &kind,
            &requester
        ));
    }

    #[test]
    fn password_hash_roundtrip() {
        let hash = hash_password("correct horse battery staple").unwrap();
        assert!(verify_password("correct horse battery staple", &hash));
        assert!(!verify_password("wrong password", &hash));
    }

    /// Stored hashes outlive the argon2 crate that wrote them: an account
    /// created before a crate upgrade must still sign in after it.
    /// Written by `hash_password` with argon2 0.5.3.
    #[test]
    fn password_hash_from_argon2_0_5_still_verifies() {
        let hash = "$argon2id$v=19$m=19456,t=2,p=1$8dRwXc1cT0WrCjK13mMpDw$BA4QZl2qoBa3sZR4IfjmAKO/UuubfDk3vTz+Nk1t2ZU";
        assert!(verify_password("correct horse battery staple", hash));
        assert!(!verify_password("wrong password", hash));
    }

    /// A dropped request future must not hand its permit to the next hash
    /// while its blocking job is still running (XSYNC-60).
    #[tokio::test]
    async fn permit_is_held_until_the_job_finishes_even_if_the_caller_is_dropped() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        const LIMIT: usize = 2;
        let semaphore = Arc::new(Semaphore::new(LIMIT));
        let running = Arc::new(AtomicUsize::new(0));
        let max_running = Arc::new(AtomicUsize::new(0));
        // Jobs block on a read lock while the test holds the write lock.
        let gate = Arc::new(tokio::sync::RwLock::new(()));
        let held = gate.write().await;

        let start = |semaphore: &Arc<Semaphore>| {
            let (semaphore, running, max_running, gate) = (
                semaphore.clone(),
                running.clone(),
                max_running.clone(),
                gate.clone(),
            );
            tokio::spawn(async move {
                run_with_argon2_permit(&semaphore, move || {
                    let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                    max_running.fetch_max(now, Ordering::SeqCst);
                    drop(gate.blocking_read());
                    running.fetch_sub(1, Ordering::SeqCst);
                })
                .await
            })
        };

        async fn wait_until(what: &str, done: impl Fn() -> bool) {
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while !done() {
                    tokio::time::sleep(std::time::Duration::from_millis(1)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("timed out: {what}"));
        }

        let first: Vec<_> = (0..LIMIT).map(|_| start(&semaphore)).collect();
        wait_until("the first jobs start", || {
            running.load(Ordering::SeqCst) == LIMIT
        })
        .await;
        for handle in first {
            handle.abort();
            assert!(handle.await.unwrap_err().is_cancelled());
        }
        assert_eq!(
            semaphore.available_permits(),
            0,
            "a dropped caller released its permit while its job still runs"
        );

        let second: Vec<_> = (0..LIMIT).map(|_| start(&semaphore)).collect();
        drop(held);
        for handle in second {
            handle.await.unwrap().unwrap();
        }
        // The aborted first jobs are detached, so their permits come back
        // whenever they finish, not before the second batch does.
        wait_until("every permit returns", || {
            semaphore.available_permits() == LIMIT
        })
        .await;
        assert!(max_running.load(Ordering::SeqCst) <= LIMIT);
    }

    #[tokio::test]
    async fn verify_password_async_fails_on_a_closed_semaphore() {
        let semaphore = Arc::new(Semaphore::new(1));
        let hash = hash_password("pw").unwrap();
        assert!(verify_password_async("pw".into(), hash.clone(), &semaphore).await);
        semaphore.close();
        assert!(!verify_password_async("pw".into(), hash, &semaphore).await);
    }

    #[test]
    fn opaque_token_hash_is_deterministic() {
        let (token, hash) = generate_opaque_token();
        assert_eq!(hash_token(&token), hash);
    }

    #[test]
    fn auth_key_validation_accepts_32_bytes_base64url() {
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        let encoded =
            base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes);
        assert!(validate_auth_key(&encoded).is_ok());
    }

    #[test]
    fn auth_key_validation_rejects_wrong_length_and_non_base64() {
        assert!(validate_auth_key("not-valid-base64url!!!").is_err());
        // 16 bytes, not 32.
        assert!(validate_auth_key(&base64::Engine::encode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            [0u8; 16]
        ))
        .is_err());
        // A plausible raw password must never pass as an authKey.
        assert!(validate_auth_key("correct horse battery staple").is_err());
    }

    #[test]
    fn token_hash_matches_only_the_hashed_token() {
        let (token, hash) = generate_opaque_token();
        assert!(token_hash_matches(&token, &hash));
        assert!(!token_hash_matches("some-other-token", &hash));
        assert!(!token_hash_matches(&token, ""));
    }

    #[test]
    fn ecdh_public_key_validation_accepts_only_uncompressed_p256_points() {
        let encode = |bytes: &[u8]| {
            base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
        };
        let mut point = [7u8; 65];
        point[0] = 0x04;
        assert!(validate_ecdh_public_key(&encode(&point)).is_ok());
        // Compressed form, wrong prefix, and non-base64url input.
        assert!(validate_ecdh_public_key(&encode(&point[..33])).is_err());
        point[0] = 0x02;
        assert!(validate_ecdh_public_key(&encode(&point)).is_err());
        assert!(validate_ecdh_public_key("not base64!").is_err());
    }

    #[test]
    fn fake_kdf_salt_is_deterministic_per_email_and_differs_across_emails() {
        let key = b"test-signing-key-at-least-32-bytes-long";
        let a1 = fake_kdf_salt_for_unknown_email(key, "a@example.com");
        let a2 = fake_kdf_salt_for_unknown_email(key, "a@example.com");
        let b = fake_kdf_salt_for_unknown_email(key, "b@example.com");
        assert_eq!(a1, a2);
        assert_ne!(a1, b);
    }

    #[test]
    fn fake_kdf_salt_known_answer_pins_the_derivation() {
        // HMAC-SHA256(HMAC-SHA256(key, label), email), first 16 bytes,
        // base64url. Pinned so an accidental change to the derivation (which
        // would shift every unknown email's salt between releases) fails here.
        let key = b"test-signing-key-at-least-32-bytes-long";
        assert_eq!(
            fake_kdf_salt_for_unknown_email(key, "a@example.com"),
            "UDRyrzXLhRpt9Fu66ocCiw"
        );
    }

    #[test]
    fn hash_token_is_lowercase_hex_sha256() {
        // Stored session and credential hashes use this exact format, so it
        // must not change with the digest crate. SHA-256("abc") test vector.
        assert_eq!(
            hash_token("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn fake_kdf_salt_is_not_a_plain_hmac_of_the_raw_signing_key() {
        // F-05: HMAC(raw_key, email) (what this used to compute) must no
        // longer be reproducible by anyone holding only the raw key.
        let key = b"test-signing-key-at-least-32-bytes-long";
        let mut mac = Hmac::<Sha256>::new_from_slice(key).unwrap();
        mac.update(b"a@example.com");
        let undifferentiated = base64::Engine::encode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            &mac.finalize().into_bytes()[..16],
        );
        assert_eq!(undifferentiated, "5HcJH4eFDtU7z5XQEEVk5A");
        assert_ne!(
            fake_kdf_salt_for_unknown_email(key, "a@example.com"),
            undifferentiated
        );
    }

    #[test]
    fn fake_kdf_salt_differs_across_signing_keys() {
        let a = fake_kdf_salt_for_unknown_email(
            b"first-signing-key-at-least-32-bytes!!",
            "a@example.com",
        );
        let b = fake_kdf_salt_for_unknown_email(
            b"other-signing-key-at-least-32-bytes!!",
            "a@example.com",
        );
        assert_ne!(a, b);
    }

    #[test]
    fn fake_kdf_salt_matches_real_salt_length() {
        // Real salts are `randomBytes(16)` base64url-encoded (see
        // web/extension `generateKdfSalt()`), which is 22 characters with
        // no padding. F-01: a fake salt of a different length lets an
        // attacker distinguish real accounts from unknown emails.
        let key = b"test-signing-key-at-least-32-bytes-long";
        let fake = fake_kdf_salt_for_unknown_email(key, "nobody@example.com");
        let real =
            base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, [0u8; 16]);
        assert_eq!(fake.len(), real.len());
    }
}
