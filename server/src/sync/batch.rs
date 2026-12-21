//! Upload policy applied to the account state read in one transaction.
use super::{model::OperationIn, vocabulary};
use chrono::{Timelike, Utc};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub(super) const MAX_PAYLOAD_BYTES: usize = 256 * 1024;
/// Payload cap for a historyVisit/bulkImport op (docs/protocol.md §8.3). One
/// op carries many encrypted visit segments that the server can't inspect.
const MAX_BULK_HISTORY_PAYLOAD_BYTES: usize = 96 * 1024 * 1024;
/// Max `visitCount` on one `bulkImport` op. A sanity bound so one op can't
/// inflate the history count by an absurd amount.
const MAX_VISIT_COUNT_PER_OP: i64 = 1_000_000;
/// Ceiling on `visitHours`' entry count per op (docs/protocol.md §8.3.2) —
/// a `bulkImport` chunk spans at most `BULK_SEGMENT_VISITS`-scale visits
/// (extension/src/history/bulk.ts) collected within one import window, so
/// even a chunk spanning years of hourly buckets stays far under this; it
/// exists only as a sanity bound against a malformed or hostile payload.
const MAX_VISIT_HOURS_ENTRIES: usize = 100_000;

/// Outcome for each op after validation. `Accept` stores an index instead of
/// a reference so the write loop can mutate the op.
pub(crate) enum Decision {
    Duplicate,
    Rejected(&'static str),
    Accept(usize),
}

/// Facts read under the account lock. One decision pass covers every write
/// in this batch, including references to objects it creates itself.
pub(crate) struct BatchContext {
    pub user_id: Uuid,
    pub existing: HashMap<Uuid, Uuid>,
    pub known_bulk: HashSet<Uuid>,
    pub owned: HashSet<(String, Uuid)>,
    pub persisted_last_seq: i64,
    pub require_encryption: bool,
    pub storage_quota_exceeded: bool,
}

impl BatchContext {
    pub(crate) fn decide(self, ops: &[OperationIn]) -> (Vec<Decision>, i64) {
        let Self {
            user_id,
            existing,
            known_bulk,
            owned,
            persisted_last_seq,
            require_encryption,
            storage_quota_exceeded,
        } = self;
        let mut last_seq = persisted_last_seq;
        let mut decisions: Vec<Decision> = Vec::with_capacity(ops.len());
        let mut originated_in_batch: HashSet<(String, Uuid)> = HashSet::new();

        for (op_index, op) in ops.iter().enumerate() {
            if let Some(&owner_id) = existing.get(&op.operation_id) {
                // Same-user replay reads as `Duplicate`, as before. An id
                // already owned by a *different* user is a conflict, not a
                // duplicate: reporting it as `Duplicate` would let one account
                // probe whether another account has used a given operation id
                // (existence oracle) and would silently drop this op instead of
                // this user's data ever landing, since the id can't be reused
                // (global UNIQUE, migration `0001_init.sql`).
                if owner_id == user_id {
                    decisions.push(Decision::Duplicate);
                } else {
                    decisions.push(Decision::Rejected("operation_id_conflict"));
                }
                continue;
            }
            // Bulk history permanent dedup (see `known_bulk` above): checked
            // before every other validation, including the device-sequence
            // checks below, so a retry that reserved a fresh `device_sequence`
            // still reads as `Duplicate` instead of `Accept`. Also matches
            // against `originated_in_batch`, which by the time this op is
            // reached already holds every bulk object *this same batch* has
            // accepted (a batch resending the same chunk twice, however
            // unlikely, must not double-accept it either).
            if op.is_bulk_history_import()
                && (known_bulk.contains(&op.object_id)
                    || originated_in_batch.contains(&(op.object_type.clone(), op.object_id)))
            {
                decisions.push(Decision::Duplicate);
                continue;
            }
            if let Err(reason) = check_op_shape(op, require_encryption) {
                decisions.push(Decision::Rejected(reason));
                continue;
            }
            if op.device_sequence < 1 {
                decisions.push(Decision::Rejected("invalid_device_sequence"));
                continue;
            }
            if op.device_sequence <= last_seq {
                // At or below the pre-batch sequence: this op was already
                // accepted, so report `Duplicate`. Sequences are never reused
                // (docs/protocol.md §4.1), so this holds even if compaction has
                // deleted the original row.
                //
                // Otherwise it's only out of order within this batch, which is
                // a client bug: reject with `sequence_out_of_order`.
                if op.device_sequence <= persisted_last_seq {
                    decisions.push(Decision::Duplicate);
                } else {
                    decisions.push(Decision::Rejected("sequence_out_of_order"));
                }
                continue;
            }

            let is_origination =
                vocabulary::is_origination_operation(&op.object_type, &op.operation_type);
            if !is_origination {
                let key = (op.object_type.clone(), op.object_id);
                if !owned.contains(&key) && !originated_in_batch.contains(&key) {
                    decisions.push(Decision::Rejected("object_not_found"));
                    continue;
                }
            }
            if storage_quota_exceeded {
                decisions.push(Decision::Rejected("storage_quota_exceeded"));
                continue;
            }

            last_seq = op.device_sequence;
            if is_origination {
                originated_in_batch.insert((op.object_type.clone(), op.object_id));
            }
            decisions.push(Decision::Accept(op_index));
        }

        (decisions, last_seq)
    }
}

/// Payloads at or below this size are exempt from the density check below:
/// even at the worst-case 32-bytes-per-node amplification, a payload this
/// small can't blow past a few MB once parsed downstream (snapshot,
/// compaction, download).
const DENSITY_CHECK_THRESHOLD_BYTES: usize = 64 * 1024;

/// Above `DENSITY_CHECK_THRESHOLD_BYTES`, reject a payload whose JSON node
/// count exceeds one per this many raw bytes. A real encrypted envelope or
/// bulk-import segment list is mostly base64/string content, at well under
/// this density; a crafted `[0,0,0,…]` array is far above it (one node per
/// 2 input bytes) and is exactly what SEC-02 amplifies 16x once parsed into
/// a `serde_json::Value` DOM downstream.
const MIN_BYTES_PER_JSON_NODE: usize = 8;

/// Largest exponent a payload number may carry. PostgreSQL stores a JSONB
/// number as `numeric` and prints it written out, so `1e100000` reads back
/// as 100 KB that quota, paging and the build budget never counted. Up to
/// this bound a number grows at most about 3x (XSYNC-66).
const MAX_JSON_EXPONENT: u32 = 9;

/// Most digits PostgreSQL's `numeric`, which holds a JSONB number, keeps
/// before and after the decimal point. Past either, the upload's cast to
/// JSONB fails where SQLite would store the number (XSYNC-79).
const MAX_NUMERIC_INTEGER_DIGITS: i64 = 131_072;
const MAX_NUMERIC_FRACTION_DIGITS: i64 = 16_383;

/// Deepest nesting of arrays and objects a payload may have. PostgreSQL
/// parses JSONB recursively and refuses a document past its stack limit,
/// about 12,000 levels at the default `max_stack_depth` (XSYNC-79).
const MAX_JSON_DEPTH: usize = 512;

/// What one pass over raw JSON text finds. No parsing, no allocation.
struct JsonScan {
    /// "Node starts": each `[`, `{` and `,` outside a string, a cheap upper
    /// bound on the `serde_json::Value` nodes a full parse would allocate.
    nodes: usize,
    /// Some number's exponent is past [`MAX_JSON_EXPONENT`].
    exponent_too_large: bool,
    /// Something PostgreSQL's `jsonb` cannot hold and SQLite would keep: a
    /// `\u0000` escape, an unpaired UTF-16 surrogate escape, a number past
    /// `numeric`, or nesting past [`MAX_JSON_DEPTH`].
    unsupported: bool,
}

/// The digits starting at `*i`, which ends past them.
fn count_digits(bytes: &[u8], i: &mut usize) -> usize {
    let start = *i;
    while bytes.get(*i).is_some_and(u8::is_ascii_digit) {
        *i += 1;
    }
    *i - start
}

fn scan_json(raw: &str) -> JsonScan {
    let bytes = raw.as_bytes();
    let mut scan = JsonScan {
        nodes: 0,
        exponent_too_large: false,
        unsupported: false,
    };
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    // A `\uD800`–`\uDBFF` escape was just read, so only a `\uDC00`–`\uDFFF`
    // escape may follow.
    let mut high_surrogate = false;
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        i += 1;
        if in_string {
            if escaped {
                escaped = false;
                let unit = if b == b'u' {
                    let unit = bytes
                        .get(i..i + 4)
                        .and_then(|hex| std::str::from_utf8(hex).ok())
                        .and_then(|hex| u16::from_str_radix(hex, 16).ok());
                    i += 4;
                    unit
                } else {
                    None
                };
                match unit {
                    Some(0xDC00..=0xDFFF) if high_surrogate => high_surrogate = false,
                    Some(0xD800..=0xDBFF) if !high_surrogate => high_surrogate = true,
                    Some(0 | 0xD800..=0xDFFF) => scan.unsupported = true,
                    _ => {
                        scan.unsupported |= high_surrogate;
                        high_surrogate = false;
                    }
                }
            } else if b == b'\\' {
                escaped = true;
            } else {
                scan.unsupported |= high_surrogate;
                high_surrogate = false;
                if b == b'"' {
                    in_string = false;
                }
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'[' | b'{' => {
                scan.nodes += 1;
                depth += 1;
                scan.unsupported |= depth > MAX_JSON_DEPTH;
            }
            b',' => scan.nodes += 1,
            b']' | b'}' => depth = depth.saturating_sub(1),
            // A number, read whole (RFC 8259 §6).
            b'-' | b'0'..=b'9' => {
                if b != b'-' {
                    i -= 1;
                }
                // JSON allows no leading zero: an integer part of `0` has no
                // significant digit.
                let leading_zero = bytes.get(i) == Some(&b'0');
                let integer = count_digits(bytes, &mut i);
                let integer = if leading_zero { 0 } else { integer };
                let fraction = if bytes.get(i) == Some(&b'.') {
                    i += 1;
                    count_digits(bytes, &mut i)
                } else {
                    0
                };
                let mut exponent: i64 = 0;
                if matches!(bytes.get(i), Some(b'e' | b'E')) {
                    i += 1;
                    let negative = bytes.get(i) == Some(&b'-');
                    if matches!(bytes.get(i), Some(b'+' | b'-')) {
                        i += 1;
                    }
                    let mut magnitude: u32 = 0;
                    while let Some(digit) = bytes.get(i).filter(|d| d.is_ascii_digit()) {
                        magnitude = magnitude
                            .saturating_mul(10)
                            .saturating_add(u32::from(digit - b'0'));
                        i += 1;
                    }
                    scan.exponent_too_large |= magnitude > MAX_JSON_EXPONENT;
                    exponent = i64::from(magnitude);
                    if negative {
                        exponent = -exponent;
                    }
                }
                // `numeric` keeps every digit as written; the exponent
                // moves them across the decimal point.
                let digits = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
                scan.unsupported |= digits(integer).saturating_add(exponent)
                    > MAX_NUMERIC_INTEGER_DIGITS
                    || digits(fraction).saturating_sub(exponent) > MAX_NUMERIC_FRACTION_DIGITS;
            }
            _ => {}
        }
    }
    scan
}

/// Above `DENSITY_CHECK_THRESHOLD_BYTES`, whether `nodes` exceeds one per
/// `MIN_BYTES_PER_JSON_NODE` raw bytes.
fn json_node_density_too_high(raw: &str, nodes: usize) -> bool {
    raw.len() > DENSITY_CHECK_THRESHOLD_BYTES && nodes > raw.len() / MIN_BYTES_PER_JSON_NODE
}

/// Checks one op's shape: vocabulary, encryption, payload size, and the
/// `visitCount`/`visitHours` fields (docs/protocol.md §6, §8.3, §8.3.2).
/// Uses no DB or batch state, so `process_batch` runs it after the
/// duplicate checks and before the sequence and ownership checks. Returns
/// the rejection reason.
fn check_op_shape(op: &OperationIn, require_encryption: bool) -> Result<(), &'static str> {
    if !vocabulary::is_known_object_type(&op.object_type) {
        return Err("unknown_object_type");
    }
    if !vocabulary::allowed_operation_types(&op.object_type).contains(&op.operation_type.as_str()) {
        return Err("unknown_operation_type");
    }
    if op.encryption_version < 0 {
        return Err("invalid_encryption_version");
    }
    if op.encryption_version == 0 && require_encryption {
        return Err("encryption_required");
    }
    // `payload` was deserialized as a `RawValue` (not parsed into a `Value`
    // DOM), so `.get()` is the exact original JSON text and its byte length
    // is the exact wire size, computed with no allocation (SEC-02).
    let payload_text = op.payload.get();
    let payload_size = payload_text.len();
    let is_bulk_history = op.is_bulk_history_import();
    let payload_cap = if is_bulk_history {
        MAX_BULK_HISTORY_PAYLOAD_BYTES
    } else {
        MAX_PAYLOAD_BYTES
    };
    if payload_size > payload_cap {
        return Err("payload_too_large");
    }
    // Bounds the amplification a later full parse (snapshot, compaction,
    // download) can produce, before any such parse happens (SEC-02).
    let scan = scan_json(payload_text);
    if json_node_density_too_high(payload_text, scan.nodes) {
        return Err("payload_too_dense");
    }
    if scan.exponent_too_large {
        return Err("payload_exponent_too_large");
    }
    // PostgreSQL's cast to JSONB would fail the whole batch where SQLite
    // stores the payload, so both refuse it here instead.
    if scan.unsupported {
        return Err("payload_unsupported_json");
    }
    // bulkImport needs visitCount >= 1; other ops may not set it
    // (docs/protocol.md §8.3). The segments themselves are opaque.
    if is_bulk_history {
        match op.visit_count {
            Some(n) if (1..=MAX_VISIT_COUNT_PER_OP).contains(&n) => {}
            Some(n) if n >= 1 => return Err("visit_count_too_large"),
            _ => return Err("bulk_import_missing_count"),
        }
    } else if op.visit_count.is_some() {
        return Err("unexpected_visit_count");
    }
    // Hourly visit-count buckets (docs/protocol.md §8.3.2): `visitHours`
    // is required on `historyVisit` ops and illegal on any other, and its shape depends on
    // whether this op is a `bulkImport` chunk (entries must sum to
    // `visitCount`, already validated `Some(1..=MAX_VISIT_COUNT_PER_OP)`
    // above) or a single `visit` (exactly one entry, value 1 — a live
    // visit is always exactly one visit in exactly one hour). Checked
    // alongside the `visitCount` checks above, in the same reject-early
    // style, so a malformed histogram never reaches `process_batch`'s
    // write path.
    if op.object_type != "historyVisit" {
        if op.visit_hours.is_some() {
            return Err("unexpected_visit_hours");
        }
    } else {
        let Some(hours) = &op.visit_hours else {
            return Err("missing_visit_hours");
        };
        if hours.len() > MAX_VISIT_HOURS_ENTRIES {
            return Err("invalid_visit_hours");
        }
        let future_ceiling = Utc::now() + chrono::Duration::days(1);
        let all_valid = hours.iter().all(|(hour, count)| {
            hour.minute() == 0
                && hour.second() == 0
                && hour.nanosecond() == 0
                && *hour <= future_ceiling
                && *count >= 1
        });
        if !all_valid {
            return Err("invalid_visit_hours");
        }
        let sum = match hours
            .values()
            .try_fold(0i64, |acc, count| acc.checked_add(*count))
        {
            Some(sum) => sum,
            None => return Err("invalid_visit_hours"),
        };
        let mismatch = match op.operation_type.as_str() {
            "bulkImport" => Some(sum) != op.visit_count,
            "visit" => hours.len() != 1 || sum != 1,
            _ => false,
        };
        if mismatch {
            return Err("visit_hours_mismatch");
        }
    }
    Ok(())
}

#[cfg(test)]
mod json_node_density_tests {
    use super::*;

    fn dense_check(raw: &str) -> bool {
        json_node_density_too_high(raw, scan_json(raw).nodes)
    }

    #[test]
    fn numbers_may_carry_an_exponent_up_to_nine() {
        for accepted in [
            "[1e9]",
            "[1E+9,2.5e-9]",
            "[1e0000000009]",
            r#"{"s":"1e999","t":true,"f":false}"#,
        ] {
            assert!(!scan_json(accepted).exponent_too_large, "{accepted}");
        }
        for refused in ["[1e10]", "[1E-10]", r#"{"n":1e999}"#, "[1e99999999999]"] {
            assert!(scan_json(refused).exponent_too_large, "{refused}");
        }
    }

    /// The limits measured against PostgreSQL 16's `jsonb` (XSYNC-79).
    #[test]
    fn json_postgresql_cannot_hold_is_unsupported() {
        let nines = |n: usize| "9".repeat(n);
        let nested = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n));
        for accepted in [
            r#"{"s":["\u0001","\ud83d\ude00","\\u0000"]}"#.to_owned(),
            format!("[-{}]", nines(131_072)),
            format!("[{}e2,{}e-9]", nines(131_070), nines(16_380)),
            format!("[0.{}]", nines(16_383)),
            format!("[0.{}e7]", nines(16_390)),
            nested(512),
        ] {
            assert!(!scan_json(&accepted).unsupported, "{:.60}", accepted);
        }
        for refused in [
            r#"["a\u0000"]"#.to_owned(),
            r#"{"\u0000":1}"#.to_owned(),
            r#"["\ud800"]"#.to_owned(),
            r#"["\udc00"]"#.to_owned(),
            r#"["\ud800\u0041"]"#.to_owned(),
            r#"["\ud800\ud800"]"#.to_owned(),
            r#"["\ud800x"]"#.to_owned(),
            format!("[1{}]", "0".repeat(131_072)),
            format!("[{}e3]", nines(131_070)),
            format!("[0.{}]", "0".repeat(16_384)),
            format!("[0.{}e-1]", nines(16_383)),
            nested(513),
        ] {
            assert!(scan_json(&refused).unsupported, "{:.60}", refused);
        }
    }

    #[test]
    fn small_payloads_are_never_flagged() {
        let dense = format!("[{}]", "0,".repeat(1000));
        assert!(dense.len() <= DENSITY_CHECK_THRESHOLD_BYTES);
        assert!(!dense_check(&dense));
    }

    #[test]
    fn a_large_dense_array_is_flagged() {
        // One node (`,`) every 2 bytes, well past the large-body threshold.
        let dense = format!("[{}]", "0,".repeat(100_000));
        assert!(dense.len() > DENSITY_CHECK_THRESHOLD_BYTES);
        assert!(dense_check(&dense));
    }

    #[test]
    fn a_large_realistic_envelope_is_not_flagged() {
        // A big base64-ish string body: one node total, far below the
        // density threshold no matter how large it grows.
        let body = "A".repeat(200_000);
        let envelope = format!(r#"{{"v":1,"ciphertext":"{body}"}}"#);
        assert!(envelope.len() > DENSITY_CHECK_THRESHOLD_BYTES);
        assert!(!dense_check(&envelope));
    }

    #[test]
    fn commas_inside_strings_are_not_counted() {
        // A dense-looking string that isn't actually structural JSON.
        let body = "0,".repeat(100_000);
        let quoted = format!(r#"{{"blob":"{body}"}}"#);
        assert!(quoted.len() > DENSITY_CHECK_THRESHOLD_BYTES);
        assert!(!dense_check(&quoted));
    }
}
