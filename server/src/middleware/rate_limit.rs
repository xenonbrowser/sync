use std::collections::HashMap;
use std::hash::RandomState;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use hashlink::LinkedHashMap;

use crate::background::run_pass;
use crate::error::AppError;

/// Token-bucket state for one (bucket, key). `tokens` is fractional so it
/// refills smoothly. `window` is stored so `sweep` can use it.
struct TokenBucket {
    last_refill: Instant,
    tokens: f64,
    window: Duration,
}

impl TokenBucket {
    /// Idle for a full window: back at full tokens, so dropping it changes
    /// nothing.
    fn is_idle(&self, now: Instant) -> bool {
        now.duration_since(self.last_refill) >= self.window
    }
}

/// One bucket's keys, least recently used first. Keys are client-chosen, so
/// they use the standard library's DoS-resistant hasher.
type Bucket = LinkedHashMap<String, TokenBucket, RandomState>;

/// State for one [`RateLimitPartition`]. Each partition has its own entries
/// and capacity, so one can't use up the other's space.
struct Partition {
    // ponytail: one lock per partition, held for a few map operations per
    // request. Shard it by bucket if contention ever shows up.
    buckets: Mutex<HashMap<&'static str, Bucket>>,
    /// Max entries across all buckets. See `MAX_UNTRUSTED_ENTRIES`.
    capacity: usize,
}

impl Partition {
    fn new(capacity: usize) -> Self {
        Self {
            buckets: Mutex::new(HashMap::new()),
            capacity,
        }
    }

    /// The state is only counters, so a panic elsewhere can't leave it in a
    /// state worth refusing requests over.
    fn lock(&self) -> MutexGuard<'_, HashMap<&'static str, Bucket>> {
        self.buckets.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Removes idle entries. Each bucket is in use order, so its idle entries
    /// are at the front.
    fn sweep(&self) {
        let now = Instant::now();
        for entries in self.lock().values_mut() {
            while entries.front().is_some_and(|(_, e)| e.is_idle(now)) {
                entries.pop_front();
            }
        }
    }
}

/// Frees one slot in a full partition for a new key in `bucket`: an idle
/// entry if there is one, otherwise the least recently used entry of
/// `bucket` when it holds its share, otherwise of the largest bucket.
fn make_room(buckets: &mut HashMap<&'static str, Bucket>, bucket: &'static str, now: Instant) {
    let idle = buckets
        .iter()
        .find(|(_, entries)| entries.front().is_some_and(|(_, e)| e.is_idle(now)))
        .map(|(name, _)| *name);
    let own_len = buckets.get(bucket).map_or(0, Bucket::len);
    let victim = idle.or(if own_len >= MAX_ENTRIES_PER_BUCKET {
        Some(bucket)
    } else {
        buckets
            .iter()
            .max_by_key(|(_, entries)| entries.len())
            .map(|(name, _)| *name)
    });
    if let Some(entries) = victim.and_then(|name| buckets.get_mut(name)) {
        entries.pop_front();
    }
}

/// In-memory token-bucket rate limiter, keyed by any string (IP, device id,
/// ...). No external service needed, since the server runs as one process.
///
/// Tokens refill steadily at `limit / window` per second, so a client can't
/// burst twice at a window boundary like with a fixed window.
pub struct RateLimiter {
    /// Untrusted keys (IPs, presented tokens) are kept apart from verified
    /// user/device keys so they can't use up their capacity.
    untrusted: Partition,
    account: Partition,
    authenticated: Partition,
}

/// Max entries per partition. Stops an attacker who sends a new key on
/// every request from growing the map without limit.
const MAX_UNTRUSTED_ENTRIES: usize = 25_000;
const MAX_ACCOUNT_ENTRIES: usize = 25_000;
const MAX_AUTHENTICATED_ENTRIES: usize = 25_000;
/// A full partition makes room in a bucket that holds this many entries
/// before taking from others, so one bucket (e.g. refresh token hashes)
/// can't push out the others (e.g. login).
pub const MAX_ENTRIES_PER_BUCKET: usize = 5_000;

/// How much the rate-limit key is trusted. A route can use both, e.g.
/// refresh limits by presented token, then by verified device id.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RateLimitPartition {
    Untrusted,
    /// Per-account limits keyed by an unverified email. Kept apart so a flood
    /// of IP or token keys can't evict a spent entry and reset the limit that
    /// bounds guessing against one account.
    Account,
    Authenticated,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self {
            untrusted: Partition::new(MAX_UNTRUSTED_ENTRIES),
            account: Partition::new(MAX_ACCOUNT_ENTRIES),
            authenticated: Partition::new(MAX_AUTHENTICATED_ENTRIES),
        }
    }

    fn partition(&self, partition: RateLimitPartition) -> &Partition {
        match partition {
            RateLimitPartition::Untrusted => &self.untrusted,
            RateLimitPartition::Account => &self.account,
            RateLimitPartition::Authenticated => &self.authenticated,
        }
    }

    /// Returns true if the request is within `limit` per `window`.
    pub fn check(
        &self,
        partition: RateLimitPartition,
        bucket: &'static str,
        key: &str,
        limit: u32,
        window: Duration,
    ) -> bool {
        self.check_with_retry_after(partition, bucket, key, limit, window)
            .is_ok()
    }

    /// Like `check`, but on rejection returns how long until a token is
    /// available.
    ///
    /// A new key starts with a full bucket (`limit` tokens). Each call adds
    /// tokens for the elapsed time (capped at `limit`) and takes one.
    ///
    /// A full partition never rejects a request. A new key takes the slot
    /// of an idle entry, or else of the least recently used entry: from its
    /// own bucket when that bucket holds `MAX_ENTRIES_PER_BUCKET`, otherwise
    /// from the bucket with the most entries. An evicted key only regains a
    /// full allowance, so only a key that has spent its own tokens is
    /// rejected.
    pub fn check_with_retry_after(
        &self,
        partition: RateLimitPartition,
        bucket: &'static str,
        key: &str,
        limit: u32,
        window: Duration,
    ) -> Result<(), Duration> {
        let part = self.partition(partition);
        let now = Instant::now();
        let mut buckets = part.lock();

        let is_new = !buckets
            .get(bucket)
            .is_some_and(|entries| entries.contains_key(key));
        if is_new && buckets.values().map(Bucket::len).sum::<usize>() >= part.capacity {
            make_room(&mut buckets, bucket, now);
        }

        let entries = buckets.entry(bucket).or_default();
        if is_new {
            entries.insert(
                key.to_owned(),
                TokenBucket {
                    last_refill: now,
                    tokens: limit as f64,
                    window,
                },
            );
        }
        let entry = entries
            .to_back(key)
            .expect("the key is present or was just inserted");

        let rate = limit as f64 / window.as_secs_f64(); // tokens/sec
        let elapsed = now.duration_since(entry.last_refill);
        entry.tokens = (entry.tokens + elapsed.as_secs_f64() * rate).min(limit as f64);
        entry.last_refill = now;
        entry.window = window;

        if entry.tokens >= 1.0 {
            entry.tokens -= 1.0;
            Ok(())
        } else {
            let seconds_until_token = (1.0 - entry.tokens) / rate;
            Err(Duration::from_secs_f64(seconds_until_token))
        }
    }

    /// Gives back the token a check just took, never above `limit`. Does
    /// nothing for a key the limiter doesn't hold.
    pub fn refund(
        &self,
        partition: RateLimitPartition,
        bucket: &'static str,
        key: &str,
        limit: u32,
    ) {
        let mut buckets = self.partition(partition).lock();
        if let Some(entry) = buckets
            .get_mut(bucket)
            .and_then(|entries| entries.get_mut(key))
        {
            entry.tokens = (entry.tokens + 1.0).min(limit as f64);
        }
    }

    fn sweep(&self) {
        self.untrusted.sweep();
        self.account.sweep();
        self.authenticated.sweep();
    }
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

const SWEEP_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Starts the periodic sweep. Call once from `main.rs`.
pub fn spawn_sweeper(limiter: Arc<RateLimiter>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(SWEEP_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            run_pass("rate_limit_sweep", async { limiter.sweep() }).await;
        }
    });
}

/// Configuration for a rate-limited route bucket.
#[derive(Clone, Copy)]
pub struct RateLimitConfig {
    pub bucket: &'static str,
    pub limit: u32,
    pub window: Duration,
    pub partition: RateLimitPartition,
}

pub const LOGIN_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "login",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
// Account deletion re-verifies the password hash (Argon2) and cannot be
// undone, so it gets its own, tighter bucket. Keyed by user id, not IP: the
// caller is already holding a valid session, and sharing the login buckets
// would let failed deletes lock the owner out of logging in.
pub const ACCOUNT_DELETE_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "account_delete",
    limit: 5,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
// Database lookups of uncached session cookies that find no session, per
// IP. A lookup takes a token first and a session that resolves gives it
// back, so a spent IP gets 429 without a lookup. Cached answers cost nothing.
pub const SESSION_MISS_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "session_miss",
    limit: 60,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
pub const REGISTER_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "register",
    limit: 5,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
pub const TOKEN_REFRESH_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "token_refresh",
    limit: 30,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
pub const TOKEN_REFRESH_IP_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "token_refresh_ip",
    limit: 300,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
pub const TOKEN_REFRESH_AUTHENTICATED_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "token_refresh",
    limit: 30,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const DEVICE_REGISTER_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "device_register",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
// Per-account login limit, keyed by normalized email. Stops guesses spread
// across many IPs.
pub const LOGIN_EMAIL_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "login_email",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Account,
};
// Same shape as LOGIN_LIMIT/LOGIN_EMAIL_LIMIT: prelogin is unauthenticated
// and every login/device-register now calls it first, so it needs the same
// guardrails against being used to hammer the KDF-params lookup.
pub const PRELOGIN_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "prelogin",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
pub const PRELOGIN_EMAIL_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "prelogin_email",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Account,
};
pub const DEVICE_REGISTER_EMAIL_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "device_register_email",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Account,
};
// Password recovery with the recovery code (`/auth/recover/*`). Same shape
// as LOGIN_LIMIT/LOGIN_EMAIL_LIMIT; one recovery is two calls (prepare and
// complete), both counted.
pub const RECOVER_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "recover",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
pub const RECOVER_EMAIL_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "recover_email",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Account,
};
// Regenerating the recovery code re-verifies the password hash (Argon2).
// Keyed by user id, like ACCOUNT_DELETE_LIMIT.
pub const RECOVERY_CODE_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "recovery_code",
    limit: 5,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
// Confirming the recovery code compares a hash (no Argon2). Keyed by user id.
pub const RECOVERY_CONFIRM_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "recovery_confirm",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
// Finishing a two-device password reset runs Argon2 on the new auth key.
pub const AUTH_REQUEST_RESET_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "auth_request_reset",
    limit: 5,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
// Changing the password re-verifies the current password hash (Argon2).
// Keyed by user id, like ACCOUNT_DELETE_LIMIT.
pub const PASSWORD_CHANGE_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "password_change",
    limit: 5,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
// Creating a login-with-device request. The per-email bucket also caps how
// many approval prompts anyone can push to an account's extensions.
pub const AUTH_REQUEST_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "auth_request",
    limit: 10,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
pub const AUTH_REQUEST_EMAIL_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "auth_request_email",
    limit: 3,
    window: Duration::from_secs(10 * 60),
    partition: RateLimitPartition::Account,
};
// A waiting requester polls every few seconds for up to 15 minutes; several
// can share one IP.
pub const AUTH_REQUEST_POLL_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "auth_request_poll",
    limit: 120,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
// Listing and answering requests from a connected extension, by device id.
pub const AUTH_REQUEST_DEVICE_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "auth_request_device",
    limit: 60,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
// Send-tab (docs/protocol.md §12.5), keyed by sending device.
pub const TAB_SEND_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "tab_send",
    limit: 30,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const SYNC_UPLOAD_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "sync_upload",
    limit: 600,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const SYNC_DOWNLOAD_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "sync_download",
    limit: 600,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
// Lower than `/changes`: these rebuild full object state, which costs more.
pub const SYNC_SNAPSHOT_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "sync_snapshot",
    limit: 20,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const SYNC_STATS_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "sync_stats",
    limit: 30,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const WEBSOCKET_CONNECT_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "websocket_connect",
    limit: 30,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
// Per-IP limit on the websocket upgrade, before auth. Much higher than
// WEBSOCKET_CONNECT_LIMIT because many users can share one IP (office, NAT).
pub const WEBSOCKET_HANDSHAKE_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "websocket_handshake",
    limit: 300,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Untrusted,
};
// Backstop in case the extension's 60s settings cache ever breaks.
pub const SYNC_SETTINGS_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "sync_settings",
    limit: 60,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};

// Restore points (docs/protocol.md §16). Uploads and downloads are keyed by
// device, the rest by `AnyAuthenticatedUser::rate_limit_key`.
pub const RESTORE_POINT_UPLOAD_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "restore_point_upload",
    limit: 30,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const RESTORE_POINT_DOWNLOAD_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "restore_point_download",
    limit: 30,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
/// The dashboard's Backups page.
pub const BACKUP_STATUS_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "backup_status",
    limit: 30,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const RESTORE_POINT_READ_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "restore_point_read",
    limit: 60,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const RESTORE_POINT_WRITE_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "restore_point_write",
    limit: 60,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};

// Selective-sync rulesets (docs/protocol.md §17). The dashboard's reads and
// writes are keyed by user; a device's own read by device id.
pub const RULESET_READ_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "ruleset_read",
    limit: 60,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const RULESET_WRITE_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "ruleset_write",
    limit: 60,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};
pub const RULESET_DEVICE_READ_LIMIT: RateLimitConfig = RateLimitConfig {
    bucket: "ruleset_device_read",
    limit: 60,
    window: Duration::from_secs(60),
    partition: RateLimitPartition::Authenticated,
};

/// Checks a rate limit and returns `AppError::RateLimited` (with retry
/// time) if exceeded. Called from handlers since limits differ per route.
pub fn enforce(limiter: &RateLimiter, config: RateLimitConfig, key: &str) -> Result<(), AppError> {
    enforce_with_retry_after(limiter, config, key).map_err(AppError::RateLimited)
}

/// Gives back the token `enforce` took, for a request that turned out not
/// to count against `config`.
pub fn refund(limiter: &RateLimiter, config: RateLimitConfig, key: &str) {
    limiter.refund(config.partition, config.bucket, key, config.limit);
}

/// Like `enforce`, but returns the retry time directly (used by the websocket).
pub fn enforce_with_retry_after(
    limiter: &RateLimiter,
    config: RateLimitConfig,
    key: &str,
) -> Result<(), Duration> {
    limiter.check_with_retry_after(
        config.partition,
        config.bucket,
        key,
        config.limit,
        config.window,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    trait Inspect {
        fn len(&self, partition: RateLimitPartition) -> usize;
        fn bucket_len(&self, partition: RateLimitPartition, bucket: &'static str) -> usize;
        fn contains(&self, partition: RateLimitPartition, bucket: &'static str, key: &str) -> bool;
    }

    impl Inspect for RateLimiter {
        fn len(&self, partition: RateLimitPartition) -> usize {
            self.partition(partition)
                .lock()
                .values()
                .map(Bucket::len)
                .sum()
        }

        fn bucket_len(&self, partition: RateLimitPartition, bucket: &'static str) -> usize {
            self.partition(partition)
                .lock()
                .get(bucket)
                .map_or(0, Bucket::len)
        }

        fn contains(&self, partition: RateLimitPartition, bucket: &'static str, key: &str) -> bool {
            self.partition(partition)
                .lock()
                .get(bucket)
                .is_some_and(|entries| entries.contains_key(key))
        }
    }

    #[test]
    fn fresh_key_allows_limit_requests_immediately() {
        let limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        for _ in 0..5 {
            assert!(limiter.check(RateLimitPartition::Untrusted, "test", "key", 5, window));
        }
    }

    #[test]
    fn limit_plus_one_request_is_rejected() {
        let limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        for _ in 0..5 {
            assert!(limiter.check(RateLimitPartition::Untrusted, "test", "key", 5, window));
        }
        assert!(!limiter.check(RateLimitPartition::Untrusted, "test", "key", 5, window));
    }

    // A token bucket has no window boundary, so the quota must not come
    // back all at once right after being used up.
    #[test]
    fn no_full_quota_reappears_immediately_after_exhaustion() {
        let limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        for _ in 0..3 {
            assert!(limiter.check(RateLimitPartition::Untrusted, "test", "key", 3, window));
        }
        assert!(!limiter.check(RateLimitPartition::Untrusted, "test", "key", 3, window));
        // Immediately again, no delay at all — must still be rejected.
        assert!(!limiter.check(RateLimitPartition::Untrusted, "test", "key", 3, window));
    }

    #[test]
    fn partial_refill_allows_request_after_waiting() {
        let limiter = RateLimiter::new();
        // 20 tokens/sec, so one token refills in 50ms.
        let window = Duration::from_millis(50);
        let limit = 1;
        assert!(limiter.check(RateLimitPartition::Untrusted, "test", "key", limit, window));
        assert!(!limiter.check(RateLimitPartition::Untrusted, "test", "key", limit, window));
        std::thread::sleep(Duration::from_millis(60));
        assert!(limiter.check(RateLimitPartition::Untrusted, "test", "key", limit, window));
    }

    #[test]
    fn check_with_retry_after_reports_wait_duration_on_rejection() {
        let limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        assert!(limiter
            .check_with_retry_after(RateLimitPartition::Untrusted, "test", "key", 1, window)
            .is_ok());
        let err = limiter
            .check_with_retry_after(RateLimitPartition::Untrusted, "test", "key", 1, window)
            .expect_err("bucket should be empty");
        assert!(err > Duration::from_secs(0));
        assert!(err <= window);
    }

    // Per-account limits must survive a flood of IP and token keys: the
    // server has no other per-account guard against guessing.
    #[test]
    fn flooding_other_buckets_does_not_reset_a_spent_account_limit() {
        let limiter = RateLimiter::new();
        let victim = "victim@example.com";
        for _ in 0..LOGIN_EMAIL_LIMIT.limit {
            enforce(&limiter, LOGIN_EMAIL_LIMIT, victim).unwrap();
        }
        // The victim's entry is the least recently used of a large email bucket.
        for i in 0..2_000 {
            enforce(
                &limiter,
                LOGIN_EMAIL_LIMIT,
                &format!("user-{i}@example.com"),
            )
            .unwrap();
        }
        // Fill the rest with smaller buckets, then push new keys in.
        let buckets: [&'static str; 23] = [
            "b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "b9", "b10", "b11", "b12", "b13",
            "b14", "b15", "b16", "b17", "b18", "b19", "b20", "b21", "b22",
        ];
        for bucket in buckets {
            fill(&limiter, bucket, 1_000);
        }
        fill(&limiter, "small", 10);

        assert!(enforce(&limiter, LOGIN_EMAIL_LIMIT, victim).is_err());
    }

    #[test]
    fn refund_gives_back_one_token_up_to_the_limit() {
        let limiter = RateLimiter::new();
        assert!(limiter.check(UNTRUSTED, "test", "key", 2, MINUTE));
        assert!(limiter.check(UNTRUSTED, "test", "key", 2, MINUTE));
        assert!(!limiter.check(UNTRUSTED, "test", "key", 2, MINUTE));

        limiter.refund(UNTRUSTED, "test", "key", 2);
        assert!(limiter.check(UNTRUSTED, "test", "key", 2, MINUTE));
        assert!(!limiter.check(UNTRUSTED, "test", "key", 2, MINUTE));

        // Refunds stop at the limit.
        for _ in 0..5 {
            limiter.refund(UNTRUSTED, "test", "key", 2);
        }
        assert!(limiter.check(UNTRUSTED, "test", "key", 2, MINUTE));
        assert!(limiter.check(UNTRUSTED, "test", "key", 2, MINUTE));
        assert!(!limiter.check(UNTRUSTED, "test", "key", 2, MINUTE));

        // A key the limiter doesn't hold is not created.
        limiter.refund(UNTRUSTED, "test", "absent", 2);
        assert!(!limiter.contains(UNTRUSTED, "test", "absent"));
    }

    #[test]
    fn distinct_keys_do_not_grow_windows_past_capacity() {
        let limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        // Many more keys than the cap, each with quota left, so any rejection
        // comes from the capacity guard.
        for i in 0..(MAX_UNTRUSTED_ENTRIES * 2) {
            let key = format!("key-{i}");
            limiter.check(RateLimitPartition::Untrusted, "test", &key, 1000, window);
        }
        assert!(limiter.len(RateLimitPartition::Untrusted) <= MAX_UNTRUSTED_ENTRIES);
    }

    #[test]
    fn saturating_untrusted_partition_does_not_block_authenticated_partition() {
        let limiter = RateLimiter::new();
        let window = Duration::from_secs(60);

        // Fill the untrusted partition using one bucket, past its share.
        for i in 0..MAX_UNTRUSTED_ENTRIES {
            let key = format!("filler-{i}");
            limiter.check(RateLimitPartition::Untrusted, "test", &key, 1000, window);
        }
        assert!(limiter.len(RateLimitPartition::Untrusted) >= MAX_UNTRUSTED_ENTRIES);

        // A new key in that same bucket still gets in by evicting the
        // bucket's oldest entry.
        assert!(limiter.check(
            RateLimitPartition::Untrusted,
            "test",
            "new-untrusted-key",
            1000,
            window
        ));
        // Still capped: eviction swaps one entry for another.
        assert!(limiter.len(RateLimitPartition::Untrusted) <= MAX_UNTRUSTED_ENTRIES);

        // The authenticated partition should still have space and allow new keys
        assert!(limiter.check(
            RateLimitPartition::Authenticated,
            "test",
            "new-authenticated-key",
            1000,
            window
        ));
        assert!(limiter.len(RateLimitPartition::Authenticated) == 1);
    }

    #[test]
    fn token_refresh_authenticated_limit_uses_authenticated_partition() {
        let limiter = RateLimiter::new();
        assert_eq!(
            TOKEN_REFRESH_AUTHENTICATED_LIMIT.partition,
            RateLimitPartition::Authenticated
        );
        assert_eq!(TOKEN_REFRESH_AUTHENTICATED_LIMIT.bucket, "token_refresh");

        // When untrusted partition is saturated, TOKEN_REFRESH_AUTHENTICATED_LIMIT is still accepted
        for i in 0..MAX_UNTRUSTED_ENTRIES {
            let key = format!("filler-{i}");
            enforce(&limiter, TOKEN_REFRESH_LIMIT, &key).unwrap();
        }
        assert!(limiter.len(RateLimitPartition::Untrusted) >= MAX_UNTRUSTED_ENTRIES);

        // A new key in the full bucket is still accepted, and the cap holds.
        assert!(enforce(&limiter, TOKEN_REFRESH_LIMIT, "new-token-hash").is_ok());
        assert!(limiter.len(RateLimitPartition::Untrusted) <= MAX_UNTRUSTED_ENTRIES);

        // The two partitions are independent.
        assert!(enforce(
            &limiter,
            TOKEN_REFRESH_AUTHENTICATED_LIMIT,
            "device-uuid-123"
        )
        .is_ok());
        assert!(limiter.contains(
            RateLimitPartition::Authenticated,
            "token_refresh",
            "device-uuid-123"
        ));
    }

    #[test]
    fn saturating_one_untrusted_bucket_does_not_block_other_untrusted_buckets() {
        let limiter = RateLimiter::new();

        // Flood the untrusted partition via token_refresh up to capacity
        for i in 0..MAX_UNTRUSTED_ENTRIES {
            let key = format!("token-{i}");
            assert!(enforce(&limiter, TOKEN_REFRESH_LIMIT, &key).is_ok());
        }
        assert!(limiter.len(RateLimitPartition::Untrusted) >= MAX_UNTRUSTED_ENTRIES);

        // Another token_refresh key still gets in (evicts the oldest), and
        // the cap holds.
        assert!(enforce(&limiter, TOKEN_REFRESH_LIMIT, "new-token-hash").is_ok());
        assert!(limiter.len(RateLimitPartition::Untrusted) <= MAX_UNTRUSTED_ENTRIES);

        // Other untrusted buckets must not be starved:
        // 1. New login attempt
        assert!(enforce(&limiter, LOGIN_LIMIT, "192.168.1.1").is_ok());

        // 2. New registration attempt
        assert!(enforce(&limiter, REGISTER_LIMIT, "192.168.1.2").is_ok());

        // 3. New device registration
        assert!(enforce(&limiter, DEVICE_REGISTER_LIMIT, "192.168.1.3").is_ok());

        // 4. New websocket handshake
        assert!(enforce(&limiter, WEBSOCKET_HANDSHAKE_LIMIT, "192.168.1.4").is_ok());

        // Partition capacity must remain strictly bounded
        assert!(limiter.len(RateLimitPartition::Untrusted) <= MAX_UNTRUSTED_ENTRIES);
    }

    #[test]
    fn expired_entries_are_reclaimed_when_at_capacity() {
        let limiter = RateLimiter::new();
        let short_window = Duration::from_millis(40);

        // Fill a bucket up to MAX_ENTRIES_PER_BUCKET
        for i in 0..MAX_ENTRIES_PER_BUCKET {
            let key = format!("key-{i}");
            assert!(limiter.check(
                RateLimitPartition::Untrusted,
                "temp",
                &key,
                10,
                short_window
            ));
        }

        // Wait for entries to expire
        std::thread::sleep(Duration::from_millis(50));

        // Expired entries get reclaimed, so the new key gets in.
        assert!(limiter.check(
            RateLimitPartition::Untrusted,
            "temp",
            "after-expiry",
            10,
            short_window
        ));
    }

    // Spread keys over several buckets, each under its share, until the
    // partition is full. Eviction must stay cheap, the cap must hold and a
    // new key must still get in.
    #[test]
    fn saturation_spread_across_buckets_stays_within_hard_cap_without_unbounded_scans() {
        let limiter = RateLimiter::new();
        let window = Duration::from_secs(60);

        let buckets: [&'static str; 6] = [
            "bucket_a", "bucket_b", "bucket_c", "bucket_d", "bucket_e", "bucket_f",
        ];
        // Strictly under MAX_ENTRIES_PER_BUCKET per bucket, but the total
        // across all six reaches MAX_UNTRUSTED_ENTRIES.
        let per_bucket = MAX_ENTRIES_PER_BUCKET - 1;
        assert!(buckets.len() * per_bucket >= MAX_UNTRUSTED_ENTRIES);

        let start = Instant::now();
        for bucket in buckets {
            for i in 0..per_bucket {
                let key = format!("{bucket}-{i}");
                limiter.check(RateLimitPartition::Untrusted, bucket, &key, 1000, window);
            }
        }
        let elapsed = start.elapsed();
        // Loose bound; bounded scans should finish well under a second.
        assert!(
            elapsed < Duration::from_secs(5),
            "saturating across buckets took {elapsed:?} — eviction may be scanning unboundedly"
        );

        // The cap holds even though no bucket went over its share.
        assert!(limiter.len(RateLimitPartition::Untrusted) <= MAX_UNTRUSTED_ENTRIES);

        // A new key in a new bucket is admitted, and the cap still holds.
        assert!(limiter.check(
            RateLimitPartition::Untrusted,
            "bucket_g",
            "overflow-key",
            1000,
            window
        ));
        assert!(limiter.len(RateLimitPartition::Untrusted) <= MAX_UNTRUSTED_ENTRIES);
    }

    const UNTRUSTED: RateLimitPartition = RateLimitPartition::Untrusted;
    const MINUTE: Duration = Duration::from_secs(60);

    /// Adds `n` new keys `{bucket}-{i}` to `bucket`, each with quota left.
    fn fill(limiter: &RateLimiter, bucket: &'static str, n: usize) {
        for i in 0..n {
            let key = format!("{bucket}-{i}");
            assert!(limiter.check(UNTRUSTED, bucket, &key, 1000, MINUTE));
        }
    }

    #[test]
    fn new_key_in_a_full_bucket_evicts_that_buckets_least_recently_used_entry() {
        let limiter = RateLimiter::new();
        fill(&limiter, "big", MAX_ENTRIES_PER_BUCKET);
        for bucket in ["b", "c", "d", "e"] {
            fill(&limiter, bucket, MAX_ENTRIES_PER_BUCKET);
        }
        assert_eq!(limiter.len(UNTRUSTED), MAX_UNTRUSTED_ENTRIES);
        // Use big-0 again, so big-1 is now the least recently used.
        assert!(limiter.check(UNTRUSTED, "big", "big-0", 1000, MINUTE));

        assert!(limiter.check(UNTRUSTED, "big", "big-new", 1000, MINUTE));

        assert!(!limiter.contains(UNTRUSTED, "big", "big-1"));
        assert!(limiter.contains(UNTRUSTED, "big", "big-0"));
        assert!(limiter.contains(UNTRUSTED, "big", "big-new"));
        assert_eq!(limiter.bucket_len(UNTRUSTED, "big"), MAX_ENTRIES_PER_BUCKET);
        assert_eq!(limiter.len(UNTRUSTED), MAX_UNTRUSTED_ENTRIES);
    }

    #[test]
    fn new_key_in_a_small_bucket_evicts_from_the_largest_bucket() {
        let limiter = RateLimiter::new();
        // No bucket at its share, so nothing is over-share or expired.
        fill(&limiter, "big", MAX_ENTRIES_PER_BUCKET - 1);
        for bucket in ["b", "c", "d", "e"] {
            fill(&limiter, bucket, 4_000);
        }
        fill(
            &limiter,
            "f",
            MAX_UNTRUSTED_ENTRIES - limiter.len(UNTRUSTED),
        );
        assert_eq!(limiter.len(UNTRUSTED), MAX_UNTRUSTED_ENTRIES);

        assert!(limiter.check(UNTRUSTED, "small", "small-0", 1000, MINUTE));

        assert!(!limiter.contains(UNTRUSTED, "big", "big-0"));
        assert_eq!(
            limiter.bucket_len(UNTRUSTED, "big"),
            MAX_ENTRIES_PER_BUCKET - 2
        );
        assert_eq!(limiter.bucket_len(UNTRUSTED, "b"), 4_000);
        assert!(limiter.contains(UNTRUSTED, "small", "small-0"));
        assert_eq!(limiter.len(UNTRUSTED), MAX_UNTRUSTED_ENTRIES);
    }

    #[test]
    fn spent_key_is_still_rejected_with_retry_after_when_the_partition_is_full() {
        let limiter = RateLimiter::new();
        assert!(limiter.check(UNTRUSTED, "login", "spent", 1, MINUTE));
        for bucket in ["b", "c", "d", "e", "f"] {
            fill(&limiter, bucket, MAX_ENTRIES_PER_BUCKET);
        }
        assert!(limiter.len(UNTRUSTED) >= MAX_UNTRUSTED_ENTRIES);

        let retry_after = limiter
            .check_with_retry_after(UNTRUSTED, "login", "spent", 1, MINUTE)
            .expect_err("spent key must stay limited");
        assert!(retry_after > Duration::ZERO && retry_after <= MINUTE);
    }
}
