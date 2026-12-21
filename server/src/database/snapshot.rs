use std::collections::HashMap;

use chrono::{DateTime, Utc};
use futures::TryStreamExt;
use uuid::Uuid;

use crate::error::AppResult;
use crate::files::{Files, Stored};

use crate::sync::conflict::OrderingKey;
use crate::sync::model::SnapshotObject;
use crate::sync::snapshot::{
    decompress_snapshot_data_async, flush_object_group, MemoryBudget, Reservation,
    SnapshotSourceRow, OBJECT_OVERHEAD_BYTES,
};

/// Reserves `user_id`'s share of `budget` for one object build, sized by
/// the bytes the account stores plus [`OBJECT_OVERHEAD_BYTES`] for each
/// object it has created. Every build reserves here before opening
/// its transaction, so a build waiting for room holds no connection that a
/// running build might need.
pub(super) async fn reserve_build<'b>(
    pool: &sqlx::Pool<super::Engine>,
    budget: &'b MemoryBudget,
    user_id: Uuid,
) -> AppResult<Reservation<'b>> {
    budget
        .reserve_current(|| async move {
            let bytes: i64 = sqlx::query_scalar(
                "SELECT COALESCE((SELECT storage_bytes FROM sync_stats WHERE user_id = $1), 0)
                      + (SELECT COUNT(*) FROM sync_objects WHERE user_id = $1) * $2",
            )
            .bind(user_id)
            .bind(OBJECT_OVERHEAD_BYTES)
            .fetch_one(pool)
            .await?;
            AppResult::Ok(bytes)
        })
        .await
}
/// Streams rows grouped by object and merges each group as soon as the next
/// one starts. Only one object's rows are in memory at a time.
async fn fold_new_rows_into_objects(
    mut rows: impl futures::Stream<Item = Result<SnapshotSourceRow, sqlx::Error>> + Unpin,
    objects: &mut HashMap<(String, Uuid), SnapshotObject>,
) -> AppResult<()> {
    let mut current_key: Option<(String, Uuid)> = None;
    let mut group: Vec<SnapshotSourceRow> = Vec::new();

    while let Some(row) = rows.try_next().await? {
        let key = (row.object_type.clone(), row.object_id);
        if current_key.as_ref() != Some(&key) {
            if let Some((object_type, object_id)) = current_key.take() {
                flush_object_group(object_type, object_id, std::mem::take(&mut group), objects);
            }
            current_key = Some(key);
        }
        group.push(row);
    }
    if let Some((object_type, object_id)) = current_key {
        flush_object_group(object_type, object_id, group, objects);
    }
    Ok(())
}

/// Turns the account's `history_retention` setting into a cutoff time for
/// `historyVisit` ops. Returns `None` for "unlimited", unknown values, or no
/// settings (keep data when unsure).
///
/// Visits are encrypted, so the cutoff uses upload time
/// (`sync_operations.created_at`), not the visit's real time.
///
/// [`compute_objects`] applies it twice: in SQL on new rows, and in memory
/// on objects from the saved snapshot.
pub(super) async fn history_retention_cutoff<'e, E>(
    executor: E,
    user_id: Uuid,
) -> AppResult<Option<DateTime<Utc>>>
where
    E: sqlx::Executor<'e, Database = super::Engine>,
{
    let retention: Option<String> =
        sqlx::query_scalar("SELECT history_retention FROM user_settings WHERE user_id = $1")
            .bind(user_id)
            .fetch_optional(executor)
            .await?;

    let days: i64 = match retention.as_deref() {
        Some("7d") => 7,
        Some("30d") => 30,
        Some("90d") => 90,
        Some("1y") => 365,
        _ => return Ok(None),
    };
    Ok(Some(Utc::now() - chrono::Duration::days(days)))
}

#[derive(sqlx::FromRow)]
struct SnapshotPart {
    snapshot_cursor: i64,
    data: Option<Vec<u8>>,
    file_id: Option<Uuid>,
    data_sha256: Option<Vec<u8>>,
    part: i64,
    parts: i64,
}

/// Read the complete set at one cursor, checking each digest and rejecting
/// gaps (including a missing tail). Pruning only needs the integrity pass.
pub(super) async fn load_base(
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    files: &Files,
    user_id: Uuid,
    ceiling: i64,
    history_cutoff: Option<DateTime<Utc>>,
    decode: bool,
) -> AppResult<(i64, HashMap<(String, Uuid), SnapshotObject>)> {
    let mut rows = sqlx::query_as::<_, SnapshotPart>(dialect!(
        "SELECT snapshot_cursor,data,file_id,data_sha256,0::bigint AS part,1::bigint AS parts
         FROM sync_snapshots WHERE user_id=$1 AND snapshot_cursor<=$2
         ORDER BY snapshot_cursor DESC LIMIT 1",
        "SELECT snapshot_cursor,data,file_id,data_sha256,part,parts FROM sync_snapshots
         WHERE user_id=$1 AND snapshot_cursor=(SELECT MAX(snapshot_cursor) FROM sync_snapshots
         WHERE user_id=$1 AND snapshot_cursor<=$2) ORDER BY part"
    ))
    .bind(user_id)
    .bind(ceiling)
    .fetch(&mut **tx);
    let mut cursor = 0;
    let mut objects = HashMap::new();
    let mut expected = 0;
    let mut seen = 0;
    while let Some(row) = rows.try_next().await? {
        if seen == 0 {
            expected = row.parts;
            cursor = row.snapshot_cursor;
        }
        if row.part != seen || row.parts != expected || row.snapshot_cursor != cursor {
            return Err(anyhow::anyhow!("inconsistent snapshot parts").into());
        }
        let data = files
            .open(Stored {
                inline: row.data,
                file_id: row.file_id,
                len: None,
                sha256: row.data_sha256,
            })
            .await?;
        if decode {
            for object in decompress_snapshot_data_async(data).await? {
                if history_cutoff
                    .is_none_or(|c| object.object_type != "historyVisit" || object.created_at >= c)
                {
                    objects.insert((object.object_type.clone(), object.object_id), object);
                }
            }
        }
        seen += 1;
    }
    if seen != expected {
        return Err(anyhow::anyhow!("incomplete snapshot").into());
    }
    Ok((cursor, objects))
}

/// Computes every object's current state as of `ceiling` (or now). Starts
/// from the latest saved snapshot at or below the ceiling and merges newer
/// ops on top, so deleted old rows aren't needed.
///
/// `history_cutoff` drops older `historyVisit` ops (`None` disables it).
///
/// Returns `(resolved_cursor, objects_by_key)`. Callers filter tombstones
/// themselves, and keep `_reserved` (from [`reserve_build`]) until they have
/// dropped the objects.
pub(super) async fn compute_objects(
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    files: &Files,
    _reserved: &Reservation<'_>,
    user_id: Uuid,
    ceiling: Option<i64>,
    history_cutoff: Option<DateTime<Utc>>,
) -> AppResult<(i64, HashMap<(String, Uuid), SnapshotObject>)> {
    let (base_cursor, mut objects) = load_base(
        tx,
        files,
        user_id,
        ceiling.unwrap_or(i64::MAX),
        history_cutoff,
        true,
    )
    .await?;
    // During compaction a delete is resolved separately at the prefix
    // boundary. Folding it here could erase the base for a later edit.
    let compacting = ceiling.is_some();
    let ceiling = ceiling.unwrap_or(i64::MAX);
    let max_op_cursor: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(server_cursor),0) FROM sync_operations WHERE user_id=$1 AND
         server_cursor <= $2",
    )
    .bind(user_id)
    .bind(ceiling)
    .fetch_one(&mut **tx)
    .await?;
    let resolved_cursor = base_cursor.max(max_op_cursor);
    let rows = sqlx::query_as::<_, SnapshotSourceRow>(
        "SELECT object_type, object_id, operation_type, encryption_version, payload,
                lamport_timestamp, device_id, operation_id, created_at, visit_count
         FROM sync_operations
         WHERE user_id = $1 AND server_cursor > $2 AND server_cursor <= $3
           AND (object_type <> 'historyVisit' OR created_at >= $4 OR $4 IS NULL)
           AND NOT ($5 AND object_type IN ('bookmark','bookmarkFolder')
                    AND operation_type = 'delete' AND encryption_version > 0)
         ORDER BY object_type, object_id",
    )
    .bind(user_id)
    .bind(base_cursor)
    .bind(ceiling)
    .bind(history_cutoff)
    .bind(compacting)
    .fetch(&mut **tx);
    fold_new_rows_into_objects(rows, &mut objects).await?;
    if let Some(cutoff) = history_cutoff {
        objects.retain(|_, obj| obj.object_type != "historyVisit" || obj.created_at >= cutoff);
    }

    Ok((resolved_cursor, objects))
}

/// Active tombstones for `user_id`, keyed by object and valued by the delete
/// op's ordering key (what `filter_tombstoned` compares against).
pub(super) async fn load_active_tombstones<'e, E>(
    executor: E,
    user_id: Uuid,
    ceiling: Option<i64>,
) -> AppResult<HashMap<(String, Uuid), OrderingKey>>
where
    E: sqlx::Executor<'e, Database = super::Engine>,
{
    // Live reads use all current tombstones. A stored prefix must keep
    // the base of a bookmark with any committed operations in the suffix.
    let tombstones = sqlx::query_as::<_, (String, Uuid, i64, Uuid, Uuid)>(
        "SELECT object_type, object_id, lamport_timestamp, device_id, operation_id
         FROM tombstones t
         WHERE user_id = $1 AND active
           AND (CAST($2 AS BIGINT) IS NULL OR (
             deleted_at_cursor <= $2 AND
             (object_type NOT IN ('bookmark','bookmarkFolder') OR NOT EXISTS (
               SELECT 1 FROM sync_operations o
               WHERE o.user_id = t.user_id AND o.object_type = t.object_type
                 AND o.object_id = t.object_id AND o.server_cursor > $2
             ))
           ))",
    )
    .bind(user_id)
    .bind(ceiling)
    .fetch_all(executor)
    .await?
    .into_iter()
    .map(|r| {
        (
            (r.0, r.1),
            OrderingKey {
                lamport_timestamp: r.2,
                device_id: r.3,
                operation_id: r.4,
            },
        )
    })
    .collect();
    Ok(tombstones)
}
