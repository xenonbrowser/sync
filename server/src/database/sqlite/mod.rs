//! One process per persistent database. A single SQLx connection serializes
//! callers. BEGIN IMMEDIATE also takes the SQLite write lock before any
//! read/modify/write decision, with a bounded wait for other local writers.
use crate::{config::Config, error::AppResult, files::Files};
use anyhow::{ensure, Context};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteSynchronous},
    SqlitePool,
};
use std::{fs::File, path::Path, sync::Arc, time::Duration};

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./sqlite-migrations");
const APPLICATION_ID: i64 = 1481529678;

#[derive(Clone)]
pub struct Database {
    pub(super) pool: SqlitePool,
    pub(super) files: Files,
    lease: Arc<std::sync::Mutex<Option<File>>>,
}

pub(crate) fn path(url: &str) -> anyhow::Result<Option<&Path>> {
    if url.starts_with("postgres://") || url.starts_with("postgresql://") {
        return Ok(None);
    }
    let raw = url
        .strip_prefix("sqlite://")
        .context("DATABASE_URL must use postgres://, postgresql:// or sqlite:///")?;
    let path = Path::new(raw);
    ensure!(
        path.is_absolute()
            && path.file_name().is_some()
            && !raw.starts_with("//")
            && !raw.contains(['?', '#', '%', '\0'])
            && !raw.ends_with('/'),
        "SQLite needs an absolute local filename without URL options"
    );
    Ok(Some(path))
}

pub async fn initialize(config: &Config) -> anyhow::Result<()> {
    let path = path(&config.database_url)?.context("init-sqlite requires a SQLite DATABASE_URL")?;
    let db = open(path, true).await?;
    db.migrate().await?;
    db.close().await;
    Ok(())
}

pub(super) async fn open(path: &Path, create: bool) -> anyhow::Result<Database> {
    let mut options = File::options();
    options.read(true).write(true).create_new(create);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options
        .open(path)
        .context("cannot open SQLite database (use init-sqlite only for a new installation)")?;
    ensure!(file.metadata()?.is_file(), "SQLite requires a regular file");
    let path = path.canonicalize()?;
    let lease = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_added_extension("lock"))?;
    lease
        .try_lock()
        .context("another instance owns this SQLite database")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            file.metadata()?.nlink() == 1,
            "SQLite does not support hard-linked databases"
        );
    }
    drop(file);
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(2))
        .synchronous(SqliteSynchronous::Full)
        .pragma("trusted_schema", "OFF");
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .min_connections(1)
        .max_lifetime(None)
        .idle_timeout(None)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(opts)
        .await?;
    if !create {
        verify(&mut *pool.acquire().await?).await?;
    }
    let mode: String = sqlx::query_scalar("PRAGMA journal_mode=WAL")
        .fetch_one(&pool)
        .await?;
    ensure!(mode == "wal", "SQLite volume does not support WAL");
    Ok(Database {
        pool,
        files: Files::Database,
        lease: Arc::new(std::sync::Mutex::new(Some(lease))),
    })
}

async fn verify(conn: &mut sqlx::SqliteConnection) -> anyhow::Result<()> {
    let id: i64 = sqlx::query_scalar("PRAGMA application_id")
        .fetch_one(&mut *conn)
        .await?;
    ensure!(
        id == APPLICATION_ID,
        "not an initialized Xenon Sync database"
    );
    let history: Vec<(i64, Vec<u8>, bool)> =
        sqlx::query_as("SELECT version,checksum,success FROM _sqlx_migrations ORDER BY version")
            .fetch_all(&mut *conn)
            .await?;
    ensure!(
        !history.is_empty()
            && history.len() <= MIGRATOR.iter().count()
            && history
                .iter()
                .zip(MIGRATOR.iter())
                .all(|((version, checksum, ok), m)| *ok
                    && *version == m.version
                    && checksum.as_slice() == m.checksum.as_ref()),
        "incompatible SQLite migration history"
    );
    ensure!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM installation WHERE singleton=1 AND length(id)=16"
        )
        .fetch_one(&mut *conn)
        .await?
            == 1,
        "missing SQLite installation identity"
    );
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND
         name NOT IN ('_sqlx_migrations','installation')",
    )
    .fetch_all(&mut *conn)
    .await?;
    // A database that startup has yet to migrate lacks the tables that later
    // migrations add.
    let expected: Vec<&str> = dump::TABLES
        .iter()
        .copied()
        .filter(|name| {
            let since = match *name {
                "unreferenced_files" => 3,
                "sent_links" => 6,
                _ => 1,
            };
            history.len() >= since
        })
        .collect();
    ensure!(
        tables.len() == expected.len()
            && tables.iter().all(|name| expected.contains(&name.as_str())),
        "incompatible SQLite tables"
    );
    let check: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&mut *conn)
        .await?;
    ensure!(check == "ok", "SQLite integrity check failed");
    ensure!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&mut *conn)
            .await?
            .is_none(),
        "SQLite foreign key check failed"
    );
    Ok(())
}

/// A backup cannot tell us who was removed after its cutoff. Only an
/// offline operator with an independent record can complete recovery.
pub async fn reconcile(config: &Config, record: &Path) -> anyhow::Result<()> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct RecoveryRecord {
        erased_accounts: Vec<uuid::Uuid>,
        revoked_devices: Vec<uuid::Uuid>,
        retired_passwords: Vec<uuid::Uuid>,
        retired_recovery_codes: Vec<uuid::Uuid>,
    }

    let path = path(&config.database_url)?.context("reconcile-sqlite requires SQLite")?;
    let record: RecoveryRecord =
        serde_json::from_reader(std::io::BufReader::new(File::open(record)?))?;
    let db = open(path, false).await?;
    ensure!(
        db.recovery_pending().await?,
        "no SQLite restore awaiting reconciliation"
    );

    // Reuse the normal account cascades, credential revocation and ruleset
    // cleanup. Each step is idempotent. Any interruption leaves the gate set.
    for account in record.erased_accounts {
        db.delete_user(account, "recovery_account_deleted").await?;
    }
    for id in record.revoked_devices {
        let owner = sqlx::query_scalar::<_, uuid::Uuid>("SELECT user_id FROM devices WHERE id=$1")
            .bind(id)
            .fetch_optional(&db.pool)
            .await?;
        if let Some(user) = owner {
            db.revoke_device(user, id).await?;
        }
    }
    // Verifiers are non-null. An empty string is neither an Argon2 hash
    // nor a recovery digest. Retire each factor independently so a retained
    // account can still recover with an unaffected factor or paired devices.
    let mut tx = db.pool.begin_with(BEGIN_WRITE).await?;
    for id in record.retired_passwords {
        sqlx::query("UPDATE users SET password_hash='', updated_at=CURRENT_TIMESTAMP WHERE id=$1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    for id in record.retired_recovery_codes {
        sqlx::query(
            "UPDATE users SET recovery_auth_hash='', recovery_code_confirmed_at=NULL,
                     updated_at=CURRENT_TIMESTAMP WHERE id=$1",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    let inconsistent: bool = sqlx::query_scalar(
        "SELECT EXISTS(
           SELECT 1 FROM (
             SELECT user_id,server_cursor AS cursor FROM sync_operations
             UNION ALL SELECT user_id,snapshot_cursor FROM sync_snapshots
             UNION ALL SELECT user_id,cursor_value FROM sync_cursors WHERE device_id IS NOT NULL
           ) AS saved LEFT JOIN sync_cursors c ON c.user_id=saved.user_id AND c.device_id IS NULL
           WHERE saved.cursor>coalesce(c.cursor_value,0))",
    )
    .fetch_one(&mut *tx)
    .await?;
    ensure!(
        !inconsistent,
        "saved state exceeds the restored cursor allocator"
    );
    sqlx::query("UPDATE installation SET recovery_pending=0 WHERE singleton=1")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    db.close().await;
    Ok(())
}

impl Database {
    /// Selects where new snapshots and restore points keep their bytes.
    pub(super) fn with_files(mut self, files: Files) -> Self {
        self.files = files;
        self
    }

    /// True when every migration of this server is applied.
    pub(super) async fn is_current(&self) -> anyhow::Result<bool> {
        let version: i64 = sqlx::query_scalar("SELECT MAX(version) FROM _sqlx_migrations")
            .fetch_one(&self.pool)
            .await?;
        Ok(Some(version) == MIGRATOR.iter().next_back().map(|m| m.version))
    }

    pub(super) async fn recovery_pending(&self) -> anyhow::Result<bool> {
        Ok(
            sqlx::query_scalar("SELECT recovery_pending FROM installation WHERE singleton=1")
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub async fn migrate(&self) -> anyhow::Result<()> {
        MIGRATOR.run(&self.pool).await?;
        verify(&mut *self.pool.acquire().await?).await
    }
    pub async fn close(&self) {
        self.pool.close().await;
        // A stopped router may still hold clones. None can acquire from
        // this closed pool, so the next instance can safely take the lease.
        self.lease.lock().unwrap().take();
    }
    pub(crate) async fn ping(&self) -> AppResult<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }
}

// Compile the shared transactions against concrete SQLx types. Only
// statements whose syntax or locking differs need a dialect choice.
macro_rules! dialect {
    ($pg:expr, $sqlite:expr $(,)?) => {
        $sqlite
    };
}
type Engine = sqlx::Sqlite;
pub(super) const BEGIN_WRITE: &str = "BEGIN IMMEDIATE";
#[path = "../access.rs"]
mod access;
#[path = "../accounts.rs"]
mod accounts;
#[path = "../cleanup.rs"]
mod cleanup;
mod compaction;
#[path = "../devices.rs"]
mod devices;
mod dump;
mod expire;
#[path = "../files.rs"]
mod files;
#[path = "../requests.rs"]
mod requests;
#[path = "../restore_points.rs"]
mod restore_points;
#[path = "../rulesets.rs"]
mod rulesets;
#[path = "../sent_links.rs"]
mod sent_links;
#[path = "../snapshot.rs"]
mod snapshot;
#[path = "../stats.rs"]
mod stats;
mod sync;
pub(super) use dump::{backup_lock, restore};
#[path = "../backups.rs"]
mod backup_jobs;

#[path = "../download.rs"]
mod download;
use super::receipt;

#[path = "../compact.rs"]
mod compact;
