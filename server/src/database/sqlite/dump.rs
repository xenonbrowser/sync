//! VACUUM INTO includes committed WAL frames and excludes deleted pages.
//! Stage on the private database volume, never in the backup directory.
use super::{verify, MIGRATOR};
use crate::{
    backup::{
        files::{self, Kind},
        pipeline,
    },
    config::BackupConfig,
    database::postgres::{
        dump::{AlreadyRunning, Outcome},
        restore::{self, Preview, Report},
        script::{Header, Summary},
    },
};
use anyhow::{ensure, Context};
use chrono::{DateTime, Utc};
use sqlx::{sqlite::SqliteConnectOptions, AssertSqlSafe, Connection, SqliteConnection, SqlitePool};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};

// Parent tables first. Never execute SQL supplied by the backup or copy
// its schema, triggers, or migration history into the running installation.
// `unreferenced_files` comes first so a restore empties it last, after the
// delete triggers have queued the replaced rows' files in it.
pub(super) const TABLES: &[&str] = &[
    "unreferenced_files",
    "users",
    "user_settings",
    "devices",
    "device_credentials",
    "sent_links",
    "sync_operations",
    "sync_cursors",
    "sync_snapshots",
    "sync_objects",
    "sync_stats",
    "history_visit_hours",
    "tombstones",
    "web_sessions",
    "auth_requests",
    "audit_logs",
    "bookmark_restore_points",
    "auth_request_approvals",
    "sync_rulesets",
    "sync_ruleset_assignments",
];
const MAGIC: &[u8] = b"Xenon Sync SQLite 1\n";

struct Scratch(PathBuf);
impl Scratch {
    fn new(pool: &SqlitePool) -> anyhow::Result<Self> {
        let dir = pool
            .connect_options()
            .get_filename()
            .with_file_name(format!(".xenon-{}", uuid::Uuid::new_v4()));
        let mut options = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            options.mode(0o700);
        }
        options.create(&dir)?;
        Ok(Self(dir))
    }
    fn image(&self) -> PathBuf {
        self.0.join("image.db")
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn counts(conn: &mut SqliteConnection) -> anyhow::Result<Vec<(String, i64)>> {
    verify(conn).await?;
    let version: i64 = sqlx::query_scalar("SELECT MAX(version) FROM _sqlx_migrations")
        .fetch_one(&mut *conn)
        .await?;
    ensure!(
        version == MIGRATOR.iter().next_back().unwrap().version,
        "run migrations before backup or restore"
    );
    let mut counts = Vec::new();
    for table in TABLES {
        let count = sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
            .fetch_one(&mut *conn)
            .await?;
        counts.push((table.to_string(), count));
    }
    Ok(counts)
}

async fn inspect(image: &Path) -> anyhow::Result<Vec<(String, i64)>> {
    let mut conn = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(image)
            .read_only(true)
            .pragma("trusted_schema", "OFF"),
    )
    .await?;
    let result = counts(&mut conn).await?;
    conn.close().await?;
    Ok(result)
}

/// A stable lock protects owner publication, stale file cleanup and backup
/// publication. The identity lives in a separate atomically published file.
pub(crate) async fn backup_lock(pool: &SqlitePool, dir: &Path) -> anyhow::Result<File> {
    let id: Vec<u8> = sqlx::query_scalar("SELECT id FROM installation WHERE singleton=1")
        .fetch_one(pool)
        .await?;
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(".xenonsync-sqlite-backup.lock"))?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Err(AlreadyRunning.into()),
        Err(std::fs::TryLockError::Error(error)) => return Err(error.into()),
    }
    files::Format::Sqlite
        .sync_directory(dir)
        .context("SQLite backups require a filesystem that supports directory sync")?;
    let owner = dir.join(".xenonsync-sqlite-owner");
    match File::open(&owner) {
        Ok(file) => {
            let mut stored = Vec::new();
            file.take(17).read_to_end(&mut stored)?;
            ensure!(
                stored == id,
                "BACKUP_DIR belongs to another SQLite installation"
            );
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            ensure!(
                files::Format::Sqlite.list(dir)?.is_empty(),
                "unowned SQLite backups in BACKUP_DIR; use a new directory and restore by explicit path"
            );
            let temp = owner.with_added_extension("partial");
            if let Err(e) = std::fs::remove_file(&temp) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e.into());
                }
            }
            files::Format::Sqlite.write_partial(&temp, &owner, |mut file| {
                file.write_all(&id)?;
                file.sync_all()?;
                Ok(())
            })?;
        }
        Err(e) => return Err(e.into()),
    }
    Ok(lock)
}

pub(super) async fn run(
    pool: &SqlitePool,
    config: &BackupConfig,
    kind: Kind,
    now: DateTime<Utc>,
) -> anyhow::Result<Outcome> {
    let key = config.key()?.to_owned();
    let path = config.dir.join(files::Format::Sqlite.file_name(now, kind));
    // The pool serializes VACUUM but the blocking writer outlives that
    // connection. Hold the directory lock through publication, including
    // when cancellation drops the caller while spawn_blocking continues.
    let lock = backup_lock(pool, &config.dir).await?;
    files::Format::Sqlite.remove_partials(&config.dir)?;
    let scratch = Scratch::new(pool)?;
    let image = scratch.image();
    sqlx::query("VACUUM INTO $1")
        .bind(image.to_str().context("invalid database path")?)
        .execute(pool)
        .await?;
    let counts = inspect(&image).await?;
    tokio::task::spawn_blocking(move || -> anyhow::Result<Outcome> {
        let _lock = lock;
        let _scratch = scratch;
        let partial = path.with_added_extension("partial");
        let size = files::Format::Sqlite.write_partial(&partial, &path, |file| {
            let mut stream = pipeline::seal(file, &key)?;
            stream.write_all(MAGIC)?;
            let version = env!("CARGO_PKG_VERSION").as_bytes();
            stream.write_all(&[u8::try_from(version.len())?])?;
            stream.write_all(version)?;
            stream.write_all(&now.timestamp().to_be_bytes())?;
            std::io::copy(&mut File::open(image)?, &mut stream)?;
            let out = pipeline::finish_seal(stream)?;
            out.sync_all()?;
            let size = out.metadata()?.len();
            // The directory lock serializes all publishers. Never replace
            // a completed copy with the same timestamp.
            match std::fs::symlink_metadata(&path) {
                Ok(_) => return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists).into()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            Ok(size)
        })?;
        Ok(Outcome {
            path,
            size,
            tables: counts.len(),
            rows: counts.iter().map(|(_, n)| *n as u64).sum(),
            migration_version: MIGRATOR.iter().next_back().unwrap().version,
        })
    })
    .await?
}

pub(crate) async fn restore(
    path: &Path,
    config: &BackupConfig,
    file: Option<&str>,
    confirm: impl FnOnce(&Preview) -> anyhow::Result<bool>,
) -> anyhow::Result<Report> {
    let db = super::open(path, false).await?;
    backup_lock(&db.pool, &config.dir).await?;
    let file = restore::resolve_file(files::Format::Sqlite, config, file)?;
    let key = config.key()?.to_owned();
    let source = file.clone();
    let scratch = Scratch::new(&db.pool)?;
    let (scratch, server_version, created_at) =
        tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            let mut stream = pipeline::open_file(&source, &key)?;
            let mut magic = [0; MAGIC.len()];
            stream.read_exact(&mut magic)?;
            ensure!(magic == MAGIC, "not a Xenon Sync SQLite backup");
            let mut length = [0u8];
            stream.read_exact(&mut length)?;
            let mut version = vec![0; length[0] as usize];
            stream.read_exact(&mut version)?;
            let mut timestamp = [0; 8];
            stream.read_exact(&mut timestamp)?;
            let created_at = DateTime::from_timestamp(i64::from_be_bytes(timestamp), 0)
                .context("invalid backup timestamp")?;
            std::io::copy(&mut stream, &mut File::create_new(scratch.image())?)?;
            Ok((scratch, String::from_utf8(version)?, created_at))
        })
        .await??;
    let image = scratch.image();
    let incoming = inspect(&image).await?;
    let schema = MIGRATOR.iter().next_back().unwrap();
    let summary = Summary {
        header: Header {
            format: 1,
            server_version,
            migration_version: schema.version,
            migration_checksum: base64::Engine::encode(
                &base64::prelude::BASE64_STANDARD,
                &schema.checksum,
            ),
            created_at,
        },
        tables: incoming
            .iter()
            .map(|(name, count)| (name.clone(), *count as u64))
            .collect(),
    };
    let current = counts(&mut *db.pool.acquire().await?).await?;
    let safety_backup = if current.iter().any(|(_, n)| *n > 0) {
        ensure!(
            confirm(&Preview {
                file: file.clone(),
                summary: summary.clone(),
                current
            })?,
            "restore cancelled"
        );
        Some(
            run(&db.pool, config, Kind::PreRestore, Utc::now())
                .await?
                .path,
        )
    } else {
        None
    };
    let mut tx = db.pool.begin_with(super::BEGIN_WRITE).await?;
    sqlx::query("ATTACH DATABASE $1 AS saved")
        .bind(image.to_str().context("invalid database path")?)
        .execute(&mut *tx)
        .await?;
    for table in TABLES.iter().rev() {
        sqlx::query(AssertSqlSafe(format!("DELETE FROM main.{table}")))
            .execute(&mut *tx)
            .await?;
    }
    for table in TABLES {
        sqlx::query(AssertSqlSafe(format!(
            "INSERT INTO main.{table} SELECT * FROM saved.{table}"
        )))
        .execute(&mut *tx)
        .await?;
    }
    ensure!(counts(&mut tx).await? == incoming, "incomplete restore");
    // A backup predates later revocations. Never expose the restored
    // grants until the operator has reconciled the independent record.
    // A cursor from the discarded timeline can be numerically in range
    // again after a peer uploads. Bind all future reads to this restore.
    sqlx::query("UPDATE users SET cursor_generation=lower(hex(randomblob(16)))")
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM sync_cursors WHERE device_id IS NOT NULL")
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM web_sessions")
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM auth_requests")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE installation SET recovery_pending=1 WHERE singleton=1")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    super::access::record(
        &db.pool,
        "backup_restored",
        serde_json::json!({"rows":summary.total_rows()}),
    )
    .await;
    db.close().await;
    Ok(Report {
        file,
        summary,
        safety_backup,
        rebuilt_schema: false,
    })
}
