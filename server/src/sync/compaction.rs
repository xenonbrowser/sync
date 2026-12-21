// Background compaction of the operation log (docs/protocol.md §11).
//
// Once every active device has acknowledged past an operation and a
// snapshot covers it, the raw row can be deleted. Devices that fall behind
// get `cursor_too_old` and resync from the snapshot.
//
// Rule: the snapshot must be committed before any row it covers is deleted.
// They don't need to share a transaction; commit order is what matters.
use std::time::Duration;

use futures::StreamExt;

use crate::background::run_pass;
use crate::error::AppResult;
use crate::state::AppState;

/// Starts the background compaction task. Call once from `main.rs`.
pub fn spawn(state: AppState) {
    tokio::spawn(async move {
        let mut interval =
            tokio::time::interval(Duration::from_secs(state.config.compaction_interval_secs));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            run_pass("compaction", async {
                if let Err(e) = run_once(&state).await {
                    tracing::error!(error = %e, "compaction run failed");
                }
            })
            .await;
        }
    });
}

// How many users are compacted at once. Enough to use the pool in
// parallel, small enough to leave most connections for normal requests.
const COMPACTION_CONCURRENCY: usize = 3;

/// Compact accounts with devices, bounding the number of parallel passes.
pub async fn run_once(state: &AppState) -> AppResult<()> {
    let user_ids = state.db.compaction_users().await?;

    futures::stream::iter(user_ids)
        .for_each_concurrent(COMPACTION_CONCURRENCY, |user_id| async move {
            if let Err(e) = state
                .db
                .compact_user(&state.config, &state.snapshot_memory_budget, user_id)
                .await
            {
                tracing::error!(error = %e, %user_id, "compaction failed for user");
            }
        })
        .await;
    Ok(())
}

/// Rows per DELETE statement.
pub const DELETE_CHUNK_SIZE: i64 = 5_000;

/// Max rows deleted per user per pass. The rest waits for the next pass.
pub const MAX_PRUNED_PER_PASS: i64 = 50_000;

/// Pause between chunks so other work can get DB connections.
pub const PRUNE_COOPERATIVE_DELAY: Duration = Duration::from_millis(10);
