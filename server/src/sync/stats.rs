// `/stats`: per-account item counts for the dashboard.
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::Json;
use dashmap::DashMap;
use serde::Serialize;

use uuid::Uuid;

use crate::auth::extractors::AnyAuthenticatedUser;
use crate::error::AppResult;
use crate::middleware::rate_limit::{enforce, SYNC_STATS_LIMIT};
use crate::state::AppState;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncStats {
    pub(crate) bookmarks: i64,
    pub(crate) history_visits: i64,
    pub(crate) tabs: i64,
    /// Sync data bytes this account stores (F-04). See
    /// `Config::max_account_storage_bytes`.
    pub(crate) storage_bytes: i64,
    /// The account's storage cap, so the dashboard can render usage
    /// relative to it without hardcoding the default.
    pub(crate) storage_limit_bytes: i64,
    /// Restore points (docs/protocol.md §16) have their own budget, separate
    /// from `storage_bytes`.
    pub(crate) restore_point_count: i64,
    pub(crate) restore_point_bytes: i64,
    pub(crate) restore_point_limit_bytes: i64,
}
// Short cache so repeated dashboard polls hit the DB once. Keyed by user and
// never swept; its size is bounded by user count.
static STATS_CACHE: LazyLock<DashMap<Uuid, (Instant, SyncStats)>> = LazyLock::new(DashMap::new);
const STATS_CACHE_TTL: Duration = Duration::from_secs(30);

/// Drops a user's cached stats after a change the dashboard should see at once.
pub(crate) fn invalidate_stats_cache(user_id: Uuid) {
    STATS_CACHE.remove(&user_id);
}

/// Item counts for the dashboard, read from `sync_stats`
/// (the `sync_stats` table in migrations/0001_init.sql) instead of rebuilding every object.
///
/// `process_batch` updates the counts and compaction recounts them.
pub(super) async fn stats(
    user: AnyAuthenticatedUser,
    State(state): State<AppState>,
) -> AppResult<Json<SyncStats>> {
    if let Some(cached) = STATS_CACHE.get(&user.user_id) {
        if cached.0.elapsed() < STATS_CACHE_TTL {
            return Ok(Json(cached.1.clone()));
        }
    }

    enforce(&state.rate_limiter, SYNC_STATS_LIMIT, &user.rate_limit_key)?;

    let stats = state.db.stats(user.user_id, &state.config).await?;
    STATS_CACHE.insert(user.user_id, (Instant::now(), stats.clone()));

    Ok(Json(stats))
}
