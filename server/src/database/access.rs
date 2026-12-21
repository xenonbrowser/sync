use super::Database;
use crate::auth::model::AuthenticatedUser;
use crate::error::AppResult;
use chrono::{DateTime, Utc};
use uuid::Uuid;

impl Database {
    pub(crate) async fn account_exists(&self, user_id: Uuid) -> AppResult<bool> {
        Ok(
            sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM users WHERE id = $1)")
                .bind(user_id)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub(crate) async fn session_user(
        &self,
        session_hash: &str,
    ) -> AppResult<Option<AuthenticatedUser>> {
        let row = sqlx::query_as::<_, AuthenticatedUser>(
            r#"
            SELECT u.id as user_id, u.email
            FROM web_sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.session_hash = $1
              AND s.revoked_at IS NULL
              AND s.expires_at > $2
            "#,
        )
        .bind(session_hash)
        .bind(chrono::Utc::now())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    pub(crate) async fn active_device(&self, device_id: Uuid, user_id: Uuid) -> AppResult<bool> {
        Ok(sqlx::query_scalar(
            "SELECT revoked_at IS NULL FROM devices WHERE id = $1 AND user_id = $2",
        )
        .bind(device_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .unwrap_or(false))
    }

    pub(crate) async fn save_session(
        &self,
        user_id: Uuid,
        session_hash: &str,
        expires_at: DateTime<Utc>,
        user_agent: Option<String>,
        ip_address: Option<String>,
        verified_password: Option<&str>,
    ) -> AppResult<()> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        if let Some(password_hash) = verified_password {
            super::accounts::hold_verified_password(&mut tx, user_id, password_hash).await?;
        }
        sqlx::query(
            r#"
        INSERT INTO web_sessions (user_id, session_hash, expires_at, user_agent, ip_address)
        VALUES ($1, $2, $3, $4, $5)
        "#,
        )
        .bind(user_id)
        .bind(session_hash)
        .bind(expires_at)
        .bind(user_agent)
        .bind(ip_address)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn revoke_session(&self, session_hash: &str) -> AppResult<()> {
        sqlx::query(
            "UPDATE web_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE session_hash = $1",
        )
        .bind(session_hash)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub(crate) async fn log_event(
        &self,
        user_id: Option<Uuid>,
        device_id: Option<Uuid>,
        event_type: &str,
    ) -> AppResult<()> {
        sqlx::query("INSERT INTO audit_logs (user_id, device_id, event_type) VALUES ($1, $2, $3)")
            .bind(user_id)
            .bind(device_id)
            .bind(event_type)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

/// Records an event that has no user or device (operator actions such as
/// backups), with a small JSON `metadata` object. Takes the pool instead of
/// the app state because the operator commands run without one. Never put
/// secrets in `metadata` (docs/security.md §7).
pub(super) async fn record(
    db: &sqlx::Pool<super::Engine>,
    event_type: &str,
    metadata: serde_json::Value,
) {
    if let Err(e) = sqlx::query("INSERT INTO audit_logs (event_type, metadata) VALUES ($1, $2)")
        .bind(event_type)
        .bind(metadata)
        .execute(db)
        .await
    {
        tracing::error!(error = %e, %event_type, "audit: log write failed");
    }
}
