use std::time::Duration;

use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

use crate::config::Config;
use crate::files::Files;

/// How long a request waits for a free connection. Long enough to ride out
/// bursts, short enough to fail before the reverse proxy times out.
const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(15);

/// Close idle connections so the pool shrinks after a burst.
const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Replace connections after this long, even busy ones.
const MAX_LIFETIME: Duration = Duration::from_secs(30 * 60);

pub async fn connect(config: &Config) -> anyhow::Result<Database> {
    let pool = PgPoolOptions::new()
        .max_connections(config.database_max_connections)
        .acquire_timeout(ACQUIRE_TIMEOUT)
        .idle_timeout(IDLE_TIMEOUT)
        .max_lifetime(MAX_LIFETIME)
        .connect(&config.database_url)
        .await?;
    Ok(pool.into())
}

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

async fn run_migrations(pool: &PgPool) -> anyhow::Result<()> {
    MIGRATOR.run(pool).await?;
    Ok(())
}

/// Backups identify the exact SQLx schema, even when two builds used the same version.
pub fn backup_schema() -> (i64, String) {
    use base64::prelude::*;
    let current = MIGRATOR
        .iter()
        .next_back()
        .expect("missing baseline migration");
    (current.version, BASE64_STANDARD.encode(&current.checksum))
}

// Compile the shared transactions against concrete SQLx types. Only
// statements whose syntax or locking differs need a dialect choice.
macro_rules! dialect {
    ($pg:expr, $sqlite:expr $(,)?) => {
        $pg
    };
}
type Engine = sqlx::Postgres;
const BEGIN_WRITE: &str = "BEGIN";
#[path = "../access.rs"]
mod access;
#[path = "../accounts.rs"]
mod accounts;
#[path = "../backups.rs"]
mod backup_jobs;
mod backups;
pub mod catalog;
#[path = "../cleanup.rs"]
mod cleanup;
mod compaction;
#[path = "../devices.rs"]
mod devices;
pub mod dump;
mod expire;
#[path = "../files.rs"]
mod files;
#[path = "../requests.rs"]
mod requests;
pub mod restore;
#[path = "../restore_points.rs"]
mod restore_points;
#[path = "../rulesets.rs"]
mod rulesets;
pub mod script;
#[path = "../sent_links.rs"]
mod sent_links;
#[path = "../snapshot.rs"]
mod snapshot;
#[path = "../stats.rs"]
mod stats;
pub mod sync;

pub use backups::restore_backup;

#[derive(Clone)]
pub struct Database {
    pool: PgPool,
    files: Files,
}

impl From<PgPool> for Database {
    fn from(pool: PgPool) -> Self {
        Self {
            pool,
            files: Files::default(),
        }
    }
}

impl Database {
    /// Selects where new snapshots and restore points keep their bytes.
    /// Bytes already stored inline stay readable under every provider.
    pub fn with_files(mut self, files: Files) -> Self {
        self.files = files;
        self
    }

    pub async fn migrate(&self) -> anyhow::Result<()> {
        run_migrations(&self.pool).await
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }

    pub(crate) fn pool_usage(&self) -> (u32, usize) {
        (self.pool.size(), self.pool.num_idle())
    }

    pub(crate) async fn ping(&self) -> crate::error::AppResult<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }
}

impl From<sqlx::Error> for crate::error::AppError {
    fn from(err: sqlx::Error) -> Self {
        let missing_row = match &err {
            sqlx::Error::RowNotFound => true,
            sqlx::Error::Database(db) => db.is_foreign_key_violation(),
            _ => false,
        };
        Self::Database {
            source: err.into(),
            missing_row,
        }
    }
}

#[path = "../download.rs"]
mod download;
use super::receipt;

#[path = "../compact.rs"]
mod compact;
