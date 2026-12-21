use super::Database;
use super::{
    files::publish_file,
    snapshot::{compute_objects, history_retention_cutoff, load_active_tombstones, reserve_build},
    stats::lock_user_stats,
};
use crate::config::Config;
use crate::error::AppResult;
use crate::files::{sha256, Staged};
use crate::sync::snapshot::{self as codec, filter_tombstoned, MemoryBudget, Reservation};
use chrono::Utc;
use uuid::Uuid;

impl Database {
    pub(crate) async fn compaction_users(&self) -> AppResult<Vec<Uuid>> {
        let user_ids: Vec<Uuid> = sqlx::query_scalar("SELECT DISTINCT user_id FROM devices")
            .fetch_all(&self.pool)
            .await?;
        Ok(user_ids)
    }

    pub(crate) async fn compact_user(
        &self,
        config: &Config,
        budget: &MemoryBudget,
        user_id: Uuid,
    ) -> AppResult<()> {
        // Held across both passes and the prune: a pass may build the
        // account twice.
        let reserved = reserve_build(&self.pool, budget, user_id).await?;
        let Some(parts) = self
            .compact_pass(config, &reserved, user_id, Vec::new())
            .await?
        else {
            return Ok(());
        };
        // On SQLite the pass's transaction holds the only connection, so a
        // separate store gets the parts between two passes. The second one
        // writes them only if it builds the same bytes. Otherwise they stay
        // unpublished, expire, and the next run starts over.
        // ponytail: builds the snapshot twice, and an acknowledgement that
        // lands between the passes defers it to the next run. Stage inside
        // the pass if SQLite ever gets a second connection.
        let mut staged = Vec::with_capacity(parts.len());
        for data in &parts {
            staged.push(self.stage_file(user_id, data, None).await?);
        }
        self.compact_pass(config, &reserved, user_id, staged)
            .await?;
        Ok(())
    }

    /// One compaction of `user_id`, writing a new snapshot's parts with the
    /// files in `staged` when it has them. Returns the parts instead when
    /// they need a separate store and `staged` does not hold them.
    async fn compact_pass(
        &self,
        config: &Config,
        reserved: &Reservation<'_>,
        user_id: Uuid,
        staged: Vec<Staged>,
    ) -> AppResult<Option<Vec<Vec<u8>>>> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;

        // The boundary is the lowest cursor acknowledged by the user's active
        // devices (docs/protocol.md §11(1)).
        //
        // - `COALESCE` per row (not around `MIN`) so a device that never called
        //   `/changes` counts as 0 instead of being ignored.
        // - Joining on `user_id` too lets Postgres use the
        //   `(user_id, device_id)` index.
        // - Devices inactive past `inactive_device_compaction_grace_period_secs`
        //   are skipped, so an abandoned device can't block compaction forever.
        //   New devices age from `created_at`.
        // - Devices that never called `/changes` are skipped after the shorter
        //   `never_synced_device_compaction_grace_period_secs`, since uploads
        //   alone keep them looking active.
        let inactive_device_cutoff = Utc::now()
            - chrono::Duration::seconds(config.inactive_device_compaction_grace_period_secs);
        let never_synced_device_cutoff = Utc::now()
            - chrono::Duration::seconds(config.never_synced_device_compaction_grace_period_secs);

        let ack_boundary: Option<i64> = sqlx::query_scalar(
            r#"
        SELECT MIN(COALESCE(sc.cursor_value, 0))
        FROM devices d
        LEFT JOIN sync_cursors sc ON sc.user_id = d.user_id AND sc.device_id = d.id
        WHERE d.user_id = $1 AND d.revoked_at IS NULL
          AND COALESCE(d.last_seen_at, d.created_at) > $2
          AND (sc.cursor_value IS NOT NULL OR d.created_at > $3)
        "#,
        )
        .bind(user_id)
        .bind(inactive_device_cutoff)
        .bind(never_synced_device_cutoff)
        .fetch_one(&mut *tx)
        .await?;

        let max_op_cursor: i64 = sqlx::query_scalar(r#"SELECT COALESCE(MAX(server_cursor), 0) as "c!" FROM sync_operations WHERE user_id = $1"#)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;

        // No active devices left, so nothing still needs the raw log.
        // Compact everything.
        let ack_boundary = ack_boundary.unwrap_or(max_op_cursor);

        // Never trust a boundary above the highest real cursor.
        let ack_boundary = ack_boundary.min(max_op_cursor);

        if ack_boundary <= 0 {
            return Ok(None); // nothing universally acknowledged yet
        }

        // Skip rebuilding the snapshot when too few new ops arrived; rebuilding
        // means parsing and rewriting the whole snapshot. Deferring is always
        // safe. A user with no snapshot yet always gets one.
        //
        // Only the rebuild is skipped, never the prune below. Otherwise a quiet
        // account could leave a backlog stuck forever.
        const MIN_NEW_OPERATIONS_TO_COMPACT: i64 = 200;

        let latest_snapshot_cursor: i64 = sqlx::query_scalar(r#"SELECT COALESCE(MAX(snapshot_cursor), 0) as "c!" FROM sync_snapshots WHERE user_id = $1"#)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;

        if latest_snapshot_cursor > 0
            && ack_boundary - latest_snapshot_cursor < MIN_NEW_OPERATIONS_TO_COMPACT
        {
            // Only reads so far; nothing to commit.
            tx.rollback().await?;
            // A returning device can lower the acknowledgement boundary
            // below the existing snapshot while a backlog is draining.
            self.prune_compacted_operations(
                config,
                user_id,
                ack_boundary.min(latest_snapshot_cursor),
            )
            .await?;
            return Ok(None);
        }

        // A snapshot must cover the boundary before anything is deleted
        // (docs/protocol.md §11(2)). Reuse one from an earlier run if it exists.
        let existing: Option<i64> = sqlx::query_scalar(
            "SELECT snapshot_cursor FROM sync_snapshots WHERE user_id = $1 AND snapshot_cursor =
             $2",
        )
        .bind(user_id)
        .bind(ack_boundary)
        .fetch_optional(&mut *tx)
        .await?;

        if existing.is_none() {
            // Old historyVisits are left out of the snapshot here, which is how
            // history retention is applied. Their raw rows get pruned below.
            let history_cutoff = history_retention_cutoff(&mut *tx, user_id).await?;
            let (_, objects_map) = compute_objects(
                &mut tx,
                &self.files,
                reserved,
                user_id,
                Some(ack_boundary),
                history_cutoff,
            )
            .await?;

            let tombstones = load_active_tombstones(&mut *tx, user_id, Some(ack_boundary)).await?;

            let mut objects = filter_tombstoned(objects_map, &tombstones);
            // The same state always compresses to the same parts, which the
            // second SQLite pass relies on.
            objects.sort_unstable_by(|a, b| {
                (&a.object_type, a.object_id).cmp(&(&b.object_type, b.object_id))
            });

            // Self-heal for bulk history chunks compacted *before*
            // `Database::append`'s permanent-dedup fix was deployed
            // (see the `known_bulk` lookup there): such a chunk's ledger row was
            // never written, and once its `sync_operations` row was deleted by
            // the prune below, the ledger can't be backfilled from SQL alone —
            // its only remaining copy is inside this compressed snapshot blob.
            // So instead: every time an object set is folded into a snapshot
            // here, insert a ledger row for every bulk history object it
            // contains, `ON CONFLICT DO NOTHING` (cheap once already healed).
            // Must run in the same transaction, before `tx.commit()` and before
            // `prune_compacted_operations` below — from the next compaction run
            // on, a bulk object can then never lose both its `sync_operations`
            // row and its ledger row at the same time, closing the gap this
            // fixes. A one-time backfill covered the rows that still existed in
            // `sync_operations` when the ledger was introduced; this covers the
            // rest, one compaction at a time.
            let bulk_ids: Vec<Uuid> = objects
                .iter()
                .filter(|o| o.object_type == "historyVisit" && o.operation_type == "bulkImport")
                .map(|o| o.object_id)
                .collect();
            dialect!(
                {
                    if !bulk_ids.is_empty() {
                        sqlx::query(
                            r#"
                INSERT INTO sync_objects (user_id, object_type, object_id)
                SELECT $1, 'historyVisit', u.object_id
                FROM UNNEST($2::uuid[]) AS u(object_id)
                ON CONFLICT DO NOTHING
                "#,
                        )
                        .bind(user_id)
                        .bind(&bulk_ids)
                        .execute(&mut *tx)
                        .await?;
                    }
                },
                {
                    for id in bulk_ids {
                        sqlx::query(
                            "INSERT INTO sync_objects(user_id,object_type,object_id) VALUES
                             ($1,'historyVisit',$2) ON CONFLICT DO NOTHING",
                        )
                        .bind(user_id)
                        .bind(id)
                        .execute(&mut *tx)
                        .await?;
                    }
                }
            );
            let parts = dialect!(
                vec![codec::compress_snapshot_data_async(objects).await?],
                codec::compress_snapshot_parts(objects).await?
            );
            let staged_first = dialect!(false, matches!(self.files, crate::files::Files::Store(_)));
            if staged_first
                && (staged.len() != parts.len()
                    || staged
                        .iter()
                        .zip(&parts)
                        .any(|(s, data)| s.sha256 != sha256(data)))
            {
                tx.rollback().await?;
                return Ok(Some(parts));
            }
            let count = parts.len() as i64;
            let snapshot_bytes: i64 = parts.iter().map(|data| codec::uncompressed_len(data)).sum();
            let mut staged = staged.into_iter();
            for (index, data) in parts.into_iter().enumerate() {
                let staged = match staged.next() {
                    Some(staged) => staged,
                    None => self.stage_file(user_id, &data, None).await?,
                };
                let insert = sqlx::query(dialect!(
                    "INSERT INTO sync_snapshots(user_id,snapshot_cursor,encryption_version,data,file_id,data_sha256)
                     VALUES ($1,$2,0,$3,$4,$5)",
                    "INSERT INTO sync_snapshots(user_id,snapshot_cursor,encryption_version,data,file_id,data_sha256,part,parts)
                     VALUES ($1,$2,0,$3,$4,$5,$6,$7)"
                 ))
                .bind(user_id)
                .bind(ack_boundary)
                .bind(staged.inline(&data))
                .bind(staged.file_id())
                .bind(&staged.sha256);
                let insert = dialect!(
                    {
                        let _ = (index, count);
                        insert
                    },
                    insert.bind(index as i64).bind(count)
                );
                insert.execute(&mut *tx).await?;
                publish_file(&mut tx, &staged).await?;
            }

            // Recount `sync_stats` from scratch (the `sync_stats` table in migrations/0001_init.sql).
            //
            // Objects and tombstones are both read "as of now", so they match.
            // This is usually cheap since `compute_objects` starts from the
            // snapshot just written.
            //
            // Takes the same tag-1 advisory lock as the upload path, so the two
            // can't overwrite each other's counts.
            lock_user_stats(&mut tx, user_id).await?;

            let (_, stats_objects_map) = compute_objects(
                &mut tx,
                &self.files,
                reserved,
                user_id,
                None,
                history_cutoff,
            )
            .await?;

            // Read tombstones again now that we hold the lock.
            let now_tombstones = load_active_tombstones(&mut *tx, user_id, None).await?;

            let stats_objects = filter_tombstoned(stats_objects_map, &now_tombstones);

            // A full recount, so it can't go negative.
            let mut bookmark_count: i64 = 0;
            let mut tab_count: i64 = 0;
            for obj in &stats_objects {
                match obj.object_type.as_str() {
                    "bookmark" | "bookmarkFolder" => bookmark_count += 1,
                    "tab" => tab_count += 1,
                    _ => {}
                }
            }

            // Storage is what the account still occupies: the log as
            // uploads charged it plus the snapshot's uncompressed JSON. The
            // prune below subtracts the rows it deletes, so the log is
            // counted as it stands now.
            sqlx::query(
                r#"
            INSERT INTO sync_stats (user_id, bookmark_count, tab_count, storage_bytes, updated_at)
            VALUES ($1, $2, $3, $4 + (SELECT CAST(COALESCE(SUM(payload_bytes), 0) AS BIGINT)
                                      FROM sync_operations WHERE user_id = $1), CURRENT_TIMESTAMP)
            ON CONFLICT (user_id) DO UPDATE SET
                bookmark_count = EXCLUDED.bookmark_count,
                tab_count = EXCLUDED.tab_count,
                storage_bytes = EXCLUDED.storage_bytes,
                updated_at = CURRENT_TIMESTAMP
            "#,
            )
            .bind(user_id)
            .bind(bookmark_count)
            .bind(tab_count)
            .bind(snapshot_bytes)
            .execute(&mut *tx)
            .await?;
        }

        // The new snapshot replaces older ones for this user. Small delete, so
        // it's fine in this transaction.
        sqlx::query("DELETE FROM sync_snapshots WHERE user_id = $1 AND snapshot_cursor < $2")
            .bind(user_id)
            .bind(ack_boundary)
            .execute(&mut *tx)
            .await?;

        // Commit before pruning. Row locks last until commit, so this frees the
        // `sync_stats` lock before the slow delete loop, and uploads don't wait.
        tx.commit().await?;

        // Delete rows the committed snapshot now covers, in separate short
        // transactions. If we crash midway, the rest is picked up next pass.
        self.prune_compacted_operations(config, user_id, ack_boundary)
            .await?;

        Ok(None)
    }
}
