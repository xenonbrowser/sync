use super::{
    snapshot::{compute_objects, history_retention_cutoff, load_active_tombstones, reserve_build},
    Database,
};
use crate::{
    auth::model::AuthenticatedDevice,
    error::{AppError, AppResult},
    sync::{
        model::{DownloadResponse, OperationOut, SnapshotResponse, SnapshotTombstone},
        snapshot::{filter_tombstoned, MemoryBudget},
    },
};
use uuid::Uuid;
#[derive(sqlx::FromRow)]
struct SizedOpRow {
    server_cursor: i64,
    payload_bytes: i32,
}

impl Database {
    pub(crate) async fn changes(
        &self,
        device: &AuthenticatedDevice,
        cursor: i64,
        limit: i64,
        max_payload_bytes: usize,
        generation: Option<&str>,
    ) -> AppResult<DownloadResponse> {
        // One query that reads the cursor bounds and saves the device's cursor.
        //
        // - The upsert only writes when the cursor moved forward, so idle polls
        //   don't write at all.
        // - When it doesn't write, `upsert` returns no rows. That's why we use
        //   `bounds LEFT JOIN upsert ON true`: `bounds` always has one row.
        //   Don't change this to `FROM bounds, upsert`, or idle polls fail
        //   with `RowNotFound`.
        // - The client's cursor is capped at the highest cursor really handed
        //   out (`LEAST($3, allocated.max_allocated)`), so a bad value can't
        //   push compaction's boundary too high.
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        let (min_cursor, max_snapshot, max_allocated) = dialect!(
            {
                let _ = generation;
                let bounds = sqlx::query!(
                    r#"
        WITH bounds AS (
            SELECT
                (SELECT MIN(server_cursor) FROM sync_operations WHERE user_id = $1) AS min_cursor,
                (SELECT MAX(snapshot_cursor) FROM sync_snapshots WHERE user_id = $1) AS max_snapshot
        ),
        allocated AS (
            SELECT COALESCE(
                (SELECT cursor_value FROM sync_cursors WHERE user_id = $1 AND device_id IS NULL),
                0
            ) AS max_allocated
        ),
        upsert AS (
            INSERT INTO sync_cursors (user_id, device_id, cursor_value)
            SELECT $1, $2, LEAST($3, allocated.max_allocated)
            FROM allocated
            ON CONFLICT (user_id, device_id)
            DO UPDATE SET cursor_value = EXCLUDED.cursor_value, updated_at = now()
            WHERE sync_cursors.cursor_value < EXCLUDED.cursor_value
            RETURNING 1 AS ok
        )
        SELECT bounds.min_cursor, bounds.max_snapshot, allocated.max_allocated
        FROM bounds
        CROSS JOIN allocated
        LEFT JOIN upsert ON true
        "#,
                    device.user_id,
                    device.device_id,
                    cursor
                )
                .fetch_one(&mut *tx)
                .await?;

                // After compaction, a device can only resume from the latest snapshot
                // cursor or later (docs/protocol.md §11). Older cursors, including 0
                // for a new device, must resync from a snapshot (§10.3).
                (
                    bounds.min_cursor,
                    bounds.max_snapshot,
                    bounds.max_allocated.unwrap_or(0),
                )
            },
            {
                let bounds = sqlx::query_as::<_, (Option<i64>, Option<i64>, i64, Option<String>)>(
                    "SELECT
                     (SELECT MIN(server_cursor) FROM sync_operations WHERE user_id=$1),
                     (SELECT MAX(snapshot_cursor) FROM sync_snapshots WHERE user_id=$1),
                     COALESCE((SELECT cursor_value FROM sync_cursors WHERE user_id=$1 AND device_id IS
                     NULL),0), (SELECT cursor_generation FROM users WHERE id=$1)",
                )
                .bind(device.user_id)
                .fetch_one(&mut *tx)
                .await?;
                if bounds.3.as_deref() != generation {
                    return Err(AppError::Conflict("cursor_invalid".into()));
                }
                // A device ahead of a restored allocator has not applied
                // that timeline. Do not advance its acknowledgement.
                if cursor <= bounds.2 {
                    sqlx::query(
                        "INSERT INTO sync_cursors(user_id,device_id,cursor_value) VALUES ($1,$2,$3)
                         ON CONFLICT(user_id,device_id) DO UPDATE SET cursor_value=excluded.cursor_value,
                         updated_at=CURRENT_TIMESTAMP
                         WHERE sync_cursors.cursor_value < excluded.cursor_value",
                    )
                    .bind(device.user_id)
                    .bind(device.device_id)
                    .bind(cursor)
                    .execute(&mut *tx)
                    .await?;
                }
                (bounds.0, bounds.1, bounds.2)
            }
        );
        let raw_floor = min_cursor.map(|m| m - 1).unwrap_or(0);
        let snapshot_floor = max_snapshot.unwrap_or(0);
        let floor_cursor = raw_floor.max(snapshot_floor);

        if cursor < floor_cursor {
            tx.commit().await?;
            return Err(AppError::Conflict("cursor_too_old".into()));
        }

        // A cursor above the highest one ever handed out can't be real. This
        // happens after a DB restore. Without this check, the device would get
        // empty pages forever and miss ops. Send it to `/snapshot` instead.
        if cursor > max_allocated {
            tx.commit().await?;
            return Err(AppError::Conflict("cursor_invalid".into()));
        }

        // Two-phase fetch (SEC-03): first read only cursor + byte size for up to
        // `limit + 1` rows, sized from the stored `payload_bytes`, so no payload
        // reaches Rust yet. Bulk-import payloads are legitimately tens of MB, and
        // pulling every row's full payload before applying the byte cap let an
        // attacker force the server to materialize hundreds of megabytes in one
        // request.
        let fetch_limit = limit + 1;
        let sized_rows = sqlx::query_as::<_, SizedOpRow>(
            r#"
        SELECT server_cursor, payload_bytes
        FROM sync_operations
        WHERE user_id = $1 AND server_cursor > $2
        ORDER BY server_cursor ASC
        LIMIT $3
        "#,
        )
        .bind(device.user_id)
        .bind(cursor)
        .bind(fetch_limit)
        .fetch_all(&mut *tx)
        .await?;

        let has_more_by_count = sized_rows.len() as i64 > limit;
        let mut page = sized_rows;
        if has_more_by_count {
            page.truncate(limit as usize);
        }

        // Cap the page by payload bytes. The first row is always kept so paging
        // can't get stuck on a single oversized row.
        let mut accumulated_bytes: i32 = 0;
        let mut byte_cutoff = page.len();
        for (i, row) in page.iter().enumerate() {
            if i > 0 && accumulated_bytes + row.payload_bytes > max_payload_bytes as i32 {
                byte_cutoff = i;
                break;
            }
            accumulated_bytes += row.payload_bytes;
        }
        let has_more_by_bytes = byte_cutoff < page.len();
        if has_more_by_bytes {
            page.truncate(byte_cutoff);
        }

        let has_more = has_more_by_count || has_more_by_bytes;
        let next_cursor = page.last().map(|r| r.server_cursor).unwrap_or(cursor);

        // Only now fetch full rows, scoped to exactly the page just decided.
        let rows = sqlx::query_as::<_, OperationOut>(
            r#"
        SELECT operation_id, device_id, device_sequence, lamport_timestamp, object_type,
               object_id, operation_type, encryption_version, payload, server_cursor, created_at
        FROM sync_operations
        WHERE user_id = $1 AND server_cursor > $2 AND server_cursor <= $3
        ORDER BY server_cursor ASC
        "#,
        )
        .bind(device.user_id)
        .bind(cursor)
        .bind(next_cursor)
        .fetch_all(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(DownloadResponse {
            operations: rows,
            next_cursor,
            has_more,
        })
    }

    pub(crate) async fn snapshot(
        &self,
        user_id: Uuid,
        budget: &MemoryBudget,
    ) -> AppResult<SnapshotResponse> {
        // Read settings before opening the transaction, to keep it short.
        let history_cutoff = history_retention_cutoff(&self.pool, user_id).await?;
        let reserved = reserve_build(&self.pool, budget, user_id).await?;

        // Objects and tombstones are read in one REPEATABLE READ transaction so
        // they match (docs/protocol.md §10.3). Committed right after to keep it short.
        let mut tx = self
            .pool
            .begin_with(dialect!(super::sync::SNAPSHOT_TX_ISOLATION, "BEGIN"))
            .await?;
        let (snapshot_cursor, objects_map) = compute_objects(
            &mut tx,
            &self.files,
            &reserved,
            user_id,
            None,
            history_cutoff,
        )
        .await?;
        let tombstones = load_active_tombstones(&mut *tx, user_id, None).await?;
        let cursor_generation = dialect!(
            None,
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT cursor_generation FROM users WHERE id=$1"
            )
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await?
        );
        tx.commit().await?;
        let objects = filter_tombstoned(objects_map, &tombstones);

        // Highest encryption version the client needs (docs/protocol.md §10.3).
        let encryption_version = objects
            .iter()
            .map(|o| o.encryption_version)
            .max()
            .unwrap_or(0);

        let tombstones = tombstones
            .into_keys()
            .map(|(object_type, object_id)| SnapshotTombstone {
                object_type,
                object_id,
            })
            .collect();
        Ok(SnapshotResponse {
            snapshot_cursor,
            cursor_generation,
            encryption_version,
            objects,
            tombstones,
        })
    }
}
