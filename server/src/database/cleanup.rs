use super::Database;
use crate::config::Config;
use crate::error::AppResult;
use crate::housekeeping::{DELETE_CHUNK_SIZE, MAX_PRUNED_PER_PASS, PRUNE_COOPERATIVE_DELAY};
use chrono::Utc;
use std::future::Future;

/// Runs `delete_chunk` repeatedly until a chunk deletes fewer than
/// `DELETE_CHUNK_SIZE` rows or `MAX_PRUNED_PER_PASS` is reached, pausing
/// `PRUNE_COOPERATIVE_DELAY` between chunks. Returns the rows deleted.
/// `table` only names the table in the log line.
async fn delete_in_chunks<F, Fut>(table: &str, mut delete_chunk: F) -> AppResult<u64>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = AppResult<u64>>,
{
    let mut total_rows: u64 = 0;
    loop {
        let rows_affected = delete_chunk().await?;
        total_rows += rows_affected;
        if rows_affected < DELETE_CHUNK_SIZE as u64 {
            break;
        }
        if total_rows >= MAX_PRUNED_PER_PASS as u64 {
            tracing::info!(
                total_pruned = total_rows,
                max = MAX_PRUNED_PER_PASS,
                "housekeeping: {table} prune hit per-pass deletion limit; remaining rows deferred to next pass"
            );
            break;
        }
        tokio::time::sleep(PRUNE_COOPERATIVE_DELAY).await;
    }
    Ok(total_rows)
}

impl Database {
    pub(crate) async fn delete_expired_device_credentials(&self, config: &Config) -> AppResult<()> {
        let cutoff =
            Utc::now() - chrono::Duration::seconds(config.device_credential_retention_secs);
        let total_rows = delete_in_chunks("device_credentials", || async move {
            let result = sqlx::query("DELETE FROM device_credentials WHERE id IN ( \
                    SELECT id FROM device_credentials WHERE expires_at < $1 ORDER BY expires_at ASC LIMIT $2 \
                 )")
            .bind(cutoff)
            .bind(DELETE_CHUNK_SIZE)
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned device_credentials");
        Ok(())
    }

    // Expired sessions are deleted right away; no grace period needed.
    pub(crate) async fn delete_expired_web_sessions(&self) -> AppResult<()> {
        let now = Utc::now();
        let total_rows = delete_in_chunks("web_sessions", || async move {
            let result = sqlx::query(
                "DELETE FROM web_sessions WHERE id IN ( \
                SELECT id FROM web_sessions WHERE expires_at < $1 ORDER BY expires_at ASC LIMIT $2 \
             )",
            )
            .bind(now)
            .bind(DELETE_CHUNK_SIZE)
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned web_sessions");
        Ok(())
    }

    // Login-with-device requests are useless once expired, answered or not.
    pub(crate) async fn delete_expired_auth_requests(&self) -> AppResult<()> {
        let now = Utc::now();
        let total_rows = delete_in_chunks("auth_requests", || async move {
            let result = sqlx::query("DELETE FROM auth_requests WHERE id IN ( \
                    SELECT id FROM auth_requests WHERE expires_at < $1 ORDER BY expires_at ASC LIMIT $2 \
                 )")
            .bind(now)
            .bind(DELETE_CHUNK_SIZE)
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned auth_requests");
        Ok(())
    }

    // Links their device never collected (docs/protocol.md §12.5).
    pub(crate) async fn delete_expired_sent_links(&self) -> AppResult<()> {
        let now = Utc::now();
        let total_rows = delete_in_chunks("sent_links", || async move {
            let result = sqlx::query(
                "DELETE FROM sent_links WHERE (target_device_id, id) IN ( \
                SELECT target_device_id, id FROM sent_links WHERE expires_at < $1 \
                ORDER BY expires_at ASC LIMIT $2 \
             )",
            )
            .bind(now)
            .bind(DELETE_CHUNK_SIZE)
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned sent_links");
        Ok(())
    }

    pub(crate) async fn delete_old_audit_logs(&self, config: &Config) -> AppResult<()> {
        let cutoff = Utc::now() - chrono::Duration::seconds(config.audit_log_retention_secs);
        let total_rows = delete_in_chunks("audit_logs", || async move {
            let result = sqlx::query(
                "DELETE FROM audit_logs WHERE id IN ( \
                SELECT id FROM audit_logs WHERE created_at < $1 ORDER BY created_at ASC LIMIT $2 \
             )",
            )
            .bind(cutoff)
            .bind(DELETE_CHUNK_SIZE)
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned audit_logs");
        Ok(())
    }

    // Deletes old `tab` / `window` tombstones. These can't be restored and their
    // ids are never reused, so they're safe to drop. Bookmark tombstones are
    // never touched: they stay until a `restore`, and `/snapshot` needs them.
    //
    // The matching `sync_objects` ledger rows are deleted in the same
    // transaction. Afterwards, any new op on that tab/window id is rejected as
    // `object_not_found`, which is fine since the id is dead. Closed tabs still
    // stay out of snapshots (`filter_tombstoned` drops them anyway), and replay
    // detection uses `devices.last_device_sequence`, not this table.
    pub(crate) async fn delete_old_ephemeral_tombstones(&self, config: &Config) -> AppResult<()> {
        let cutoff =
            Utc::now() - chrono::Duration::seconds(config.ephemeral_tombstone_retention_secs);
        let total_rows = delete_in_chunks("tombstones", || async move {
            self.expire_tombstones(cutoff).await
        })
        .await?;
        tracing::debug!(
            rows = total_rows,
            "housekeeping: pruned ephemeral tombstones and their sync_objects ledger rows"
        );
        Ok(())
    }

    // `history_visit_hours` (the table in `migrations/0001_init.sql`,
    // docs/protocol.md §8.3.2) buckets visit COUNTS by real visit time,
    // independent of `sync_operations`/`sync::compaction`'s upload-time-based
    // pruning — so unlike every other table this module prunes, its retention
    // cutoff is per-user (each account's own `user_settings.history_retention`),
    // not one fixed interval from `Config`. Users with `history_retention`
    // `'unlimited'`, an unrecognized value, or no `user_settings` row at all are
    // never pruned here (the `IN (...)` list below only ever matches the four
    // finite values) — matching `sync::snapshot::history_retention_cutoff`'s own
    // "falls open" convention for those same cases.
    //
    // The extra day of slack mirrors `sync::stats::stats`'s own documented
    // imprecision (`history_visit_hours_sum`'s doc comment): bucket granularity
    // is one hour, and a dashboard read racing this sweep right at the boundary
    // should never see a count dip below what the account's retention window
    // actually promises. Pruning a day late costs a handful of extra small rows
    // per account, not a correctness problem.
    pub(crate) async fn delete_old_history_visit_hours(&self) -> AppResult<()> {
        let total_rows = delete_in_chunks("history_visit_hours", || async move {
            self.expire_history().await
        })
        .await?;
        tracing::debug!(
            rows = total_rows,
            "housekeeping: pruned history_visit_hours"
        );
        Ok(())
    }

    // Deletes unpinned restore points older than `RESTORE_POINT_RETENTION_DAYS`
    // (docs/protocol.md §16), never an account's newest point. Each chunk also
    // credits exactly the deleted `size_bytes` back to
    // `sync_stats.restore_point_bytes` in the same transaction, so the counter
    // cannot drift.
    pub(crate) async fn prune_restore_points(&self, config: &Config) -> AppResult<()> {
        let cutoff = Utc::now() - chrono::Duration::seconds(config.restore_points.retention_secs);
        let total_rows = delete_in_chunks("bookmark_restore_points", || async move {
            self.expire_points(cutoff).await
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned restore points");
        Ok(())
    }
}
