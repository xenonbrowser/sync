use super::Database;
use crate::error::{AppError, AppResult};
use crate::notifications::SentLink;
use chrono::{Duration, Utc};
use uuid::Uuid;

/// How long a link waits for its device (docs/protocol.md §12.5).
const RETENTION_DAYS: i64 = 7;
/// Links that may wait for one device. The next one is refused, so none is
/// lost silently.
const MAX_WAITING: i64 = 50;

/// Deletes everything sent to or by a revoked device.
pub(super) async fn delete_for_device(
    conn: &mut <super::Engine as sqlx::Database>::Connection,
    device_id: Uuid,
) -> AppResult<()> {
    sqlx::query("DELETE FROM sent_links WHERE target_device_id = $1 OR sender_device_id = $1")
        .bind(device_id)
        .execute(conn)
        .await?;
    Ok(())
}

impl Database {
    /// Keeps a link until its device acknowledges it. Repeating an id the
    /// device already has waiting changes nothing.
    pub(crate) async fn save_sent_link(&self, target: Uuid, link: &SentLink) -> AppResult<()> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        let now = Utc::now();
        // ponytail: concurrent PostgreSQL senders can pass the cap by a few links.
        let waiting: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sent_links
             WHERE target_device_id = $1 AND id <> $2 AND expires_at > $3",
        )
        .bind(target)
        .bind(link.id)
        .bind(now)
        .fetch_one(&mut *tx)
        .await?;
        if waiting >= MAX_WAITING {
            return Err(AppError::Conflict("inbox_full".into()));
        }
        sqlx::query(
            "INSERT INTO sent_links (target_device_id, id, sender_device_id, envelope, expires_at)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        )
        .bind(target)
        .bind(link.id)
        .bind(link.from_device_id)
        .bind(&link.envelope)
        .bind(now + Duration::days(RETENTION_DAYS))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// What waits for a device, oldest first.
    pub(crate) async fn sent_links(&self, target: Uuid) -> AppResult<Vec<SentLink>> {
        Ok(sqlx::query_as(
            "SELECT l.id, l.sender_device_id AS from_device_id, l.envelope
             FROM sent_links l
             JOIN devices d ON d.id = l.sender_device_id AND d.revoked_at IS NULL
             WHERE l.target_device_id = $1 AND l.expires_at > $2
             ORDER BY l.created_at, l.id",
        )
        .bind(target)
        .bind(Utc::now())
        .fetch_all(&self.pool)
        .await?)
    }

    pub(crate) async fn delete_sent_link(&self, target: Uuid, id: Uuid) -> AppResult<()> {
        sqlx::query("DELETE FROM sent_links WHERE target_device_id = $1 AND id = $2")
            .bind(target)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}
