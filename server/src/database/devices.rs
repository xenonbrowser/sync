use super::Database;
use crate::config::Config;
use crate::devices::model::{DevicePublic, IssuedDevice, NewDevice, RefreshCredential};
use crate::error::{AppError, AppResult};
use chrono::{Duration, Utc};
use uuid::Uuid;

/// Inserts a device for `user_id` and issues its first credentials inside
/// `tx`. Shared by `register_device` and an approved login-with-device
/// request (`auth::requests`), which passes the approving device as
/// `enrolled_by`: the new device then shares its approver's enrolment root
/// (docs/encryption.md §9.4). Returns `None`, with nothing written, when the
/// account already has `max_devices_per_account` active devices; the caller
/// rolls back.
pub(super) async fn insert_device(
    config: &Config,
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    user_id: Uuid,
    device: NewDevice,
    enrolled_by: Option<Uuid>,
) -> AppResult<Option<IssuedDevice>> {
    // Count and insert under a per-user advisory lock (tag 2), so concurrent
    // registrations can't exceed the device cap.
    dialect!(
        {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2))")
                .bind(user_id.to_string())
                .execute(&mut **tx)
                .await?;
        },
        {}
    );

    // Only active devices count, so revoking old ones frees up slots.
    let active_device_count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM devices WHERE user_id = $1 AND revoked_at IS NULL",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await?;

    if active_device_count >= config.max_devices_per_account {
        return Ok(None);
    }

    let device_id = sqlx::query_scalar(
        r#"
        INSERT INTO devices
            (user_id, name, browser, browser_version, platform, extension_version,
             enrolled_root_device_id)
        VALUES ($1, $2, $3, $4, $5, $6, (
            SELECT COALESCE(enrolled_root_device_id, id) FROM devices WHERE id = $7
        ))
        RETURNING id
        "#,
    )
    .bind(user_id)
    .bind(device.name)
    .bind(device.browser)
    .bind(device.browser_version)
    .bind(device.platform)
    .bind(device.extension_version)
    .bind(enrolled_by)
    .fetch_one(&mut **tx)
    .await?;

    let issued = save_credentials(config, &mut **tx, device_id, user_id).await?;

    // A new device starts in the account's Default ruleset.
    super::rulesets::assign_to_default(tx, user_id, device_id).await?;

    Ok(Some(issued))
}

async fn save_credentials<'e, E>(
    config: &Config,
    executor: E,
    device_id: Uuid,
    user_id: Uuid,
) -> AppResult<IssuedDevice>
where
    E: sqlx::Executor<'e, Database = super::Engine>,
{
    let (refresh_token, refresh_hash) = crate::crypto::generate_opaque_token();
    let credential_expires_at = Utc::now() + Duration::seconds(config.refresh_token_ttl_secs);

    sqlx::query(
        r#"
        INSERT INTO device_credentials (device_id, credential_hash, expires_at)
        VALUES ($1, $2, $3)
        "#,
    )
    .bind(device_id)
    .bind(refresh_hash)
    .bind(credential_expires_at)
    .execute(executor)
    .await?;

    // Signed last so a slow write does not consume the access token's lifetime.
    crate::auth::tokens::issue_credentials(config, device_id, user_id, refresh_token)
}

impl Database {
    pub(crate) async fn register_device(
        &self,
        user_id: Uuid,
        device: NewDevice,
        config: &Config,
        verified_password: &str,
    ) -> AppResult<Option<IssuedDevice>> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        super::accounts::hold_verified_password(&mut tx, user_id, verified_password).await?;
        let issued = insert_device(config, &mut tx, user_id, device, None).await?;
        if issued.is_some() {
            tx.commit().await?;
        } else {
            tx.rollback().await?;
        }
        Ok(issued)
    }

    pub(crate) async fn credential(&self, hash: &str) -> AppResult<RefreshCredential> {
        let cred = sqlx::query_as::<_, RefreshCredential>(
            r#"
        SELECT dc.id as cred_id, dc.device_id, dc.revoked_at as cred_revoked_at,
               d.user_id, d.revoked_at as device_revoked_at
        FROM device_credentials dc
        JOIN devices d ON d.id = dc.device_id
        WHERE dc.credential_hash = $1
          AND dc.expires_at > $2
        "#,
        )
        .bind(hash)
        .bind(chrono::Utc::now())
        .fetch_optional(&self.pool)
        .await?
        .ok_or(AppError::Unauthorized)?;

        Ok(cred)
    }

    pub(crate) async fn rotate_credential(
        &self,
        cred: RefreshCredential,
        config: &Config,
    ) -> AppResult<IssuedDevice> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;

        // Only update if not already revoked, so two racing refreshes can't
        // both succeed.
        let rotated = sqlx::query(
            r#"
        UPDATE device_credentials
        SET revoked_at = CURRENT_TIMESTAMP, last_used_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING id
        "#,
        )
        .bind(cred.cred_id)
        .fetch_optional(&mut *tx)
        .await?;

        if rotated.is_none() {
            return Err(AppError::Unauthorized);
        }

        let issued = save_credentials(config, &mut *tx, cred.device_id, cred.user_id).await?;
        tx.commit().await?;
        Ok(issued)
    }

    pub(crate) async fn devices(&self, user_id: Uuid) -> AppResult<Vec<DevicePublic>> {
        let devices = sqlx::query_as::<_, DevicePublic>(r#"
        SELECT id, name, browser, browser_version, platform, extension_version, last_seen_at, created_at, revoked_at
        FROM devices
        WHERE user_id = $1
        ORDER BY created_at ASC
        "#)
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(devices)
    }

    pub(crate) async fn rename_device(
        &self,
        user_id: Uuid,
        id: Uuid,
        name: String,
    ) -> AppResult<DevicePublic> {
        let device = sqlx::query_as::<_, DevicePublic>(r#"
        UPDATE devices SET name = $1
        WHERE id = $2 AND user_id = $3
        RETURNING id, name, browser, browser_version, platform, extension_version, last_seen_at, created_at, revoked_at
        "#)
        .bind(name)
        .bind(id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(AppError::NotFound)?;

        Ok(device)
    }

    pub(crate) async fn revoke_device(
        &self,
        user_id: Uuid,
        id: Uuid,
    ) -> AppResult<Option<DevicePublic>> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;

        let device = sqlx::query_as::<_, DevicePublic>(r#"
        UPDATE devices SET revoked_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
        RETURNING id, name, browser, browser_version, platform, extension_version, last_seen_at, created_at, revoked_at
        "#)
        .bind(id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
    ;
        let Some(device) = device else {
            return Ok(None);
        };

        sqlx::query(
            "UPDATE device_credentials SET revoked_at = CURRENT_TIMESTAMP WHERE device_id = $1
             AND revoked_at IS NULL",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
        super::rulesets::unassign_device(&mut *tx, id).await?;
        super::sent_links::delete_for_device(&mut tx, id).await?;

        tx.commit().await?;

        Ok(Some(device))
    }
    /// Updates `last_seen_at`, skipping the write if it's under a minute old.
    /// Sync routes call this on every request, so this avoids many useless
    /// updates. Also covers races and restarts that the in-memory cache misses.
    pub(crate) async fn touch_last_seen(&self, device_id: Uuid) {
        let _ = sqlx::query(
            "UPDATE devices SET last_seen_at = $3 \
         WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < $2)",
        )
        .bind(device_id)
        .bind(Utc::now() - Duration::minutes(1))
        .bind(Utc::now())
        .execute(&self.pool)
        .await;
    }
}
