// Rebuilds each object's current state from the latest stored snapshot plus
// newer ops, and stores snapshots compressed. Used by `/snapshot`, `/stats`,
// and compaction.
use std::collections::HashMap;

use chrono::{DateTime, Utc};
use serde_json::value::RawValue;
use uuid::Uuid;

use crate::error::AppResult;

use super::conflict::OrderingKey;
use super::model::{SnapshotLayer, SnapshotObject};
use super::vocabulary;

const MIB: u64 = 1024 * 1024;

/// Memory a build charges per object on top of the payload bytes. Measured:
/// about 570 bytes held per object while building, and 330 more for its
/// response JSON. Without it, an account of many tiny objects would reserve
/// far less than its build holds.
pub const OBJECT_OVERHEAD_BYTES: i64 = 1024;

/// The memory every object build shares (`Config::snapshot_memory_budget_mb`),
/// one permit per MiB. A build loads a whole account, so a count of builds
/// would let that many accounts at their quota run at once.
pub struct MemoryBudget {
    permits: tokio::sync::Semaphore,
    mib: u32,
}

/// A build's share of [`MemoryBudget`], returned to it when dropped. Building
/// objects requires one.
pub struct Reservation<'a>(tokio::sync::SemaphorePermit<'a>);

impl MemoryBudget {
    pub fn new(mib: u32) -> Self {
        Self {
            permits: tokio::sync::Semaphore::new(mib as usize),
            mib,
        }
    }

    /// A build's share: the `bytes` it holds in MiB, at least 1 and at most
    /// the whole budget, so an account larger than the budget builds alone.
    fn share(&self, bytes: i64) -> u32 {
        u32::try_from(u64::try_from(bytes).unwrap_or(0).div_ceil(MIB))
            .unwrap_or(u32::MAX)
            .clamp(1, self.mib)
    }

    /// Waits for room for a build holding `bytes`. Waiters are served in
    /// order.
    pub async fn reserve(&self, bytes: i64) -> Reservation<'_> {
        Reservation(
            self.permits
                .acquire_many(self.share(bytes))
                .await
                .expect("the memory budget is never closed"),
        )
    }

    /// [`reserve`](Self::reserve) for the size `stored` reads, read again
    /// once admitted: uploads can grow the account while its build waits.
    /// A share that has become too small goes back and the build waits for
    /// the new one.
    pub async fn reserve_current<F, Fut, E>(&self, mut stored: F) -> Result<Reservation<'_>, E>
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = Result<i64, E>>,
    {
        let mut reserved = self.reserve(stored().await?).await;
        loop {
            let now = stored().await?;
            if reserved.0.num_permits() >= self.share(now) as usize {
                return Ok(reserved);
            }
            drop(reserved);
            reserved = self.reserve(now).await;
        }
    }
}

/// Max size a stored snapshot may decompress to. Real snapshots are
/// 30-50MB; this leaves room while stopping a gzip bomb.
const MAX_DECOMPRESSED_SNAPSHOT_BYTES: u64 = 256 * 1024 * 1024;

#[derive(sqlx::FromRow)]
pub(crate) struct SnapshotSourceRow {
    pub(crate) object_type: String,
    pub(crate) object_id: Uuid,
    pub(crate) operation_type: String,
    pub(crate) encryption_version: i32,
    #[sqlx(json)]
    pub(crate) payload: Box<RawValue>,
    // Not in the output; used to rebuild each op's `OrderingKey` in Rust.
    pub(crate) lamport_timestamp: i64,
    pub(crate) device_id: Uuid,
    pub(crate) operation_id: Uuid,
    // Kept so retention can still prune historyVisits stored in a snapshot
    // (see `SnapshotObject::created_at`).
    pub(crate) created_at: DateTime<Utc>,
    // Visit count for bulk history ops (docs/protocol.md §8.3). NULL means one.
    pub(crate) visit_count: Option<i32>,
}

impl SnapshotSourceRow {
    fn ordering_key(&self) -> OrderingKey {
        OrderingKey {
            lamport_timestamp: self.lamport_timestamp,
            device_id: self.device_id,
            operation_id: self.operation_id,
        }
    }
}

const FIELD_MERGE_OBJECT_TYPES: &[&str] = &["bookmark", "bookmarkFolder"];

/// Merges a bookmark/bookmarkFolder's saved state (`base`, from a snapshot)
/// with newer ops (sorted by [`OrderingKey`]). Treating
/// `base` as the first op gives the same result as merging the full history
/// (docs/protocol.md §8.2), which is why compaction can delete old rows.
///
/// Uses whole-object LWW instead if any payload is encrypted or the type
/// doesn't need field merging.
fn combine_object(
    object_type: String,
    object_id: Uuid,
    base: Option<SnapshotObject>,
    new_ops_ascending: Vec<SnapshotSourceRow>,
) -> Option<SnapshotObject> {
    if new_ops_ascending.is_empty() {
        return base;
    }

    let new_all_plaintext = new_ops_ascending
        .iter()
        .all(|op| op.encryption_version == 0);
    let base_plaintext = base.as_ref().is_none_or(|b| b.encryption_version == 0);

    if new_all_plaintext
        && base_plaintext
        && FIELD_MERGE_OBJECT_TYPES.contains(&object_type.as_str())
    {
        // The only place the server reads inside a payload. One it cannot
        // parse falls back to last-writer-wins below.
        let payloads: Option<Vec<serde_json::Value>> = base
            .iter()
            .map(|b| &b.payload)
            .chain(new_ops_ascending.iter().map(|op| &op.payload))
            .map(|payload| serde_json::from_str(payload.get()).ok())
            .collect();
        let merged = payloads
            .as_deref()
            .and_then(super::conflict::merge_bookmark_fields)
            .and_then(|merged| serde_json::value::to_raw_value(&merged).ok());
        if let Some(merged) = merged {
            // Not subject to history retention, but still needs a
            // `created_at`; use the latest op's upload time.
            let created_at = new_ops_ascending
                .iter()
                .map(|op| op.created_at)
                .chain(base.as_ref().map(|b| b.created_at))
                .max()
                .expect("new_ops_ascending checked non-empty above");
            // The object's key is the higher of `base`'s key and the newest
            // op's key, so tombstones compare against the true latest write.
            let newest_new_key = new_ops_ascending
                .last()
                .map(SnapshotSourceRow::ordering_key)
                .expect("new_ops_ascending checked non-empty above");
            let ordering_key = base
                .as_ref()
                .map(|b| b.ordering_key().max(newest_new_key))
                .unwrap_or(newest_new_key);
            return Some(SnapshotObject {
                object_type,
                object_id,
                // A merged payload shaped like a `create` payload.
                operation_type: "create".to_string(),
                encryption_version: 0,
                payload: merged,
                created_at,
                // Only historyVisit has a visit count.
                visit_count: None,
                lamport_timestamp: ordering_key.lamport_timestamp,
                device_id: ordering_key.device_id,
                operation_id: ordering_key.operation_id,
                layers: Vec::new(),
            });
        }
    }

    let all_encrypted = new_ops_ascending
        .iter()
        .all(|op| op.encryption_version >= 1)
        && base.as_ref().is_none_or(|b| b.encryption_version >= 1);
    if all_encrypted && LAYERED_OBJECT_TYPES.contains(&object_type.as_str()) {
        return Some(combine_layered(
            object_type,
            object_id,
            base,
            new_ops_ascending,
        ));
    }

    // Whole-object LWW: the last (highest-key) op wins and replaces `base`.
    let winner = new_ops_ascending
        .into_iter()
        .last()
        .expect("checked non-empty above");
    Some(SnapshotObject {
        object_type,
        object_id,
        operation_type: winner.operation_type,
        encryption_version: winner.encryption_version,
        payload: winner.payload,
        created_at: winner.created_at,
        visit_count: winner.visit_count.map(|v| v as i64),
        lamport_timestamp: winner.lamport_timestamp,
        device_id: winner.device_id,
        operation_id: winner.operation_id,
        layers: Vec::new(),
    })
}

/// Encrypted object types whose operations can carry only some fields (a
/// bookmark's `update` or `move`, a tab's `activate`).
const LAYERED_OBJECT_TYPES: &[&str] = &["bookmark", "bookmarkFolder", "tab", "window", "tabGroup"];

/// Operation types whose payload is the object's whole state. Everything
/// before the latest of these is superseded and dropped.
const FULL_STATE_OPERATIONS: &[&str] = &["create", "restore"];

/// How many operations of one type are kept after the latest full-state
/// operation. Bounds an object that is changed endlessly (a tab activated
/// every time it is switched to) without letting that flood push out its
/// other kinds of change.
const MAX_LAYERS_PER_OPERATION_TYPE: usize = 8;

/// One operation of an object, as `combine_layered` sees it.
struct Link {
    operation_type: String,
    encryption_version: i32,
    payload: Box<RawValue>,
    created_at: DateTime<Utc>,
    visit_count: Option<i64>,
    key: OrderingKey,
}

impl SnapshotLayer {
    fn ordering_key(&self) -> OrderingKey {
        OrderingKey {
            lamport_timestamp: self.lamport_timestamp,
            device_id: self.device_id,
            operation_id: self.operation_id,
        }
    }
}

impl Link {
    fn from_row(row: SnapshotSourceRow) -> Self {
        Link {
            key: row.ordering_key(),
            operation_type: row.operation_type,
            encryption_version: row.encryption_version,
            payload: row.payload,
            created_at: row.created_at,
            visit_count: row.visit_count.map(|v| v as i64),
        }
    }
}

/// Encrypted counterpart of the plaintext field merge: the server can't read
/// the fields, so it keeps the chain of operations since the object's latest
/// full state and lets the reader fold them in order. The object's own fields
/// stay those of the latest operation, as for whole-object LWW, so readers that
/// ignore `layers` see what they always did.
fn combine_layered(
    object_type: String,
    object_id: Uuid,
    base: Option<SnapshotObject>,
    new_ops_ascending: Vec<SnapshotSourceRow>,
) -> SnapshotObject {
    let mut links: Vec<Link> = Vec::new();
    if let Some(base) = base {
        for layer in base.layers {
            links.push(Link {
                key: layer.ordering_key(),
                operation_type: layer.operation_type,
                encryption_version: base.encryption_version,
                payload: layer.payload,
                created_at: base.created_at,
                visit_count: None,
            });
        }
        links.push(Link {
            key: OrderingKey {
                lamport_timestamp: base.lamport_timestamp,
                device_id: base.device_id,
                operation_id: base.operation_id,
            },
            operation_type: base.operation_type,
            encryption_version: base.encryption_version,
            payload: base.payload,
            created_at: base.created_at,
            visit_count: base.visit_count,
        });
    }
    links.extend(new_ops_ascending.into_iter().map(Link::from_row));
    links.sort_by_key(|l| l.key);
    // Snapshots saved before ordering keys were stored have nil operation
    // ids; those must not be mistaken for each other.
    links.dedup_by(|a, b| !a.key.operation_id.is_nil() && a.key.operation_id == b.key.operation_id);

    let winner = links.pop().expect("an object has at least one operation");

    // Nothing before the latest full state matters.
    if let Some(at) = links
        .iter()
        .rposition(|l| FULL_STATE_OPERATIONS.contains(&l.operation_type.as_str()))
    {
        links.drain(..at);
    }

    // A deletion carries no state, and the winner may itself be one.
    links.retain(|l| !vocabulary::is_terminal_operation(&object_type, &l.operation_type));

    // Newest first, so the cap keeps the latest of each partial type.
    let mut kept_by_type: HashMap<String, usize> = HashMap::new();
    let mut layers: Vec<SnapshotLayer> = Vec::new();
    for link in links.into_iter().rev() {
        if !FULL_STATE_OPERATIONS.contains(&link.operation_type.as_str()) {
            let kept = kept_by_type.entry(link.operation_type.clone()).or_insert(0);
            if *kept >= MAX_LAYERS_PER_OPERATION_TYPE {
                continue;
            }
            *kept += 1;
        }
        layers.push(SnapshotLayer {
            operation_type: link.operation_type,
            payload: link.payload,
            lamport_timestamp: link.key.lamport_timestamp,
            device_id: link.key.device_id,
            operation_id: link.key.operation_id,
        });
    }
    layers.reverse();
    if vocabulary::is_terminal_operation(&object_type, &winner.operation_type) {
        layers.clear();
    }
    // A full-state winner has nothing before it that matters.
    if FULL_STATE_OPERATIONS.contains(&winner.operation_type.as_str()) {
        layers.clear();
    }

    SnapshotObject {
        object_type,
        object_id,
        operation_type: winner.operation_type,
        encryption_version: winner.encryption_version,
        payload: winner.payload,
        created_at: winner.created_at,
        visit_count: winner.visit_count,
        lamport_timestamp: winner.key.lamport_timestamp,
        device_id: winner.key.device_id,
        operation_id: winner.key.operation_id,
        layers,
    }
}

/// Sorts one object's rows by `OrderingKey` and merges them into `objects`.
/// Called once per object while streaming, so each group can be freed early.
pub(crate) fn flush_object_group(
    object_type: String,
    object_id: Uuid,
    mut ops: Vec<SnapshotSourceRow>,
    objects: &mut HashMap<(String, Uuid), SnapshotObject>,
) {
    // Rows arrive grouped by object, not sorted by `OrderingKey`; sort here.
    ops.sort_by_key(SnapshotSourceRow::ordering_key);
    let base_entry = objects.remove(&(object_type.clone(), object_id));
    // A stored legacy move may predate layers. A fresh move without a
    // saved base, however, cannot originate a deleted bookmark.
    if base_entry.is_none()
        && FIELD_MERGE_OBJECT_TYPES.contains(&object_type.as_str())
        && ops
            .iter()
            .all(|row| matches!(row.operation_type.as_str(), "move" | "delete"))
    {
        return;
    }
    if let Some(combined) = combine_object(object_type.clone(), object_id, base_entry, ops) {
        objects.insert((object_type, object_id), combined);
    }
}

/// Serializes objects to JSON and gzips them for storage in `sync_snapshots`.
/// Snapshots can be 30-50MB of raw JSON.
pub(crate) fn compress_snapshot_data(objects: &[SnapshotObject]) -> AppResult<Vec<u8>> {
    let json = serde_json::to_vec(objects).map_err(anyhow::Error::from)?;
    compress_json(&json)
}

fn compress_json(json: &[u8]) -> AppResult<Vec<u8>> {
    use std::io::Write;

    // Enforce the same cap as `decompress_snapshot_data`, so we never save
    // a snapshot we can't read back.
    if json.len() as u64 > MAX_DECOMPRESSED_SNAPSHOT_BYTES {
        return Err(anyhow::anyhow!(
            "snapshot data is {} bytes, more than the {MAX_DECOMPRESSED_SNAPSHOT_BYTES} byte read cap; refusing to persist an unreadable snapshot",
            json.len()
        )
        .into());
    }

    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(json).map_err(anyhow::Error::from)?;
    Ok(encoder.finish().map_err(anyhow::Error::from)?)
}

/// The JSON size of a part [`compress_json`] wrote: gzip's ISIZE trailer
/// (RFC 1952), exact because every part is capped below 4 GiB.
pub(crate) fn uncompressed_len(part: &[u8]) -> i64 {
    part.last_chunk::<4>()
        .map_or(0, |size| u32::from_le_bytes(*size).into())
}

/// Group whole objects into independently readable JSON arrays. A bulk
/// history object can exceed the target on its own (up to 96 MiB). The
/// same hard read/write cap still applies to every individual array.
pub(crate) async fn compress_snapshot_parts(
    objects: Vec<SnapshotObject>,
) -> AppResult<Vec<Vec<u8>>> {
    tokio::task::spawn_blocking(move || {
        const TARGET: usize = 1024 * 1024;
        let mut parts = Vec::new();
        let mut json = vec![b'['];
        for object in objects {
            let encoded = serde_json::to_vec(&object).map_err(anyhow::Error::from)?;
            if json.len() > 1 && json.len() + encoded.len() + 2 > TARGET {
                json.push(b']');
                parts.push(compress_json(&json)?);
                json.truncate(1);
            }
            if json.len() > 1 {
                json.push(b',');
            }
            json.extend_from_slice(&encoded);
        }
        json.push(b']');
        parts.push(compress_json(&json)?);
        Ok(parts)
    })
    .await
    .map_err(|e| anyhow::anyhow!("snapshot compression task failed: {e}"))?
}

/// Runs compression on the blocking pool so it doesn't stall Tokio.
pub(crate) async fn compress_snapshot_data_async(
    objects: Vec<SnapshotObject>,
) -> AppResult<Vec<u8>> {
    tokio::task::spawn_blocking(move || compress_snapshot_data(&objects))
        .await
        .map_err(|e| anyhow::anyhow!("snapshot compression task failed: {e}"))?
}

/// Reverse of [`compress_snapshot_data`]. Handles two formats: gzip (new
/// rows) and plain JSON (uncompressed rows, as written
/// before snapshots were compressed).
///
/// Tries gzip first. Gzip starts with `0x1f 0x8b` and JSON with `{` or `[`,
/// so plain JSON always fails gzip right away and we fall back to it.
pub(crate) fn decompress_snapshot_data(bytes: &[u8]) -> AppResult<Vec<SnapshotObject>> {
    use std::io::Read;

    // Read one byte past the limit. `Take` stops silently, so this is how
    // we tell "fits exactly" from "too big".
    let mut decoder = flate2::read::GzDecoder::new(bytes).take(MAX_DECOMPRESSED_SNAPSHOT_BYTES + 1);
    let mut json = Vec::new();
    let parsed: Vec<SnapshotObject> = match decoder.read_to_end(&mut json) {
        Ok(_) if json.len() as u64 > MAX_DECOMPRESSED_SNAPSHOT_BYTES => {
            return Err(anyhow::anyhow!(
                "snapshot data decompresses to more than {MAX_DECOMPRESSED_SNAPSHOT_BYTES} bytes"
            )
            .into());
        }
        Ok(_) => serde_json::from_slice(&json).map_err(anyhow::Error::from)?,
        Err(_) => {
            // Not gzip: treat as plain JSON (the old format).
            serde_json::from_slice(bytes).map_err(anyhow::Error::from)?
        }
    };
    Ok(parsed)
}

/// Runs decompression and parsing on the blocking pool so it doesn't stall Tokio.
pub(crate) async fn decompress_snapshot_data_async(
    bytes: Vec<u8>,
) -> AppResult<Vec<SnapshotObject>> {
    tokio::task::spawn_blocking(move || decompress_snapshot_data(&bytes))
        .await
        .map_err(|e| anyhow::anyhow!("snapshot decompression task failed: {e}"))?
}

/// Returns only live objects, given all objects and the active tombstones
/// (keyed by the delete op's ordering key). Used by `/snapshot` and compaction.
///
/// A tombstone only hides an object if its key beats the object's latest
/// write (docs/protocol.md §8.2). A later or winning update keeps it live.
///
/// Objects whose winning op is itself a delete/close are always dropped.
/// Tab/window tombstones get cleaned up by housekeeping, so without this a
/// closed tab could reappear in snapshots.
pub(crate) fn filter_tombstoned(
    mut objects_map: HashMap<(String, Uuid), SnapshotObject>,
    tombstones: &HashMap<(String, Uuid), OrderingKey>,
) -> Vec<SnapshotObject> {
    objects_map.retain(|key, obj| {
        if vocabulary::is_terminal_operation(&obj.object_type, &obj.operation_type) {
            return false;
        }
        match tombstones.get(key) {
            // An encrypted move only changes position. Compare the delete
            // with the last content edit, even after folding a snapshot.
            Some(deleted) if obj.operation_type == "move" => obj
                .layers
                .iter()
                .rev()
                .find(|layer| layer.operation_type != "move")
                // Snapshots predating layers have no separate content key.
                // Preserve the comparison used when those snapshots were saved.
                .map_or_else(
                    || *deleted < obj.ordering_key(),
                    |layer| *deleted < layer.ordering_key(),
                ),
            Some(tombstone_key) => *tombstone_key < obj.ordering_key(),
            None => true,
        }
    });
    objects_map.into_values().collect()
}

#[cfg(test)]
mod decompress_snapshot_data_tests {
    use super::*;

    fn sample_objects(count: usize) -> Vec<SnapshotObject> {
        (0..count)
            .map(|i| SnapshotObject {
                object_type: "note".to_string(),
                object_id: Uuid::new_v4(),
                operation_type: "upsert".to_string(),
                encryption_version: 1,
                payload: serde_json::value::to_raw_value(
                    &serde_json::json!({ "index": i, "body": "hello world" }),
                )
                .unwrap(),
                created_at: Utc::now(),
                visit_count: None,
                lamport_timestamp: 0,
                device_id: Uuid::nil(),
                operation_id: Uuid::nil(),
                layers: Vec::new(),
            })
            .collect()
    }

    #[test]
    fn round_trips_a_normal_sized_payload() {
        let objects = sample_objects(50);
        let compressed = compress_snapshot_data(&objects).expect("compression should succeed");
        let decompressed =
            decompress_snapshot_data(&compressed).expect("decompression should succeed");
        assert_eq!(decompressed.len(), objects.len());
        assert_eq!(decompressed[0].object_type, "note");
    }

    #[tokio::test]
    async fn round_trips_async() {
        let objects = sample_objects(50);
        let compressed = compress_snapshot_data_async(objects.clone())
            .await
            .expect("async compression should succeed");
        let decompressed = decompress_snapshot_data_async(compressed)
            .await
            .expect("async decompression should succeed");
        assert_eq!(decompressed.len(), objects.len());
        assert_eq!(decompressed[0].object_type, "note");
    }

    #[test]
    fn rejects_a_payload_that_decompresses_past_the_cap() {
        // Repetitive data compresses tiny but inflates past the cap (gzip bomb).
        use std::io::Read as _;
        let oversized_len = MAX_DECOMPRESSED_SNAPSHOT_BYTES + 1024;
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        std::io::copy(&mut std::io::repeat(b'a').take(oversized_len), &mut encoder)
            .expect("streaming into the encoder should succeed");
        let compressed = encoder.finish().expect("gzip finish should succeed");

        let result = decompress_snapshot_data(&compressed);
        assert!(
            result.is_err(),
            "decompressing past the cap should be rejected, not silently truncated"
        );
    }

    #[test]
    fn compress_refuses_to_persist_what_decompress_would_reject() {
        // Over the read cap, so the writer must refuse it.
        let oversized_len = (MAX_DECOMPRESSED_SNAPSHOT_BYTES + 1024) as usize;
        let mut objects = sample_objects(1);
        objects[0].payload = serde_json::value::to_raw_value(
            &serde_json::json!({ "body": "a".repeat(oversized_len) }),
        )
        .unwrap();

        let result = compress_snapshot_data(&objects);
        assert!(
            result.is_err(),
            "a snapshot bigger than the read cap must never be persisted"
        );
    }
}

#[cfg(test)]
mod combine_layered_tests {
    use super::*;
    use serde_json::json;

    fn row(
        object_type: &str,
        operation_type: &str,
        lamport: i64,
        encrypted: bool,
    ) -> SnapshotSourceRow {
        SnapshotSourceRow {
            object_type: object_type.to_string(),
            object_id: Uuid::nil(),
            operation_type: operation_type.to_string(),
            encryption_version: i32::from(encrypted),
            payload: serde_json::value::to_raw_value(
                &json!({ "op": operation_type, "n": lamport }),
            )
            .unwrap(),
            lamport_timestamp: lamport,
            device_id: Uuid::nil(),
            operation_id: Uuid::from_u128(lamport as u128),
            created_at: Utc::now(),
            visit_count: None,
        }
    }

    fn parsed(payload: &RawValue) -> serde_json::Value {
        serde_json::from_str(payload.get()).unwrap()
    }

    fn combine(object_type: &str, ops: Vec<SnapshotSourceRow>) -> SnapshotObject {
        combine_object(object_type.to_string(), Uuid::nil(), None, ops).unwrap()
    }

    fn layer_ops(object: &SnapshotObject) -> Vec<(&str, i64)> {
        object
            .layers
            .iter()
            .map(|l| (l.operation_type.as_str(), l.lamport_timestamp))
            .collect()
    }

    #[test]
    fn legacy_move_without_layers_keeps_its_order_against_an_older_tombstone() {
        let legacy = combine("bookmark", vec![row("bookmark", "move", 3, true)]);
        let key = (legacy.object_type.clone(), legacy.object_id);
        let tombstone = row("bookmark", "delete", 2, true).ordering_key();
        let saved = HashMap::from([(key.clone(), legacy.clone())]);
        let deleted = HashMap::from([(key, tombstone)]);
        let live = filter_tombstoned(saved, &deleted);
        assert_eq!(
            live.first().map(|o| o.operation_id),
            Some(legacy.operation_id)
        );
    }

    #[test]
    fn a_new_move_without_a_base_cannot_recreate_a_compacted_bookmark() {
        let mut objects = HashMap::new();
        flush_object_group(
            "bookmark".into(),
            Uuid::nil(),
            vec![row("bookmark", "move", 3, true)],
            &mut objects,
        );
        let tombstone = row("bookmark", "delete", 2, true).ordering_key();
        let deleted = HashMap::from([(("bookmark".into(), Uuid::nil()), tombstone)]);
        assert!(filter_tombstoned(objects, &deleted).is_empty());
    }

    #[test]
    fn keeps_the_chain_since_the_latest_full_state_oldest_first() {
        let object = combine(
            "bookmark",
            vec![
                row("bookmark", "create", 1, true),
                row("bookmark", "update", 2, true),
                row("bookmark", "move", 3, true),
            ],
        );
        assert_eq!(object.operation_type, "move");
        assert_eq!(parsed(&object.payload)["n"], 3);
        assert_eq!(layer_ops(&object), vec![("create", 1), ("update", 2)]);
    }

    #[test]
    fn a_later_restore_supersedes_everything_before_it() {
        let object = combine(
            "bookmark",
            vec![
                row("bookmark", "create", 1, true),
                row("bookmark", "update", 2, true),
                row("bookmark", "delete", 3, true),
                row("bookmark", "restore", 4, true),
                row("bookmark", "move", 5, true),
            ],
        );
        assert_eq!(object.operation_type, "move");
        assert_eq!(layer_ops(&object), vec![("restore", 4)]);
    }

    #[test]
    fn a_full_state_winner_has_no_layers() {
        let object = combine(
            "bookmark",
            vec![
                row("bookmark", "update", 1, true),
                row("bookmark", "create", 2, true),
            ],
        );
        assert_eq!(object.operation_type, "create");
        assert!(object.layers.is_empty());
    }

    #[test]
    fn orders_by_key_not_by_arrival() {
        let object = combine(
            "tab",
            vec![
                row("tab", "activate", 3, true),
                row("tab", "create", 1, true),
                row("tab", "update", 2, true),
            ],
        );
        assert_eq!(object.operation_type, "activate");
        assert_eq!(layer_ops(&object), vec![("create", 1), ("update", 2)]);
    }

    #[test]
    fn caps_each_operation_type_so_a_flood_cannot_push_out_other_changes() {
        let mut ops = vec![row("tab", "create", 1, true), row("tab", "update", 2, true)];
        for n in 0..50 {
            ops.push(row("tab", "activate", 10 + n, true));
        }
        let object = combine("tab", ops);

        let activates = object
            .layers
            .iter()
            .filter(|l| l.operation_type == "activate")
            .count();
        // The winner is the newest activate; the cap applies to the layers.
        assert_eq!(activates, MAX_LAYERS_PER_OPERATION_TYPE);
        assert_eq!(object.lamport_timestamp, 59);
        let newest_layer_activate = object
            .layers
            .iter()
            .filter(|l| l.operation_type == "activate")
            .map(|l| l.lamport_timestamp)
            .max()
            .unwrap();
        assert_eq!(
            newest_layer_activate, 58,
            "the latest ones are the ones kept"
        );
        assert!(object.layers.iter().any(|l| l.operation_type == "update"));
        assert!(object.layers.iter().any(|l| l.operation_type == "create"));
        assert!(object
            .layers
            .windows(2)
            .all(|w| w[0].lamport_timestamp < w[1].lamport_timestamp));
    }

    #[test]
    fn a_terminal_winner_keeps_no_layers_and_deletions_are_never_layers() {
        let closed = combine(
            "tab",
            vec![
                row("tab", "create", 1, true),
                row("tab", "update", 2, true),
                row("tab", "close", 3, true),
            ],
        );
        assert_eq!(closed.operation_type, "close");
        assert!(closed.layers.is_empty());

        // A write newer than a delete wins; the delete itself carries no state.
        let revived = combine(
            "bookmark",
            vec![
                row("bookmark", "create", 1, true),
                row("bookmark", "delete", 2, true),
                row("bookmark", "update", 3, true),
            ],
        );
        assert_eq!(layer_ops(&revived), vec![("create", 1)]);
    }

    #[test]
    fn folds_new_operations_onto_a_stored_snapshot_object() {
        let base = combine(
            "bookmark",
            vec![
                row("bookmark", "create", 1, true),
                row("bookmark", "update", 2, true),
            ],
        );
        let next = combine_object(
            "bookmark".to_string(),
            Uuid::nil(),
            Some(base),
            vec![row("bookmark", "move", 3, true)],
        )
        .unwrap();
        assert_eq!(next.operation_type, "move");
        assert_eq!(layer_ops(&next), vec![("create", 1), ("update", 2)]);
    }

    #[test]
    fn the_object_fields_are_still_those_of_the_latest_operation() {
        let object = combine(
            "bookmark",
            vec![
                row("bookmark", "create", 1, true),
                row("bookmark", "update", 2, true),
            ],
        );
        // What a client that ignores `layers` has always seen.
        assert_eq!(parsed(&object.payload), json!({ "op": "update", "n": 2 }));
        assert_eq!(object.lamport_timestamp, 2);
        assert_eq!(object.operation_id, Uuid::from_u128(2));
    }

    #[test]
    fn other_objects_are_unchanged() {
        // History visits and plaintext or mixed objects use the old rules.
        let visit = combine(
            "historyVisit",
            vec![
                row("historyVisit", "visit", 1, true),
                row("historyVisit", "visit", 2, true),
            ],
        );
        assert!(visit.layers.is_empty());
        assert_eq!(visit.lamport_timestamp, 2);

        let mixed = combine(
            "tab",
            vec![
                row("tab", "create", 1, false),
                row("tab", "update", 2, true),
            ],
        );
        assert!(mixed.layers.is_empty());
        assert_eq!(mixed.lamport_timestamp, 2);
    }

    #[test]
    fn a_plaintext_payload_the_merge_cannot_parse_falls_back_to_last_writer_wins() {
        let raw = |text: &str| RawValue::from_string(text.to_string()).unwrap();
        let mut create = row("bookmark", "create", 1, false);
        create.payload = raw(r#"{"title":"a","url":"u","parent":null,"position":"a0"}"#);
        let mut update = row("bookmark", "update", 2, false);
        update.payload = raw(r#"{"title":"b","position":1e999}"#);
        let object = combine("bookmark", vec![create, update]);
        assert_eq!(object.operation_type, "update");
        assert_eq!(object.payload.get(), r#"{"title":"b","position":1e999}"#);
    }

    #[test]
    fn a_stored_snapshot_reads_back_and_is_written_with_the_same_json() {
        // As the server wrote it before payloads stayed raw.
        let stored = json!([{
            "objectType": "bookmark",
            "objectId": Uuid::from_u128(1),
            "operationType": "move",
            "encryptionVersion": 1,
            "payload": { "ciphertext": "c2", "nonce": "n2", "v": 2 },
            "createdAt": "2026-01-01T00:00:00Z",
            "visitCount": null,
            "lamportTimestamp": 2,
            "deviceId": Uuid::nil(),
            "operationId": Uuid::from_u128(2),
            "layers": [{
                "operationType": "create",
                "payload": { "ciphertext": "c1", "nonce": "n1", "v": 2 },
                "lamportTimestamp": 1,
                "deviceId": Uuid::nil(),
                "operationId": Uuid::from_u128(1),
            }],
        }]);
        for bytes in [
            stored.to_string().into_bytes(),
            compress_json(stored.to_string().as_bytes()).unwrap(),
        ] {
            let objects = decompress_snapshot_data(&bytes).unwrap();
            let written: serde_json::Value = serde_json::from_slice(
                &compress_snapshot_data(&objects)
                    .map(|gz| {
                        use std::io::Read as _;
                        let mut json = Vec::new();
                        flate2::read::GzDecoder::new(gz.as_slice())
                            .read_to_end(&mut json)
                            .unwrap();
                        json
                    })
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(written, stored);
        }
    }

    #[test]
    fn layers_are_left_out_of_the_json_when_empty_and_old_snapshots_still_parse() {
        let object = combine("historyVisit", vec![row("historyVisit", "visit", 1, true)]);
        let json = serde_json::to_value(&object).unwrap();
        assert!(json.get("layers").is_none());

        // A snapshot stored before `layers` existed.
        let old: SnapshotObject = serde_json::from_str(&json.to_string()).unwrap();
        assert!(old.layers.is_empty());

        let layered = combine(
            "bookmark",
            vec![
                row("bookmark", "create", 1, true),
                row("bookmark", "update", 2, true),
            ],
        );
        let json = serde_json::to_value(&layered).unwrap();
        assert_eq!(json["layers"][0]["operationType"], "create");
        assert_eq!(json["layers"][0]["lamportTimestamp"], 1);
    }
}

/// Counts the bytes each thread holds, so a test can measure what one
/// build allocates.
#[cfg(test)]
mod counting_allocator {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;

    struct Counting;

    thread_local! {
        static HELD: Cell<usize> = const { Cell::new(0) };
        static PEAK: Cell<usize> = const { Cell::new(0) };
    }

    fn change(grow: usize, shrink: usize) {
        let _ = HELD.try_with(|held| {
            let now = (held.get() + grow).saturating_sub(shrink);
            held.set(now);
            let _ = PEAK.try_with(|peak| peak.set(peak.get().max(now)));
        });
    }

    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            change(layout.size(), 0);
            unsafe { System.alloc(layout) }
        }
        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            change(0, layout.size());
            unsafe { System.dealloc(ptr, layout) }
        }
        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            change(new_size, layout.size());
            unsafe { System.realloc(ptr, layout, new_size) }
        }
    }

    #[global_allocator]
    static ALLOCATOR: Counting = Counting;

    /// The most this thread held above its current holding while `work` ran.
    pub(crate) fn peak_during<T>(work: impl FnOnce() -> T) -> (T, usize) {
        let start = HELD.with(Cell::get);
        PEAK.with(|peak| peak.set(start));
        let out = work();
        (out, PEAK.with(Cell::get) - start)
    }
}

#[cfg(test)]
mod build_memory_tests {
    use super::*;

    /// Builds one `extensionStorageEntry` object per payload, decoded as the
    /// database adapters decode the column. Returns the objects and the peak
    /// bytes held.
    fn build(stored: &[String]) -> (HashMap<(String, Uuid), SnapshotObject>, usize) {
        counting_allocator::peak_during(|| {
            let mut objects = HashMap::new();
            for (n, text) in stored.iter().enumerate() {
                let row = SnapshotSourceRow {
                    object_type: "extensionStorageEntry".to_string(),
                    object_id: Uuid::from_u128(n as u128),
                    operation_type: "set".to_string(),
                    encryption_version: 1,
                    payload: serde_json::from_str(text).unwrap(),
                    lamport_timestamp: 1,
                    device_id: Uuid::nil(),
                    operation_id: Uuid::from_u128(n as u128),
                    created_at: Utc::now(),
                    visit_count: None,
                };
                flush_object_group(
                    row.object_type.clone(),
                    row.object_id,
                    vec![row],
                    &mut objects,
                );
            }
            objects
        })
    }

    #[test]
    fn a_build_from_dense_payloads_holds_about_the_stored_bytes() {
        // Just under the upload's density check: one JSON node per 2 bytes.
        let dense = format!("[{}0]", "0,".repeat(32 * 1024 - 2));
        assert!(dense.len() <= 64 * 1024);
        let stored: Vec<String> = (0..64).map(|_| dense.clone()).collect();
        let stored_bytes: usize = stored.iter().map(String::len).sum();

        let (objects, peak) = build(&stored);
        assert_eq!(objects.len(), stored.len());
        assert!(
            peak < 3 * stored_bytes,
            "building {stored_bytes} stored bytes held {peak} bytes"
        );
    }

    #[test]
    fn tiny_objects_hold_less_than_their_overhead() {
        let stored = vec!["{}".to_string(); 10_000];
        let (objects, peak) = build(&stored);
        let response = serde_json::to_vec(&objects.values().collect::<Vec<_>>()).unwrap();
        let charged = stored.len() * (2 + OBJECT_OVERHEAD_BYTES as usize);
        assert!(
            peak + response.len() < charged,
            "{} objects held {peak} bytes and wrote {} of JSON, charged {charged}",
            stored.len(),
            response.len()
        );
    }
}

#[cfg(test)]
mod memory_budget_tests {
    use super::*;
    use futures::FutureExt;

    const MB: i64 = 1024 * 1024;

    #[test]
    fn builds_share_the_budget_by_the_bytes_their_accounts_store() {
        let budget = MemoryBudget::new(4);
        let large = budget.reserve(3 * MB).now_or_never().expect("3 MiB of 4");
        let small = budget
            .reserve(1)
            .now_or_never()
            .expect("an account takes at least 1 MiB, and 1 is left");
        assert!(
            budget.reserve(0).now_or_never().is_none(),
            "a third build waits while the budget is spent"
        );
        drop(large);
        let _next = budget
            .reserve(2 * MB + 1)
            .now_or_never()
            .expect("3 MiB came back");
        drop(small);
    }

    #[test]
    fn a_build_waits_again_when_its_account_grew_while_it_waited() {
        let budget = MemoryBudget::new(4);
        let spent = budget.reserve(4 * MB).now_or_never().unwrap();
        // The account stores 1 MiB when the build arrives, then 3 MiB.
        let reads = std::cell::Cell::new(0);
        let stored = || {
            reads.set(reads.get() + 1);
            std::future::ready(Ok::<_, ()>(if reads.get() == 1 { MB } else { 3 * MB }))
        };
        let mut build = Box::pin(budget.reserve_current(stored));
        assert!((&mut build).now_or_never().is_none());
        drop(spent);
        let other = budget
            .reserve(2 * MB)
            .now_or_never()
            .expect("3 MiB are free beside the build's 1 MiB");
        assert!(
            (&mut build).now_or_never().is_none(),
            "1 MiB no longer covers the account"
        );
        drop(other);
        let _reserved = build.now_or_never().expect("3 MiB, once free").unwrap();
        assert!(
            budget.reserve(2 * MB).now_or_never().is_none(),
            "the build holds 3 MiB"
        );
    }

    #[test]
    fn an_account_larger_than_the_budget_builds_alone() {
        let budget = MemoryBudget::new(4);
        let other = budget.reserve(MB).now_or_never().unwrap();
        let mut whole = Box::pin(budget.reserve(40 * MB));
        assert!((&mut whole).now_or_never().is_none());
        assert!(
            budget.reserve(0).now_or_never().is_none(),
            "a later build queues behind it instead of starving it"
        );
        drop(other);
        let whole = whole.now_or_never().expect("the whole budget, once free");
        assert!(budget.reserve(0).now_or_never().is_none());
        drop(whole);
        assert!(budget.reserve(0).now_or_never().is_some());
    }
}
