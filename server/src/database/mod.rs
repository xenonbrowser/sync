//! The server's data boundary. Each write returns only after its transaction
//! commits. Callers own validation, credentials, caches and notifications.

use crate::sync::{batch::Decision, model::UploadRejection};
use crate::{
    auth::{
        account::DeletedAccount,
        model::{
            AuthenticatedDevice, AuthenticatedUser, LoginAccount, PasswordChange, PasswordReset,
            RecoveryAccount, WebSessionPublic,
        },
        requests::{AuthRequestPublic, DeviceApproval, NewRequest, PendingRequest, RequestStatus},
    },
    backup::files,
    config::{BackupConfig, Config},
    devices::model::{DevicePublic, IssuedDevice, NewDevice, RefreshCredential},
    error::AppResult,
    files::Files,
    notifications::SentLink,
    restore_points::model::{RestorePointMeta, UploadRequest},
    rulesets::model::{CreateRequest, DeviceRuleset, RulesetEntry, RulesetMeta, UpdateRequest},
    sync::{
        model::{DownloadResponse, OperationIn, SnapshotResponse, UploadResponse},
        settings::{UpdateSettingsRequest, UserSettings},
        snapshot::MemoryBudget,
        stats::SyncStats,
    },
};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::collections::HashSet;
use uuid::Uuid;

pub mod migrate;
#[expect(
    clippy::duplicate_mod,
    reason = "shared SQLx transactions are compiled once per concrete driver"
)]
pub mod postgres;
mod sqlite;
pub(crate) use postgres::script::FORMAT_VERSION as BACKUP_FORMAT_VERSION;
pub(crate) use sqlite::path as sqlite_path;
pub use sqlite::{initialize as initialize_sqlite, reconcile as reconcile_sqlite};
#[derive(sqlx::FromRow)]
pub(crate) struct AuditRow {
    pub(crate) event_type: String,
    pub(crate) metadata: serde_json::Value,
    pub(crate) created_at: DateTime<Utc>,
}

use postgres::{dump, restore};

#[derive(Clone)]
pub enum Database {
    Postgres(postgres::Database),
    Sqlite(sqlite::Database),
}

impl From<sqlx::PgPool> for Database {
    fn from(pool: sqlx::PgPool) -> Self {
        Self::Postgres(pool.into())
    }
}

pub async fn connect(config: &Config) -> anyhow::Result<Database> {
    Ok(match sqlite::path(&config.database_url)? {
        Some(path) => {
            let db = sqlite::open(path, false).await?;
            anyhow::ensure!(!db.recovery_pending().await?, "restored SQLite database is offline until reconcile-sqlite applies the independent recovery record");
            if config.backup.enabled() {
                sqlite::backup_lock(&db.pool, &config.backup.dir).await?;
            }
            Database::Sqlite(db)
        }
        None => Database::Postgres(postgres::connect(config).await?),
    })
}

pub async fn restore_backup(
    config: &Config,
    file: Option<&str>,
    confirm: impl FnOnce(&restore::Preview) -> anyhow::Result<bool>,
) -> anyhow::Result<restore::Report> {
    match sqlite::path(&config.database_url)? {
        Some(path) => sqlite::restore(path, &config.backup, file, confirm).await,
        None => postgres::restore_backup(config, file, confirm).await,
    }
}

// Define the data contract once. Both adapters must implement every method,
// including operations taking borrowed arguments and one-shot callbacks.
macro_rules! operations {
    ($($vis:vis fn $method:ident($($arg:ident: $ty:ty),* $(,)?) $(-> $result:ty)?;)*) => {
        $($vis async fn $method(&self, $($arg:$ty),*) $(-> $result)? {
            match self {
                Self::Postgres(db) => db.$method($($arg),*).await,
                Self::Sqlite(db) => db.$method($($arg),*).await,
            }
        })*
    };
}

impl Database {
    pub(crate) fn backup_format(&self) -> files::Format {
        match self {
            Self::Postgres(_) => files::Format::Postgres,
            Self::Sqlite(_) => files::Format::Sqlite,
        }
    }

    /// Selects where new snapshots and restore points keep their bytes.
    /// Bytes already stored inline stay readable under every provider.
    pub fn with_files(self, files: Files) -> anyhow::Result<Self> {
        Ok(match self {
            Self::Postgres(db) => Self::Postgres(db.with_files(files)),
            Self::Sqlite(db) => Self::Sqlite(db.with_files(files)),
        })
    }

    pub(crate) fn pool_usage(&self) -> (u32, usize) {
        match self {
            Self::Postgres(db) => db.pool_usage(),
            Self::Sqlite(db) => (db.pool.size(), db.pool.num_idle()),
        }
    }

    operations! {
        pub(crate) fn account_exists(user_id: Uuid) -> AppResult<bool>;
        pub(crate) fn session_user(session_hash: &str) -> AppResult<Option<AuthenticatedUser>>;
        pub(crate) fn active_device(device_id: Uuid, user_id: Uuid) -> AppResult<bool>;
        pub(crate) fn save_session(user_id: Uuid, session_hash: &str, expires_at: DateTime<Utc>, user_agent: Option<String>, ip_address: Option<String>, verified_password: Option<&str>) -> AppResult<()>;
        pub(crate) fn revoke_session(session_hash: &str) -> AppResult<()>;
        pub(crate) fn log_event(user_id: Option<Uuid>, device_id: Option<Uuid>, event_type: &str) -> AppResult<()>;
        pub(crate) fn delete_user(user_id: Uuid, audit_event: &str) -> AppResult<Option<DeletedAccount>>;
        pub(crate) fn account_id(email: &str) -> AppResult<Option<Uuid>>;
        pub(crate) fn prelogin(email: &str) -> AppResult<Option<(String, Value)>>;
        pub(crate) fn register(email: &str, reset: PasswordReset, approval_public_key: &str) -> AppResult<Option<LoginAccount>>;
        pub(crate) fn login_account(email: &str) -> AppResult<Option<(LoginAccount, String)>>;
        pub(crate) fn password_hash(user_id: Uuid) -> AppResult<String>;
        pub(crate) fn account_details(user_id: Uuid) -> AppResult<(String, String, Value, i32, bool)>;
        pub(crate) fn change_password(user_id: Uuid, password: PasswordChange, current_session_hash: Option<String>) -> AppResult<Vec<String>>;
        pub(crate) fn replace_recovery(user_id: Uuid, hash: String, wrapped: &str) -> AppResult<()>;
        pub(crate) fn recovery_hash(user_id: Uuid) -> AppResult<String>;
        pub(crate) fn confirm_recovery(user_id: Uuid, hash: String) -> AppResult<()>;
        pub(crate) fn recovery_account(email: &str) -> AppResult<Option<RecoveryAccount>>;
        pub(crate) fn recover(account: &RecoveryAccount, reset: PasswordReset) -> AppResult<Vec<String>>;
        pub(crate) fn web_sessions(user_id: Uuid, current_hash: Option<String>) -> AppResult<Vec<WebSessionPublic>>;
        pub(crate) fn revoke_web_session(user_id: Uuid, id: Uuid) -> AppResult<String>;
        pub fn run_backup(config: &BackupConfig, kind: files::Kind, now: DateTime<Utc>) -> anyhow::Result<dump::Outcome>;
        pub(crate) fn backup_history(limit: i64) -> AppResult<Vec<AuditRow>>;
        pub(crate) fn delete_expired_device_credentials(config: &Config) -> AppResult<()>;
        pub(crate) fn delete_expired_web_sessions() -> AppResult<()>;
        pub(crate) fn delete_expired_auth_requests() -> AppResult<()>;
        pub(crate) fn delete_expired_sent_links() -> AppResult<()>;
        pub(crate) fn delete_old_audit_logs(config: &Config) -> AppResult<()>;
        pub(crate) fn delete_old_ephemeral_tombstones(config: &Config) -> AppResult<()>;
        pub(crate) fn delete_old_history_visit_hours() -> AppResult<()>;
        pub(crate) fn prune_restore_points(config: &Config) -> AppResult<()>;
        pub(crate) fn compaction_users() -> AppResult<Vec<Uuid>>;
        pub(crate) fn compact_user(config: &Config, budget: &MemoryBudget, user_id: Uuid) -> AppResult<()>;
        pub fn prune_compacted_operations(config: &Config, user_id: Uuid, ack_boundary: i64) -> AppResult<()>;
        pub(crate) fn register_device(user_id: Uuid, device: NewDevice, config: &Config, verified_password: &str) -> AppResult<Option<IssuedDevice>>;
        pub(crate) fn credential(hash: &str) -> AppResult<RefreshCredential>;
        pub(crate) fn rotate_credential(cred: RefreshCredential, config: &Config) -> AppResult<IssuedDevice>;
        pub(crate) fn devices(user_id: Uuid) -> AppResult<Vec<DevicePublic>>;
        pub(crate) fn rename_device(user_id: Uuid, id: Uuid, name: String) -> AppResult<DevicePublic>;
        pub(crate) fn revoke_device(user_id: Uuid, id: Uuid) -> AppResult<Option<DevicePublic>>;
        pub(crate) fn touch_last_seen(device_id: Uuid);
        pub(crate) fn save_sent_link(target: Uuid, link: &SentLink) -> AppResult<()>;
        pub(crate) fn sent_links(target: Uuid) -> AppResult<Vec<SentLink>>;
        pub(crate) fn delete_sent_link(target: Uuid, id: Uuid) -> AppResult<()>;
        pub(crate) fn sweep_files() -> AppResult<u64>;
        pub fn migrate() -> anyhow::Result<()>;
        pub fn close();
        pub(crate) fn ping() -> AppResult<()>;
        pub(crate) fn request_approval(email: &str, req: NewRequest) -> AppResult<Option<Uuid>>;
        pub(crate) fn request_status(id: Uuid) -> AppResult<Option<RequestStatus>>;
        pub(crate) fn claim_web_login(id: Uuid) -> AppResult<Option<LoginAccount>>;
        pub(crate) fn reset_approval(id: Uuid) -> AppResult<Option<(Option<String>, Option<String>)>>;
        pub(crate) fn claim_device_login(id: Uuid, config: &Config, new_device: impl FnOnce(String) -> NewDevice) -> AppResult<Option<DeviceApproval>>;
        pub(crate) fn pending_requests(device: &AuthenticatedDevice) -> AppResult<Vec<AuthRequestPublic>>;
        pub(crate) fn pending_request(user_id: Uuid, id: Uuid) -> AppResult<PendingRequest>;
        pub(crate) fn respond(device: &AuthenticatedDevice, id: Uuid, status: &str, encrypted_account_key: Option<String>, approver_public_key: Option<String>) -> AppResult<()>;
        pub(crate) fn approve_reset(device: &AuthenticatedDevice, id: Uuid, material: impl FnOnce(bool) -> AppResult<Option<(String, String)>>) -> AppResult<bool>;
        pub(crate) fn reset_secret_hash(id: Uuid) -> AppResult<Option<String>>;
        pub(crate) fn complete_reset(id: Uuid, reset: PasswordReset) -> AppResult<(Uuid, Vec<String>)>;
        pub(crate) fn save_restore_point(device: &AuthenticatedDevice, req: &UploadRequest, config: &Config) -> AppResult<RestorePointMeta>;
        pub(crate) fn restore_points(user_id: Uuid) -> AppResult<Vec<RestorePointMeta>>;
        pub(crate) fn load_restore_point(user_id: Uuid, id: Uuid) -> AppResult<(RestorePointMeta, Vec<u8>)>;
        pub(crate) fn pin_restore_point(user_id: Uuid, id: Uuid, pin: bool, max_pinned: i64) -> AppResult<(RestorePointMeta, bool)>;
        pub(crate) fn delete_restore_point(user_id: Uuid, id: Uuid) -> AppResult<()>;
        pub(crate) fn mark_restored(user_id: Uuid, id: Uuid) -> AppResult<()>;
        pub(crate) fn rulesets(user_id: Uuid) -> AppResult<Vec<RulesetEntry>>;
        pub(crate) fn create_ruleset(user_id: Uuid, req: CreateRequest) -> AppResult<RulesetMeta>;
        pub(crate) fn update_ruleset(user_id: Uuid, id: Uuid, req: UpdateRequest, expected: i64) -> AppResult<(RulesetMeta, Vec<Uuid>)>;
        pub(crate) fn delete_ruleset(user_id: Uuid, id: Uuid) -> AppResult<Vec<Uuid>>;
        pub(crate) fn assign_devices(user_id: Uuid, id: Uuid, wanted: &[Uuid]) -> AppResult<HashSet<Uuid>>;
        pub(crate) fn device_rulesets(device: &AuthenticatedDevice) -> AppResult<Vec<DeviceRuleset>>;
        pub(crate) fn stats(user_id: Uuid, config: &Config) -> AppResult<SyncStats>;
        pub(crate) fn settings(user_id: Uuid) -> AppResult<UserSettings>;
        pub(crate) fn update_settings(user_id: Uuid, req: UpdateSettingsRequest) -> AppResult<UserSettings>;
        pub(crate) fn append(device: &AuthenticatedDevice, ops: &mut [OperationIn], config: &Config) -> AppResult<UploadResponse>;
        pub(crate) fn changes(device: &AuthenticatedDevice, cursor: i64, limit: i64, max_payload_bytes: usize, generation: Option<&str>) -> AppResult<DownloadResponse>;
        pub(crate) fn snapshot(user_id: Uuid, budget: &MemoryBudget) -> AppResult<SnapshotResponse>;
    }
}

fn receipt(
    ops: &[OperationIn],
    decisions: &[Decision],
    server_cursor: i64,
) -> AppResult<UploadResponse> {
    let mut accepted = Vec::new();
    let mut duplicate = Vec::new();
    let mut rejected = Vec::new();
    for (op, decision) in ops.iter().zip(decisions.iter()) {
        match decision {
            Decision::Accept(_) => accepted.push(op.operation_id),
            Decision::Duplicate => duplicate.push(op.operation_id),
            Decision::Rejected(reason) => rejected.push(UploadRejection {
                operation_id: op.operation_id,
                reason: reason.to_string(),
            }),
        }
    }

    Ok(UploadResponse {
        accepted,
        duplicate,
        rejected,
        server_cursor,
    })
}
