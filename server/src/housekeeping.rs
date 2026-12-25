// Background cleanup for tables that would otherwise grow forever:
// `device_credentials`, `web_sessions`, `sent_links`, `audit_logs`, and
// tab/window `tombstones`. Nothing depends on these rows once they're past retention.
//
// Deletes run in small chunks, oldest first (so the timestamp indexes are
// used), with a short pause between chunks and a cap per pass. This keeps
// locks and WAL spikes small.
use std::time::Duration;

use crate::background::run_pass;
use crate::state::AppState;

/// Max rows per DELETE statement.
pub const DELETE_CHUNK_SIZE: i64 = 5_000;

/// Max rows deleted per table per pass. The rest waits for the next pass.
pub const MAX_PRUNED_PER_PASS: i64 = 50_000;

/// Pause between chunks so other work can get DB connections.
pub const PRUNE_COOPERATIVE_DELAY: Duration = Duration::from_millis(10);

/// Starts the background housekeeping task. Call once from `main.rs`.
pub fn spawn(state: AppState) {
    tokio::spawn(async move {
        let mut interval =
            tokio::time::interval(Duration::from_secs(state.config.housekeeping_interval_secs));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            run_pass("housekeeping", run_once(&state)).await;
        }
    });
}

/// Runs one housekeeping pass. Public so tests can call it directly.
///
/// Each table is cleaned on its own, so one failure doesn't block the rest.
/// Errors are logged, not returned.
pub async fn run_once(state: &AppState) {
    if let Err(e) = state
        .db
        .delete_expired_device_credentials(&state.config)
        .await
    {
        tracing::error!(error = %e, "housekeeping: device_credentials cleanup failed");
    }

    if let Err(e) = state.db.delete_expired_web_sessions().await {
        tracing::error!(error = %e, "housekeeping: web_sessions cleanup failed");
    }

    if let Err(e) = state.db.delete_expired_auth_requests().await {
        tracing::error!(error = %e, "housekeeping: auth_requests cleanup failed");
    }

    if let Err(e) = state.db.delete_expired_sent_links().await {
        tracing::error!(error = %e, "housekeeping: sent_links cleanup failed");
    }

    if let Err(e) = state.db.delete_old_audit_logs(&state.config).await {
        tracing::error!(error = %e, "housekeeping: audit_logs cleanup failed");
    }

    if let Err(e) = state
        .db
        .delete_old_ephemeral_tombstones(&state.config)
        .await
    {
        tracing::error!(error = %e, "housekeeping: tombstones cleanup failed");
    }

    if let Err(e) = state.db.delete_old_history_visit_hours().await {
        tracing::error!(error = %e, "housekeeping: history_visit_hours cleanup failed");
    }

    if let Err(e) = state.db.prune_restore_points(&state.config).await {
        tracing::error!(error = %e, "housekeeping: restore point cleanup failed");
    }

    // After the passes above, so the files they unreferenced go in this one.
    match state.db.sweep_files().await {
        Ok(files) => tracing::debug!(files, "housekeeping: removed unreferenced files"),
        Err(e) => tracing::error!(error = %e, "housekeeping: file cleanup failed"),
    }
}
