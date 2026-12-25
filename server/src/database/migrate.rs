//! Offline moves of a whole installation between PostgreSQL and SQLite, and
//! of its encrypted files between the database, a local directory and an
//! S3-compatible bucket (docs/deployment.md, "Moving an installation").
//!
//! Only an operator command starts a move. The source is read in one
//! consistent snapshot and never written. The destination must be empty; it
//! is filled in one transaction that commits only after a fingerprint of
//! every row and file read back from it matches the source. A file copied
//! into a separate store keeps its id there, or gets one derived from its
//! row, so a copy that stopped half way can run again over the same store.
//! Cutting over is a configuration change the operator makes afterwards.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, ensure, Context};
use chrono::{DateTime, SubsecRound, Utc};
use futures::stream::BoxStream;
use futures::{StreamExt, TryStreamExt};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, PgPool, Postgres, QueryBuilder, Row as _, Sqlite, Transaction};
use uuid::Uuid;

use super::postgres::{self, catalog, restore::ensure_no_other_sessions};
use super::sqlite;
use crate::backup::cli::human_size;
use crate::files::{sha256, Files, Stored};
use crate::sync::model::SnapshotObject;
use crate::sync::snapshot::{compress_snapshot_data, decompress_snapshot_data_async};

/// One end of a move: a database and where its files are.
pub struct Side {
    pub location: Location,
    pub files: Files,
    /// The local directory of a `filesystem` file store, for the free space
    /// check. `None` for every other provider.
    pub file_dir: Option<PathBuf>,
}

pub enum Location {
    Postgres(Box<PgConnectOptions>),
    Sqlite(PathBuf),
}

impl Side {
    /// `DATABASE_URL` and the `FILE_STORAGE` settings, as the server reads them.
    pub fn from_vars(var: impl Fn(&str) -> Option<String>) -> anyhow::Result<Self> {
        let url = var("DATABASE_URL").context("DATABASE_URL is required")?;
        let location = match sqlite::path(&url)? {
            Some(path) => Location::Sqlite(path.to_owned()),
            None => Location::Postgres(Box::new(
                url.parse()
                    .context("DATABASE_URL is not a valid Postgres address")?,
            )),
        };
        let files = Files::from_vars(&var)?;
        let file_dir = (var("FILE_STORAGE").as_deref().map(str::trim) == Some("filesystem"))
            .then(|| var("FILE_STORAGE_PATH").map(PathBuf::from))
            .flatten();
        Ok(Self {
            location,
            files,
            file_dir,
        })
    }

    fn describe(&self) -> String {
        let database = match self.location {
            Location::Postgres(_) => "PostgreSQL",
            Location::Sqlite(_) => "SQLite",
        };
        match (&self.files, &self.file_dir) {
            (Files::Database, _) => format!("{database}, files in the database"),
            (Files::Store(_), Some(_)) => format!("{database}, files in a local directory"),
            (Files::Store(_), None) => format!("{database}, files in an S3-compatible bucket"),
        }
    }
}

/// What a move would copy, before anything is written.
#[derive(Debug)]
pub struct Plan {
    pub source: String,
    pub destination: String,
    /// Rows per table, in copy order.
    pub rows: Vec<(&'static str, i64)>,
    /// Snapshots and restore points, and their stored size.
    pub files: i64,
    pub file_bytes: u64,
    /// One line per destination location whose free space was checked, or
    /// could not be.
    pub capacity: Vec<String>,
    /// True when the destination database does not exist yet or has no
    /// schema: the copy creates it.
    pub creates_destination: bool,
}

/// Rows and an order-independent digest per table. Two installations hold
/// the same library exactly when their fingerprints are equal. Ids of
/// separate files, where bytes are kept and how snapshots are split into
/// parts do not count; the bytes themselves do.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Fingerprint(BTreeMap<&'static str, (u64, [u64; 4])>);

impl Fingerprint {
    fn add(&mut self, table: &'static str, row: &Row) {
        let digest = row.digest();
        let (rows, sum) = self.0.entry(table).or_default();
        *rows += 1;
        // A sum, not a chain: the engines return rows in different orders.
        for (lane, chunk) in sum.iter_mut().zip(digest.as_chunks::<8>().0) {
            *lane = lane.wrapping_add(u64::from_be_bytes(*chunk));
        }
    }

    pub fn rows(&self) -> u64 {
        self.0.values().map(|(rows, _)| rows).sum()
    }

    fn differences(&self, other: &Self) -> Vec<&'static str> {
        TABLES
            .iter()
            .map(|t| t.name)
            .filter(|name| self.0.get(name) != other.0.get(name))
            .collect()
    }
}

#[derive(Debug)]
pub struct Report {
    pub plan: Plan,
    pub fingerprint: Fingerprint,
}

/// Preflight and dry run: everything [`copy`] checks before it writes,
/// without writing.
pub async fn check(source: &Side, destination: &Side) -> anyhow::Result<Plan> {
    let mut from = Open::source(source).await?;
    let plan = plan(&mut from, source, destination).await;
    from.close().await;
    plan
}

/// Copies `source` into the empty `destination` and verifies it. On any
/// failure nothing is committed to the destination database and the source
/// is as it was.
pub async fn copy(source: &Side, destination: &Side) -> anyhow::Result<Report> {
    let mut from = Open::source(source).await?;
    let result = copy_from(&mut from, source, destination).await;
    from.close().await;
    result
}

async fn copy_from(from: &mut Open, source: &Side, destination: &Side) -> anyhow::Result<Report> {
    let plan = plan(from, source, destination).await?;
    let mut to = Open::destination(destination, true).await?;
    let result = async {
        to.ensure_empty().await?;
        let mut expected = Fingerprint::default();
        for table in TABLES {
            let mut reader = Reader::new(from, &source.files, table);
            let mut batch = Batch::default();
            while let Some(row) = reader.next().await? {
                expected.add(table.name, &row);
                batch.push(to.place(table, row, &destination.files).await?);
                if batch.full() {
                    to.insert(table, std::mem::take(&mut batch)).await?;
                }
            }
            if !batch.rows.is_empty() {
                to.insert(table, batch).await?;
            }
        }
        to.continue_sequences(from).await?;
        let found = to.fingerprint(&destination.files).await?;
        if found != expected {
            bail!(
                "verification failed: the destination differs from the source in {}; nothing was committed",
                expected.differences(&found).join(", ")
            );
        }
        from.ensure_offline().await?;
        Ok(expected)
    }
    .await;
    match result {
        Ok(fingerprint) => {
            to.commit().await?;
            Ok(Report { plan, fingerprint })
        }
        Err(error) => {
            to.close().await;
            Err(error)
        }
    }
}

/// Compares a finished copy with its source again, for example right before
/// cutting over.
pub async fn verify(source: &Side, destination: &Side) -> anyhow::Result<Fingerprint> {
    ensure_distinct(source, destination)?;
    let mut from = Open::source(source).await?;
    let result = async {
        let mut to = Open::destination(destination, false).await?;
        let found = to.fingerprint(&destination.files).await;
        to.close().await;
        let found = found?;
        let expected = from.fingerprint(&source.files).await?;
        from.ensure_offline().await?;
        if found != expected {
            bail!(
                "verification failed: the destination differs from the source in {}",
                expected.differences(&found).join(", ")
            );
        }
        Ok(found)
    }
    .await;
    from.close().await;
    result
}

// ---------------------------------------------------------------------------
// The tables both databases hold, parents first. Columns are the ones both
// engines have; `content` names the bytes a row keeps inline or in a store.

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Id,
    Text,
    Json,
    Bool,
    Int,
    Big,
    Time,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Content {
    /// `data`, `file_id`, `data_sha256`; SQLite splits one into `part`s.
    Snapshot,
    /// `envelope`, `file_id`, `envelope_sha256`, length in `size_bytes`.
    RestorePoint,
}

struct Table {
    name: &'static str,
    columns: &'static [(&'static str, Kind)],
    content: Option<Content>,
}

use Kind::{Big, Bool, Id, Int, Json, Text, Time};

macro_rules! table {
    ($name:literal $(, $content:expr)? ; $($column:literal: $kind:expr),* $(,)?) => {
        Table { name: $name, columns: &[$(($column, $kind)),*], content: table!(@content $($content)?) }
    };
    (@content) => { None };
    (@content $content:expr) => { Some($content) };
}

const TABLES: &[Table] = &[
    table!("users"; "id": Id, "email": Text, "password_hash": Text, "kdf_salt": Text,
        "kdf_params": Json, "wrapped_account_key": Text, "recovery_auth_hash": Text,
        "recovery_wrapped_account_key": Text, "account_key_version": Int, "created_at": Time,
        "updated_at": Time, "recovery_code_confirmed_at": Time, "cursor_generation": Text,
        "approval_public_key": Text),
    table!("user_settings"; "user_id": Id, "sync_bookmarks": Bool, "sync_history": Bool,
        "sync_tabs": Bool, "sync_tab_groups": Bool, "sync_extensions": Bool,
        "tab_restore_policy": Text, "history_retention": Text, "require_encryption": Bool,
        "extension_storage_allowlist": Json, "extension_storage_denylist": Json,
        "updated_at": Time, "restore_points_automatic": Bool),
    table!("devices"; "id": Id, "user_id": Id, "name": Text, "browser": Text,
        "browser_version": Text, "platform": Text, "extension_version": Text,
        "last_seen_at": Time, "created_at": Time, "revoked_at": Time, "last_device_sequence": Big,
        "enrolled_root_device_id": Id),
    table!("device_credentials"; "id": Id, "device_id": Id, "credential_hash": Text,
        "created_at": Time, "expires_at": Time, "revoked_at": Time, "last_used_at": Time),
    table!("sent_links"; "target_device_id": Id, "id": Id, "sender_device_id": Id,
        "envelope": Json, "created_at": Time, "expires_at": Time),
    table!("sync_operations"; "id": Big, "operation_id": Id, "user_id": Id, "device_id": Id,
        "device_sequence": Big, "lamport_timestamp": Big, "server_cursor": Big,
        "object_type": Text, "object_id": Id, "operation_type": Text, "encryption_version": Int,
        "payload": Json, "visit_count": Int, "payload_bytes": Int, "created_at": Time),
    table!("sync_cursors"; "user_id": Id, "device_id": Id, "cursor_value": Big, "updated_at": Time),
    table!("sync_snapshots", Content::Snapshot; "id": Id, "user_id": Id, "snapshot_cursor": Big,
        "encryption_version": Int, "created_at": Time),
    table!("sync_objects"; "user_id": Id, "object_type": Text, "object_id": Id, "created_at": Time),
    table!("sync_stats"; "user_id": Id, "bookmark_count": Big, "tab_count": Big,
        "storage_bytes": Big, "updated_at": Time, "restore_point_bytes": Big),
    table!("history_visit_hours"; "user_id": Id, "hour": Time, "visits": Big),
    table!("tombstones"; "id": Big, "user_id": Id, "object_type": Text, "object_id": Id,
        "deleted_at_cursor": Big, "active": Bool, "lamport_timestamp": Big, "device_id": Id,
        "operation_id": Id, "created_at": Time),
    table!("web_sessions"; "id": Id, "user_id": Id, "session_hash": Text, "created_at": Time,
        "expires_at": Time, "revoked_at": Time, "user_agent": Text, "ip_address": Text),
    table!("auth_requests"; "id": Id, "user_id": Id, "kind": Text, "secret_hash": Text,
        "public_key": Text, "device_name": Text, "request_ip": Text, "user_agent": Text,
        "created_at": Time, "expires_at": Time, "status": Text, "responded_by_device_id": Id,
        "responded_at": Time, "encrypted_account_key": Text, "approver_public_key": Text,
        "consumed_at": Time),
    table!("audit_logs"; "id": Big, "user_id": Id, "device_id": Id, "event_type": Text,
        "metadata": Json, "created_at": Time),
    table!("bookmark_restore_points", Content::RestorePoint; "id": Id, "user_id": Id,
        "device_id": Id, "kind": Text, "bookmark_count": Int, "encryption_version": Int,
        "codec": Text, "size_bytes": Int, "pinned": Bool, "created_at": Time,
        "last_restored_at": Time),
    table!("auth_request_approvals"; "request_id": Id, "device_id": Id, "approved_at": Time),
    table!("sync_rulesets"; "id": Id, "user_id": Id, "revision": Big, "is_default": Bool,
        "envelope": Json, "created_at": Time, "updated_at": Time),
    table!("sync_ruleset_assignments"; "ruleset_id": Id, "device_id": Id, "assigned_at": Time),
];

/// Tables with a `BIGSERIAL id` in PostgreSQL.
const SEQUENCES: &[&str] = &["sync_operations", "tombstones", "audit_logs"];

impl Table {
    fn content_columns(&self) -> &'static [&'static str] {
        match self.content {
            Some(Content::Snapshot) => &["data", "file_id", "data_sha256"],
            Some(Content::RestorePoint) => &["envelope", "file_id", "envelope_sha256"],
            None => &[],
        }
    }

    /// Columns an engine has that no move copies: they are rebuilt or
    /// mean nothing on the other side.
    fn local_columns(&self, engine: Engine) -> &'static [&'static str] {
        match (engine, self.name) {
            (Engine::Sqlite, "sync_snapshots") => &["part", "parts"],
            _ => &[],
        }
    }

    /// Whether `engine` stores `column`. PostgreSQL has no cursor
    /// generation: it reads as NULL there, and a move into PostgreSQL
    /// refuses an account that has one (see [`plan`]).
    fn stores(&self, column: &str, engine: Engine) -> bool {
        engine == Engine::Sqlite || (self.name, column) != ("users", "cursor_generation")
    }

    fn stored_columns(&self, engine: Engine) -> Vec<&'static str> {
        self.columns
            .iter()
            .map(|(c, _)| *c)
            .filter(|c| self.stores(c, engine))
            .collect()
    }

    fn select(&self, engine: Engine) -> String {
        let mut columns: Vec<String> = self
            .columns
            .iter()
            .map(|(c, _)| {
                if self.stores(c, engine) {
                    (*c).to_owned()
                } else {
                    format!("NULL::text AS {c}")
                }
            })
            .collect();
        columns.extend(self.content_columns().iter().map(|c| (*c).to_owned()));
        let mut sql = format!("SELECT {}", columns.join(", "));
        match (self.content, engine) {
            (Some(Content::Snapshot), Engine::Postgres) => {
                sql += ", 0::bigint AS part, 1::bigint AS parts"
            }
            (Some(Content::Snapshot), Engine::Sqlite) => sql += ", part, parts",
            _ => {}
        }
        sql += &format!(" FROM {}", self.name);
        // SQLite parts of one snapshot must arrive together and in order.
        if self.content == Some(Content::Snapshot) && engine == Engine::Sqlite {
            sql += " ORDER BY user_id, snapshot_cursor, part";
        }
        sql
    }

    fn column(&self, name: &str) -> usize {
        self.columns.iter().position(|(c, _)| *c == name).unwrap()
    }
}

// ---------------------------------------------------------------------------
// Values and rows

#[derive(Debug, Clone)]
enum Value {
    Id(Option<Uuid>),
    Text(Option<String>),
    /// As stored: a payload can be one no `serde_json::Value` holds
    /// exactly, nested past its depth limit or with an integer past
    /// `u64` (XSYNC-79).
    Json(Option<Box<RawValue>>),
    Bool(Option<bool>),
    Int(Option<i32>),
    Big(Option<i64>),
    Time(Option<DateTime<Utc>>),
    Bytes(Option<Vec<u8>>),
}

impl Value {
    fn write(&self, out: &mut Sha256) {
        fn bytes(out: &mut Sha256, tag: u8, data: &[u8]) {
            out.update([tag]);
            out.update((data.len() as u64).to_be_bytes());
            out.update(data);
        }
        match self {
            Self::Id(None)
            | Self::Text(None)
            | Self::Json(None)
            | Self::Bool(None)
            | Self::Int(None)
            | Self::Big(None)
            | Self::Time(None)
            | Self::Bytes(None) => out.update([0]),
            Self::Id(Some(v)) => bytes(out, 1, v.as_bytes()),
            Self::Text(Some(v)) => bytes(out, 2, v.as_bytes()),
            Self::Json(Some(v)) => bytes(out, 3, &canonical_json(v.get())),
            Self::Bool(Some(v)) => bytes(out, 4, &[u8::from(*v)]),
            Self::Int(Some(v)) => bytes(out, 5, &i64::from(*v).to_be_bytes()),
            Self::Big(Some(v)) => bytes(out, 5, &v.to_be_bytes()),
            // PostgreSQL keeps microseconds.
            Self::Time(Some(v)) => bytes(out, 6, &v.timestamp_micros().to_be_bytes()),
            Self::Bytes(Some(v)) => bytes(out, 7, v),
        }
    }
}

/// Equal when they count the same in a fingerprint.
impl PartialEq for Value {
    fn eq(&self, other: &Self) -> bool {
        let digest = |value: &Self| {
            let mut hash = Sha256::new();
            value.write(&mut hash);
            hash.finalize()
        };
        digest(self) == digest(other)
    }
}

/// One form for every text of a JSON document, so equal documents write
/// equally whatever the engine kept of their text: PostgreSQL's `jsonb`
/// orders keys, keeps the last of a repeated key, drops spaces and rewrites
/// numbers and escapes, while SQLite keeps the text as written. Reads the
/// text without building a tree, so any depth and every digit of a number
/// count. Text that is not JSON writes as itself.
fn canonical_json(raw: &str) -> Vec<u8> {
    enum Open {
        Array(Vec<u8>),
        /// Members by key, and the key read before its value.
        Object(BTreeMap<String, Vec<u8>>, Option<String>),
    }
    // A string token, unescaped; one that does not decode stays as written.
    let unescape =
        |token: &str| serde_json::from_str::<String>(token).unwrap_or_else(|_| token.to_owned());
    let bytes = raw.as_bytes();
    let mut stack: Vec<Open> = Vec::new();
    let mut i = 0;
    loop {
        while matches!(
            bytes.get(i),
            Some(b' ' | b'\t' | b'\n' | b'\r' | b',' | b':')
        ) {
            i += 1;
        }
        let Some(&b) = bytes.get(i) else {
            return raw.as_bytes().to_vec();
        };
        let start = i;
        i += 1;
        let value = match b {
            b'[' => {
                stack.push(Open::Array(Vec::new()));
                continue;
            }
            b'{' => {
                stack.push(Open::Object(BTreeMap::new(), None));
                continue;
            }
            b']' => match stack.pop() {
                Some(Open::Array(items)) => [&b"["[..], &items, b"]"].concat(),
                _ => return raw.as_bytes().to_vec(),
            },
            b'}' => match stack.pop() {
                Some(Open::Object(members, None)) => {
                    let mut object = vec![b'{'];
                    for (n, (key, value)) in members.into_iter().enumerate() {
                        if n > 0 {
                            object.push(b',');
                        }
                        object.extend(serde_json::to_vec(&key).unwrap_or_default());
                        object.push(b':');
                        object.extend(value);
                    }
                    object.push(b'}');
                    object
                }
                _ => return raw.as_bytes().to_vec(),
            },
            b'"' => {
                let mut escaped = false;
                while let Some(&c) = bytes.get(i) {
                    i += 1;
                    match c {
                        _ if escaped => escaped = false,
                        b'\\' => escaped = true,
                        b'"' => break,
                        _ => {}
                    }
                }
                let text = unescape(&raw[start..i]);
                if let Some(Open::Object(_, key @ None)) = stack.last_mut() {
                    *key = Some(text);
                    continue;
                }
                serde_json::to_vec(&text).unwrap_or_default()
            }
            _ => {
                while bytes
                    .get(i)
                    .is_some_and(|c| c.is_ascii_alphanumeric() || b"+-.".contains(c))
                {
                    i += 1;
                }
                let token = &raw[start..i];
                match b {
                    b'-' | b'0'..=b'9' => canonical_number(token).into_bytes(),
                    _ => token.as_bytes().to_vec(),
                }
            }
        };
        match stack.last_mut() {
            None => return value,
            Some(Open::Array(items)) => {
                if !items.is_empty() {
                    items.push(b',');
                }
                items.extend(value);
            }
            Some(Open::Object(members, key)) => {
                let Some(key) = key.take() else {
                    return raw.as_bytes().to_vec();
                };
                members.insert(key, value);
            }
        }
    }
}

/// A JSON number as `[-]0.<digits>e<point>`, its digits without leading or
/// trailing zeros, so every way of writing one value writes the same.
/// Zero is `0`. A number whose exponent no `i64` holds stays as written.
fn canonical_number(token: &str) -> String {
    let (sign, unsigned) = token
        .strip_prefix('-')
        .map_or(("", token), |rest| ("-", rest));
    let (mantissa, exponent) = unsigned.split_once(['e', 'E']).unwrap_or((unsigned, "0"));
    let Ok(exponent) = exponent.parse::<i64>() else {
        return token.to_owned();
    };
    let (integer, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{integer}{fraction}");
    let significant = digits.trim_start_matches('0');
    if significant.is_empty() {
        return "0".to_owned();
    }
    let leading_zeros = (digits.len() - significant.len()) as i64;
    let point = (integer.len() as i64 - leading_zeros).saturating_add(exponent);
    format!("{sign}0.{}e{point}", significant.trim_end_matches('0'))
}

macro_rules! decode {
    ($row:expr, $columns:expr) => {{
        let row = $row;
        $columns
            .iter()
            .enumerate()
            .map(|(i, (_, kind))| {
                Ok(match kind {
                    Kind::Id => Value::Id(row.try_get(i)?),
                    Kind::Text => Value::Text(row.try_get(i)?),
                    Kind::Json => Value::Json(
                        row.try_get::<Option<sqlx::types::Json<Box<RawValue>>>, _>(i)?
                            .map(|json| json.0),
                    ),
                    Kind::Bool => Value::Bool(row.try_get(i)?),
                    Kind::Int => Value::Int(row.try_get(i)?),
                    Kind::Big => Value::Big(row.try_get(i)?),
                    Kind::Time => Value::Time(row.try_get(i)?),
                })
            })
            .collect::<Result<Vec<Value>, sqlx::Error>>()
    }};
}

macro_rules! bind {
    ($builder:expr, $value:expr) => {
        match $value {
            Value::Id(v) => $builder.push_bind(v),
            Value::Text(v) => $builder.push_bind(v),
            Value::Json(v) => $builder.push_bind(v.map(sqlx::types::Json)),
            Value::Bool(v) => $builder.push_bind(v),
            Value::Int(v) => $builder.push_bind(v),
            Value::Big(v) => $builder.push_bind(v),
            Value::Time(v) => $builder.push_bind(v),
            Value::Bytes(v) => $builder.push_bind(v),
        }
    };
}

/// A row as stored: columns, then its bytes when it has any.
struct Raw {
    values: Vec<Value>,
    inline: Option<Vec<u8>>,
    file_id: Option<Uuid>,
    sha256: Option<Vec<u8>>,
    part: i64,
    parts: i64,
}

macro_rules! raw {
    ($row:expr, $table:expr) => {{
        let row = $row;
        let n = $table.columns.len();
        let values = decode!(&row, $table.columns)?;
        let content = $table.content.is_some();
        let snapshot = $table.content == Some(Content::Snapshot);
        Ok::<_, sqlx::Error>(Raw {
            values,
            inline: if content { row.try_get(n)? } else { None },
            file_id: if content { row.try_get(n + 1)? } else { None },
            sha256: if content { row.try_get(n + 2)? } else { None },
            part: if snapshot { row.try_get(n + 3)? } else { 0 },
            parts: if snapshot { row.try_get(n + 4)? } else { 1 },
        })
    }};
}

/// A row as moved: its columns and, for a snapshot or restore point, its
/// complete bytes.
struct Row {
    values: Vec<Value>,
    blob: Option<Blob>,
}

struct Blob {
    bytes: Vec<u8>,
    /// The id the source store keeps it under, when it has one.
    file_id: Option<Uuid>,
    /// What the fingerprint counts: the bytes of a restore point, the
    /// objects of a snapshot (however many parts held them).
    content: [u8; 32],
}

impl Row {
    fn digest(&self) -> [u8; 32] {
        let mut hash = Sha256::new();
        for value in &self.values {
            value.write(&mut hash);
        }
        if let Some(blob) = &self.blob {
            hash.update(blob.content);
        }
        hash.finalize().into()
    }
}

async fn snapshot_objects(bytes: Vec<u8>) -> anyhow::Result<Vec<SnapshotObject>> {
    Ok(decompress_snapshot_data_async(bytes).await?)
}

fn objects_digest(objects: &[SnapshotObject]) -> anyhow::Result<[u8; 32]> {
    Ok(Sha256::digest(serde_json::to_vec(objects)?).into())
}

// ---------------------------------------------------------------------------
// Connections

#[derive(Clone, Copy, PartialEq, Eq)]
enum Engine {
    Postgres,
    Sqlite,
}

enum Tx {
    Postgres(PgPool, Transaction<'static, Postgres>),
    Sqlite(sqlite::Database, Transaction<'static, Sqlite>),
}

struct Open {
    tx: Tx,
}

impl Open {
    fn engine(&self) -> Engine {
        match self.tx {
            Tx::Postgres(..) => Engine::Postgres,
            Tx::Sqlite(..) => Engine::Sqlite,
        }
    }

    /// The source, offline, at this server's schema version, read in one
    /// snapshot. In PostgreSQL every table is share-locked for as long as
    /// the move runs, so nothing can write to them.
    async fn source(side: &Side) -> anyhow::Result<Self> {
        let open = match &side.location {
            Location::Postgres(options) => {
                ensure_no_other_sessions(options)
                    .await
                    .context("the source database must be offline")?;
                let pool = PgPoolOptions::new()
                    .max_connections(1)
                    .connect_with((**options).clone())
                    .await?;
                let mut tx = pool.begin().await?;
                sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                    .execute(&mut *tx)
                    .await?;
                current_postgres(&mut tx, "source").await?;
                let tables: Vec<&str> = TABLES.iter().map(|t| t.name).collect();
                sqlx::query(AssertSqlSafe(format!(
                    "LOCK TABLE {} IN SHARE MODE NOWAIT",
                    tables.join(", ")
                )))
                .execute(&mut *tx)
                .await
                .context("the source database is in use: stop the Xenon Sync server first")?;
                Self {
                    tx: Tx::Postgres(pool, tx),
                }
            }
            Location::Sqlite(path) => {
                ensure!(
                    path.exists(),
                    "the source SQLite database {} does not exist",
                    path.display()
                );
                let db = sqlite::open(path, false)
                    .await
                    .context("could not open the source database (is the server still running?)")?;
                current_sqlite(&db, "source").await?;
                let tx = db.pool.begin().await?;
                Self {
                    tx: Tx::Sqlite(db, tx),
                }
            }
        };
        let mut open = open;
        open.check_columns().await?;
        Ok(open)
    }

    /// The destination at this server's schema version. With `create`, a
    /// missing SQLite file or an empty PostgreSQL database gets the schema.
    /// Never removes or replaces anything that is there.
    async fn destination(side: &Side, create: bool) -> anyhow::Result<Self> {
        match &side.location {
            Location::Postgres(options) => {
                let pool = PgPoolOptions::new()
                    .max_connections(1)
                    .connect_with((**options).clone())
                    .await
                    .context("could not connect to the destination database")?;
                let fresh = fresh_postgres(&pool).await?;
                ensure!(
                    !fresh || create,
                    "the destination database holds no Xenon Sync installation"
                );
                if fresh {
                    postgres::Database::from(pool.clone()).migrate().await?;
                }
                let mut tx = pool.begin().await?;
                current_postgres(&mut tx, "destination").await?;
                Ok(Self {
                    tx: Tx::Postgres(pool, tx),
                })
            }
            Location::Sqlite(path) => {
                let fresh = !path.exists();
                ensure!(
                    !fresh || create,
                    "the destination SQLite database {} does not exist",
                    path.display()
                );
                let db = if fresh {
                    let db = sqlite::open(path, true).await?;
                    db.migrate().await?;
                    db
                } else {
                    sqlite::open(path, false).await.context(
                        "could not open the destination database (is a server using it?)",
                    )?
                };
                current_sqlite(&db, "destination").await?;
                let tx = db.pool.begin_with(sqlite::BEGIN_WRITE).await?;
                Ok(Self {
                    tx: Tx::Sqlite(db, tx),
                })
            }
        }
    }

    async fn close(self) {
        match self.tx {
            Tx::Postgres(pool, tx) => {
                let _ = tx.rollback().await;
                pool.close().await;
            }
            Tx::Sqlite(db, tx) => {
                let _ = tx.rollback().await;
                db.close().await;
            }
        }
    }

    async fn commit(self) -> anyhow::Result<()> {
        match self.tx {
            Tx::Postgres(pool, tx) => {
                tx.commit().await.context("could not commit the copy")?;
                pool.close().await;
            }
            Tx::Sqlite(db, tx) => {
                tx.commit().await.context("could not commit the copy")?;
                db.close().await;
            }
        }
        Ok(())
    }

    fn fetch<'c>(&'c mut self, sql: String) -> BoxStream<'c, anyhow::Result<RawRow>> {
        match &mut self.tx {
            Tx::Postgres(_, tx) => sqlx::query(AssertSqlSafe(sql))
                .fetch(&mut **tx)
                .map_ok(RawRow::Postgres)
                .map_err(anyhow::Error::from)
                .boxed(),
            Tx::Sqlite(_, tx) => sqlx::query(AssertSqlSafe(sql))
                .fetch(&mut **tx)
                .map_ok(RawRow::Sqlite)
                .map_err(anyhow::Error::from)
                .boxed(),
        }
    }

    async fn scalar(&mut self, sql: &str) -> anyhow::Result<i64> {
        Ok(match &mut self.tx {
            Tx::Postgres(_, tx) => {
                sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
                    .fetch_one(&mut **tx)
                    .await?
            }
            Tx::Sqlite(_, tx) => {
                sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
                    .fetch_one(&mut **tx)
                    .await?
            }
        })
    }

    /// Every table of the schema and its columns.
    async fn schema(&mut self) -> anyhow::Result<HashMap<String, HashSet<String>>> {
        Ok(match &mut self.tx {
            Tx::Postgres(_, tx) => catalog::discover(tx)
                .await?
                .tables
                .into_iter()
                .map(|t| (t.name, t.columns.into_iter().collect()))
                .collect(),
            Tx::Sqlite(_, tx) => {
                let names: Vec<String> = sqlx::query_scalar(
                    "SELECT name FROM sqlite_master WHERE type = 'table'
                     AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name <> '_sqlx_migrations'",
                )
                .fetch_all(&mut **tx)
                .await?;
                let mut schema = HashMap::new();
                for name in names {
                    let columns: Vec<String> =
                        sqlx::query_scalar("SELECT name FROM pragma_table_info($1)")
                            .bind(&name)
                            .fetch_all(&mut **tx)
                            .await?;
                    schema.insert(name, columns.into_iter().collect());
                }
                schema
            }
        })
    }

    /// Every table and column the move would leave behind stops it: one
    /// added by a later migration has to be added to [`TABLES`] first.
    async fn check_columns(&mut self) -> anyhow::Result<()> {
        let engine = self.engine();
        let mut schema = self.schema().await?;
        for table in TABLES {
            let mut expected: HashSet<&str> = table.stored_columns(engine).into_iter().collect();
            expected.extend(table.content_columns());
            expected.extend(table.local_columns(engine));
            let found = schema.remove(table.name).unwrap_or_default();
            ensure!(
                found.iter().map(String::as_str).collect::<HashSet<_>>() == expected,
                "this server cannot move table {} of this database: its columns differ from the ones it copies",
                table.name
            );
        }
        // Rebuilt on each side: pending uploads and the SQLite installation.
        for local in ["unreferenced_files", "installation"] {
            schema.remove(local);
        }
        if let Some(name) = schema.keys().next() {
            bail!("this server cannot move this database: it does not copy table {name}");
        }
        Ok(())
    }

    /// Fails if anything else connected to the source while it was read.
    async fn ensure_offline(&mut self) -> anyhow::Result<()> {
        if let Tx::Postgres(_, tx) = &mut self.tx {
            let others: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity
                 WHERE datname = current_database() AND pid <> pg_backend_pid()
                   AND backend_type = 'client backend'",
            )
            .fetch_one(&mut **tx)
            .await?;
            ensure!(
                others == 0,
                "{others} other connection(s) opened the source database during the copy; nothing was committed. Stop the Xenon Sync server and run the copy again"
            );
        }
        Ok(())
    }

    async fn ensure_empty(&mut self) -> anyhow::Result<()> {
        let tables = TABLES.iter().map(|t| t.name).chain(["unreferenced_files"]);
        for table in tables {
            let rows = self
                .scalar(&format!("SELECT count(*) FROM {table}"))
                .await?;
            ensure!(
                rows == 0,
                "the destination database already holds data ({table} has {rows} rows); a move never replaces data"
            );
        }
        Ok(())
    }

    async fn fingerprint(&mut self, files: &Files) -> anyhow::Result<Fingerprint> {
        let mut fingerprint = Fingerprint::default();
        for table in TABLES {
            let mut reader = Reader::new(self, files, table);
            while let Some(row) = reader.next().await? {
                fingerprint.add(table.name, &row);
            }
        }
        Ok(fingerprint)
    }

    /// Where `row`'s bytes go in the destination, staged first when that is
    /// a separate store.
    async fn place(
        &mut self,
        table: &Table,
        row: Row,
        files: &Files,
    ) -> anyhow::Result<Vec<Value>> {
        let Row { mut values, blob } = row;
        for (i, (column, _)) in table.columns.iter().enumerate().rev() {
            if !table.stores(column, self.engine()) {
                let value = values.remove(i);
                ensure!(
                    matches!(value, Value::Text(None)),
                    "{}.{column} cannot be kept in this destination",
                    table.name
                );
            }
        }
        if self.engine() == Engine::Postgres {
            // PostgreSQL rounds to microseconds; the fingerprint truncates.
            for value in &mut values {
                if let Value::Time(Some(time)) = value {
                    *time = time.trunc_subsecs(6);
                }
            }
        }
        let Some(blob) = blob else {
            return Ok(values);
        };
        let digest = sha256(&blob.bytes);
        let (inline, file_id) = match files {
            Files::Database => (Some(blob.bytes), None),
            Files::Store(store) => {
                let id = blob.file_id.unwrap_or_else(|| derived_id(table, &values));
                store.stage(id, &blob.bytes).await.with_context(|| {
                    format!(
                        "could not copy a file of {} into the destination store",
                        table.name
                    )
                })?;
                (None, Some(id))
            }
        };
        values.extend([
            Value::Bytes(inline),
            Value::Id(file_id),
            Value::Bytes(Some(digest)),
        ]);
        if table.content == Some(Content::Snapshot) && self.engine() == Engine::Sqlite {
            values.extend([Value::Big(Some(0)), Value::Big(Some(1))]);
        }
        Ok(values)
    }

    async fn insert(&mut self, table: &Table, batch: Batch) -> anyhow::Result<()> {
        let mut columns = table.stored_columns(self.engine());
        columns.extend(table.content_columns());
        if table.content == Some(Content::Snapshot) && self.engine() == Engine::Sqlite {
            columns.extend(["part", "parts"]);
        }
        let head = format!("INSERT INTO {} ({}) ", table.name, columns.join(", "));
        match &mut self.tx {
            Tx::Postgres(_, tx) => {
                let mut query = QueryBuilder::<Postgres>::new(head);
                query.push_values(batch.rows, |mut b, row| {
                    for value in row {
                        bind!(b, value);
                    }
                });
                query.build().execute(&mut **tx).await?;
            }
            Tx::Sqlite(_, tx) => {
                let mut query = QueryBuilder::<Sqlite>::new(head);
                query.push_values(batch.rows, |mut b, row| {
                    for value in row {
                        bind!(b, value);
                    }
                });
                query.build().execute(&mut **tx).await?;
            }
        }
        Ok(())
    }

    /// PostgreSQL ids continue after the highest id copied, or after the
    /// source sequence if that had gone further.
    async fn continue_sequences(&mut self, source: &mut Open) -> anyhow::Result<()> {
        let Tx::Postgres(_, tx) = &mut self.tx else {
            return Ok(());
        };
        for table in SEQUENCES {
            let reached = match &mut source.tx {
                Tx::Postgres(_, from) => sqlx::query_scalar::<_, Option<i64>>(
                    "SELECT last_value FROM pg_sequences WHERE schemaname = 'public'
                     AND sequencename = split_part(pg_get_serial_sequence($1, 'id'), '.', 2)",
                )
                .bind(format!("public.{table}"))
                .fetch_optional(&mut **from)
                .await?
                .flatten()
                .unwrap_or(0),
                Tx::Sqlite(..) => 0,
            };
            sqlx::query(AssertSqlSafe(format!(
                "SELECT setval(pg_get_serial_sequence('public.{table}', 'id'), v, true)
                 FROM (SELECT GREATEST(COALESCE(MAX(id), 0), $1) AS v FROM {table}) s WHERE v > 0"
            )))
            .bind(reached)
            .execute(&mut **tx)
            .await?;
        }
        Ok(())
    }
}

enum RawRow {
    Postgres(sqlx::postgres::PgRow),
    Sqlite(sqlx::sqlite::SqliteRow),
}

impl RawRow {
    fn read(self, table: &Table) -> anyhow::Result<Raw> {
        Ok(match self {
            Self::Postgres(row) => raw!(row, table)?,
            Self::Sqlite(row) => raw!(row, table)?,
        })
    }
}

/// A file store id for bytes that had none: the same row always gets the
/// same id, so a copy run again finds what an interrupted one staged.
fn derived_id(table: &Table, values: &[Value]) -> Uuid {
    let mut hash = Sha256::new();
    hash.update(b"xenon-sync migration file\0");
    hash.update(table.name.as_bytes());
    for key in ["user_id", "id"] {
        values[table.column(key)].write(&mut hash);
    }
    let digest: [u8; 32] = hash.finalize().into();
    uuid::Builder::from_custom_bytes(digest[..16].try_into().unwrap()).into_uuid()
}

/// Rows queued for one INSERT, bounded so a batch stays far under every
/// engine's parameter limit and keeps few files in memory.
#[derive(Default)]
struct Batch {
    rows: Vec<Vec<Value>>,
    bytes: usize,
}

impl Batch {
    fn push(&mut self, row: Vec<Value>) {
        self.bytes += row
            .iter()
            .map(|v| match v {
                Value::Bytes(Some(b)) => b.len(),
                _ => 64,
            })
            .sum::<usize>();
        self.rows.push(row);
    }

    fn full(&self) -> bool {
        self.rows.len() >= 500 || self.bytes >= 8 * 1024 * 1024
    }
}

/// Reads one table as [`Row`]s. Opens every file through `files`, which
/// checks its length and digest, and joins SQLite snapshot parts.
struct Reader<'c> {
    rows: BoxStream<'c, anyhow::Result<RawRow>>,
    files: &'c Files,
    table: &'static Table,
    next: Option<Raw>,
}

impl<'c> Reader<'c> {
    fn new(open: &'c mut Open, files: &'c Files, table: &'static Table) -> Self {
        let sql = table.select(open.engine());
        Self {
            rows: open.fetch(sql),
            files,
            table,
            next: None,
        }
    }

    async fn raw(&mut self) -> anyhow::Result<Option<Raw>> {
        if let Some(raw) = self.next.take() {
            return Ok(Some(raw));
        }
        match self.rows.try_next().await? {
            Some(row) => Ok(Some(row.read(self.table)?)),
            None => Ok(None),
        }
    }

    async fn open(&self, raw: &mut Raw) -> anyhow::Result<Vec<u8>> {
        let len = match self.table.content {
            Some(Content::RestorePoint) => match raw.values[self.table.column("size_bytes")] {
                Value::Int(Some(size)) => Some(i64::from(size)),
                _ => None,
            },
            _ => None,
        };
        self.files
            .open(Stored {
                inline: raw.inline.take(),
                file_id: raw.file_id,
                len,
                sha256: raw.sha256.clone(),
            })
            .await
            .with_context(|| format!("a file of {} cannot be read", self.table.name))
    }

    async fn next(&mut self) -> anyhow::Result<Option<Row>> {
        let Some(mut first) = self.raw().await? else {
            return Ok(None);
        };
        let Some(content) = self.table.content else {
            return Ok(Some(Row {
                values: first.values,
                blob: None,
            }));
        };
        let file_id = first.file_id;
        let bytes = self.open(&mut first).await?;
        if content == Content::RestorePoint {
            let digest = Sha256::digest(&bytes).into();
            return Ok(Some(Row {
                values: first.values,
                blob: Some(Blob {
                    bytes,
                    file_id,
                    content: digest,
                }),
            }));
        }
        // A snapshot: one part, or all parts of a SQLite snapshot in order.
        ensure!(first.part == 0, "a snapshot is missing its first part");
        let mut objects = snapshot_objects(bytes.clone()).await?;
        let mut parts = 1;
        let version = self.table.column("encryption_version");
        while parts < first.parts {
            let mut part = self
                .raw()
                .await?
                .ok_or_else(|| anyhow!("a snapshot is missing parts"))?;
            ensure!(
                part.values[1..3] == first.values[1..3]
                    && part.part == parts
                    && part.parts == first.parts,
                "a snapshot has inconsistent parts"
            );
            if let (Value::Int(Some(a)), Value::Int(Some(b))) =
                (&first.values[version], &part.values[version])
            {
                first.values[version] = Value::Int(Some((*a).max(*b)));
            }
            let bytes = self.open(&mut part).await?;
            objects.extend(snapshot_objects(bytes).await?);
            parts += 1;
        }
        let content = objects_digest(&objects)?;
        let bytes = if parts == 1 {
            bytes
        } else {
            tokio::task::spawn_blocking(move || compress_snapshot_data(&objects))
                .await
                .map_err(|e| anyhow!("snapshot compression stopped: {e}"))??
        };
        Ok(Some(Row {
            values: first.values,
            blob: Some(Blob {
                bytes,
                file_id,
                content,
            }),
        }))
    }
}

// ---------------------------------------------------------------------------
// Preflight

async fn current_postgres(conn: &mut sqlx::PgConnection, side: &str) -> anyhow::Result<()> {
    let version = catalog::migration_version(conn)
        .await
        .with_context(|| format!("the {side} database has a schema this server does not support"))?
        .ok_or_else(|| anyhow!("the {side} database has no Xenon Sync schema"))?;
    let (current, _) = postgres::backup_schema();
    ensure!(
        version == current,
        "the {side} database has schema version {version}, but this server requires {current}"
    );
    Ok(())
}

async fn current_sqlite(db: &sqlite::Database, side: &str) -> anyhow::Result<()> {
    ensure!(
        db.is_current().await?,
        "the {side} database has a schema version other than this server's: upgrade it by starting the matching server version on it once, then stop it"
    );
    ensure!(
        !db.recovery_pending().await?,
        "the {side} database is a restore awaiting reconcile-sqlite"
    );
    Ok(())
}

fn ensure_distinct(source: &Side, destination: &Side) -> anyhow::Result<()> {
    let same = match (&source.location, &destination.location) {
        (Location::Sqlite(a), Location::Sqlite(b)) => a == b,
        (Location::Postgres(a), Location::Postgres(b)) => {
            (a.get_host(), a.get_port(), a.get_database())
                == (b.get_host(), b.get_port(), b.get_database())
        }
        _ => false,
    };
    ensure!(!same, "the source and destination are the same database");
    Ok(())
}

async fn plan(from: &mut Open, source: &Side, destination: &Side) -> anyhow::Result<Plan> {
    ensure_distinct(source, destination)?;

    // A SQLite restore gives an account a new cursor generation so devices
    // holding pre-restore cursors resync (docs/protocol.md §10.1).
    // PostgreSQL cannot keep it.
    if from.engine() == Engine::Sqlite && matches!(destination.location, Location::Postgres(_)) {
        let restored = from
            .scalar("SELECT count(*) FROM users WHERE cursor_generation IS NOT NULL")
            .await?;
        ensure!(
            restored == 0,
            "{restored} account(s) were restored from a SQLite backup and carry a cursor generation that PostgreSQL cannot keep; move this installation to another SQLite database instead"
        );
    }

    let mut rows = Vec::new();
    for table in TABLES {
        rows.push((
            table.name,
            from.scalar(&format!("SELECT count(*) FROM {}", table.name))
                .await?,
        ));
    }

    // Every file the move copies, and the id it gets in a separate store.
    let mut files = 0i64;
    let mut inline_bytes = 0u64;
    let mut stored: Vec<Uuid> = Vec::new();
    let mut planned: HashSet<String> = HashSet::new();
    for table in TABLES.iter().filter(|t| t.content.is_some()) {
        let [data, _, _] = table.content_columns() else {
            unreachable!()
        };
        // One file per snapshot, however many SQLite parts hold it.
        let part = if table.content == Some(Content::Snapshot) && from.engine() == Engine::Sqlite {
            "part"
        } else {
            "0"
        };
        let size = if from.engine() == Engine::Postgres {
            "octet_length"
        } else {
            "length"
        };
        inline_bytes += u64::try_from(
            from.scalar(&format!(
                "SELECT COALESCE(SUM({size}({data})), 0) FROM {}",
                table.name
            ))
            .await?,
        )?;
        let sql = format!(
            "SELECT {}, file_id, {part} FROM {}",
            table
                .columns
                .iter()
                .map(|(c, _)| *c)
                .collect::<Vec<_>>()
                .join(", "),
            table.name
        );
        let found: Vec<(Vec<Value>, Option<Uuid>, i64)> = {
            let n = table.columns.len();
            from.fetch(sql)
                .and_then(|row| async move {
                    Ok(match row {
                        RawRow::Postgres(r) => (
                            decode!(&r, table.columns)?,
                            r.try_get(n)?,
                            r.try_get::<i32, _>(n + 1)?.into(),
                        ),
                        RawRow::Sqlite(r) => (
                            decode!(&r, table.columns)?,
                            r.try_get(n)?,
                            r.try_get(n + 1)?,
                        ),
                    })
                })
                .try_collect()
                .await?
        };
        for (values, file_id, part) in found {
            stored.extend(file_id);
            if part == 0 {
                files += 1;
                planned.insert(
                    file_id
                        .unwrap_or_else(|| derived_id(table, &values))
                        .to_string(),
                );
            }
        }
    }

    let mut file_bytes = inline_bytes;
    if let Files::Store(store) = &source.files {
        let sizes: HashMap<String, u64> = store
            .list()
            .await
            .context("could not list the source file store")?
            .into_iter()
            .collect();
        for id in &stored {
            file_bytes += sizes.get(&id.to_string()).copied().ok_or_else(|| {
                anyhow!("a referenced file is missing from the source file store")
            })?;
        }
    }

    let creates_destination = inspect_destination(destination).await?;

    if let Files::Store(target) = &destination.files {
        let held = target
            .list()
            .await
            .context("could not list the destination file store")?;
        if let Some((name, _)) = held.iter().find(|(name, _)| !planned.contains(name)) {
            bail!("the destination file store already holds files of another installation ({name}); a move never replaces files, so give it an empty directory or prefix");
        }
        if let Files::Store(origin) = &source.files {
            let probe = Uuid::new_v4();
            target.stage(probe, b"xenon-sync migration probe").await?;
            let seen = origin.read(probe).await;
            target.remove(probe).await?;
            ensure!(
                seen?.is_none(),
                "the destination file store is the source's: choose another directory, bucket or prefix"
            );
        }
    }

    let database_bytes = match from.engine() {
        Engine::Postgres => u64::try_from(
            from.scalar(&format!(
                "SELECT COALESCE(SUM(pg_total_relation_size(('public.' || t)::regclass)), 0)::bigint
                 FROM unnest(ARRAY[{}]) AS t",
                TABLES.iter().map(|t| format!("'{}'", t.name)).collect::<Vec<_>>().join(",")
            ))
            .await?,
        )?,
        Engine::Sqlite => u64::try_from(
            from.scalar(
                "SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()",
            )
            .await?,
        )?,
    };
    let mut capacity = Vec::new();
    let mut needs: Vec<(&str, Option<&Path>, u64)> = Vec::new();
    match &destination.location {
        Location::Sqlite(path) => needs.push((
            "the destination database directory",
            path.parent(),
            database_bytes.saturating_sub(inline_bytes) + file_bytes,
        )),
        Location::Postgres(_) => capacity.push(
            "the destination PostgreSQL server's free space is not measured: a copy that runs out of space fails and commits nothing".into(),
        ),
    }
    match (&destination.files, &destination.file_dir) {
        (Files::Store(_), Some(dir)) => needs.push(("the destination file directory", Some(dir), file_bytes)),
        (Files::Store(_), None) => capacity.push(
            "the destination bucket's free space is not measured: a copy that runs out of space fails and commits nothing".into(),
        ),
        (Files::Database, _) => {}
    }
    for (what, dir, needed) in needs {
        let dir = dir.ok_or_else(|| anyhow!("{what} is unknown"))?;
        let free = free_bytes(dir)
            .with_context(|| format!("could not measure the free space of {what}"))?;
        ensure!(
            enough_space(needed, free),
            "{what} has {} free, but the move needs about {} (with 10% to spare)",
            human_size(free),
            human_size(needed)
        );
        capacity.push(format!(
            "{what} has {} free and needs about {}",
            human_size(free),
            human_size(needed)
        ));
    }

    Ok(Plan {
        source: source.describe(),
        destination: destination.describe(),
        rows,
        files,
        file_bytes,
        capacity,
        creates_destination,
    })
}

/// Checks the destination without changing it. Returns true when the copy
/// creates its database or schema.
async fn inspect_destination(side: &Side) -> anyhow::Result<bool> {
    match &side.location {
        Location::Sqlite(path) if !path.exists() => {
            ensure!(
                path.parent().is_some_and(Path::is_dir),
                "the directory of the destination SQLite database does not exist"
            );
            return Ok(true);
        }
        Location::Postgres(options) => {
            let pool = PgPoolOptions::new()
                .max_connections(1)
                .connect_with((**options).clone())
                .await
                .context("could not connect to the destination database")?;
            let fresh = fresh_postgres(&pool).await;
            pool.close().await;
            if fresh? {
                return Ok(true);
            }
        }
        Location::Sqlite(_) => {}
    }
    let mut open = Open::destination(side, false).await?;
    let empty = open.ensure_empty().await;
    open.close().await;
    empty.map(|()| false)
}

/// True for a database without Xenon Sync's schema or any other table.
async fn fresh_postgres(pool: &PgPool) -> anyhow::Result<bool> {
    let mut conn = pool.acquire().await?;
    let version = catalog::migration_version(&mut conn)
        .await
        .context("the destination database has a schema this server does not support")?;
    if version.is_none() {
        ensure!(
            catalog::discover(&mut conn).await?.tables.is_empty(),
            "the destination database has tables but no Xenon Sync schema"
        );
    }
    Ok(version.is_none())
}

fn enough_space(needed: u64, free: u64) -> bool {
    free >= needed.saturating_add(needed / 10)
}

#[cfg(unix)]
fn free_bytes(dir: &Path) -> anyhow::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes())?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `path` is NUL-terminated and `stat` is written before it is read.
    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    // SAFETY: statvfs succeeded, so it filled `stat`.
    let stat = unsafe { stat.assume_init() };
    #[allow(
        clippy::unnecessary_cast,
        reason = "the field widths differ between platforms"
    )]
    Ok(stat.f_bavail as u64 * stat.f_frsize as u64)
}

#[cfg(not(unix))]
fn free_bytes(_: &Path) -> anyhow::Result<u64> {
    Ok(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each pair: a document as uploaded, and as PostgreSQL 16's `jsonb`
    /// returns it.
    #[test]
    fn a_document_counts_the_same_in_either_engine() {
        for (sqlite, postgres) in [
            (
                r#"{"zz":1,"a":[1.50,1e2,-0,0.0,1E-2,-12.5e+1],"a":"dup","s":"\u0041\/\n\u00e9é😀\ud83d\ude00"}"#,
                r#"{"a": "dup", "s": "A/\néé😀😀", "zz": 1}"#,
            ),
            (
                "[123456789012345678901234567890,0e5,10.0e-1,{},[],null,true,false]",
                "[123456789012345678901234567890, 0, 1.00, {}, [], null, true, false]",
            ),
        ] {
            assert_eq!(canonical_json(sqlite), canonical_json(postgres), "{sqlite}");
        }
        for (one, other) in [
            ("[1]", "[2]"),
            (r#"{"a":1}"#, r#"{"b":1}"#),
            (r#"["1"]"#, "[1]"),
            ("[[1]]", "[1]"),
            // Equal once rounded to an `f64`.
            (
                "[123456789012345678901234567890]",
                "[123456789012345678901234567891]",
            ),
        ] {
            assert_ne!(canonical_json(one), canonical_json(other), "{one}");
        }
    }

    #[test]
    fn a_move_needs_its_estimate_and_a_tenth_more() {
        assert!(enough_space(1000, 1100));
        assert!(!enough_space(1000, 1099));
        assert!(enough_space(0, 0));
        assert!(!enough_space(u64::MAX, u64::MAX - 1));
    }
}
