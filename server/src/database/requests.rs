use super::devices::insert_device;
use super::Database;
use crate::auth::{
    model::{AuthenticatedDevice, LoginAccount, PasswordReset},
    requests::{
        AuthRequestPublic, DeviceApproval, NewRequest, PendingRequest, RequestStatus,
        APPROVERS_NOT_INDEPENDENT, RESET_APPROVER_MIN_AGE,
    },
};
use crate::config::Config;
use crate::devices::model::NewDevice;
use crate::error::{AppError, AppResult};
use uuid::Uuid;

/// The condition under which devices `x` and `y` count as the two approvers
/// of reset request `r`: both active, and either of different enrolment
/// roots or both created at least [`RESET_APPROVER_MIN_AGE`] (bound as `$3`, in
/// seconds) before the request.
macro_rules! independent_approvers {
    () => {
        concat!(
            "x.revoked_at IS NULL AND y.revoked_at IS NULL AND x.id <> y.id AND (
                COALESCE(x.enrolled_root_device_id, x.id)
                    <> COALESCE(y.enrolled_root_device_id, y.id)
                OR (",
            dialect!(
                "extract(epoch FROM r.created_at - x.created_at) >= $3
                 AND extract(epoch FROM r.created_at - y.created_at) >= $3",
                "(julianday(r.created_at) - julianday(x.created_at)) * 86400 >= $3
                 AND (julianday(r.created_at) - julianday(y.created_at)) * 86400 >= $3"
            ),
            "))"
        )
    };
}

fn reset_approver_min_age_secs() -> i64 {
    RESET_APPROVER_MIN_AGE.as_secs() as i64
}

async fn consume(
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    id: Uuid,
) -> AppResult<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "UPDATE auth_requests SET consumed_at=CURRENT_TIMESTAMP WHERE id=$1 AND
         status='approved' AND consumed_at IS NULL AND expires_at > $2 RETURNING user_id",
    )
    .bind(id)
    .bind(chrono::Utc::now())
    .fetch_optional(&mut **tx)
    .await?)
}

impl Database {
    pub(crate) async fn request_approval(
        &self,
        email: &str,
        req: NewRequest,
    ) -> AppResult<Option<Uuid>> {
        let user_id = self.account_id(email).await?;
        let NewRequest {
            id,
            kind,
            secret_hash,
            public_key,
            device_name,
            ip,
            user_agent,
            expires_at,
        } = req;
        let Some(user_id) = user_id else {
            // The same statement and audit write as a real request, but selecting
            // from no user, so nothing is stored and the timing doesn't reveal
            // whether the email exists.
            sqlx::query(
                r#"
            INSERT INTO auth_requests
                (id, user_id, kind, secret_hash, public_key, device_name, request_ip, user_agent, expires_at)
            SELECT $1, id, $2, $3, $4, $5, $6, $7, $8 FROM users WHERE FALSE
            "#,
            )
            .bind(id)
            .bind(kind)
            .bind(&secret_hash)
            .bind(&public_key)
            .bind(&device_name)
            .bind(ip)
            .bind(&user_agent)
            .bind(expires_at)
            .execute(&self.pool)
            .await?;
            return Ok(None);
        };
        sqlx::query(r#"
        INSERT INTO auth_requests
            (id, user_id, kind, secret_hash, public_key, device_name, request_ip, user_agent, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        "#)
        .bind(id)
        .bind(user_id)
        .bind(kind)
        .bind(secret_hash)
        .bind(public_key)
        .bind(device_name)
        .bind(ip)
        .bind(user_agent)
        .bind(expires_at)
        .execute(&self.pool)
        .await?;

        Ok(Some(user_id))
    }

    pub(crate) async fn request_status(&self, id: Uuid) -> AppResult<Option<RequestStatus>> {
        let row = sqlx::query_as::<_, RequestStatus>(
            "SELECT kind, secret_hash, status, expires_at, consumed_at FROM auth_requests WHERE
             id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row)
    }

    pub(crate) async fn claim_web_login(&self, id: Uuid) -> AppResult<Option<LoginAccount>> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        let claimed = sqlx::query_as::<_, LoginAccount>(
            "SELECT u.id, u.email, u.wrapped_account_key, u.kdf_salt, u.kdf_params,
             u.account_key_version FROM users u WHERE id = $1",
        )
        .bind(consume(&mut tx, id).await?)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(claimed)
    }

    pub(crate) async fn reset_approval(
        &self,
        id: Uuid,
    ) -> AppResult<Option<(Option<String>, Option<String>)>> {
        let row = sqlx::query_as::<_, (Option<String>, Option<String>)>(
            r#"
        SELECT encrypted_account_key, approver_public_key FROM auth_requests
        WHERE id = $1 AND kind = 'reset' AND status = 'approved'
          AND consumed_at IS NULL AND expires_at > $2
        "#,
        )
        .bind(id)
        .bind(chrono::Utc::now())
        .fetch_optional(&self.pool)
        .await?;

        Ok(row)
    }

    pub(crate) async fn claim_device_login(
        &self,
        id: Uuid,
        config: &Config,
        new_device: impl FnOnce(String) -> NewDevice,
    ) -> AppResult<Option<DeviceApproval>> {
        // Claiming the approval and registering the device share a transaction,
        // so an account at its device cap keeps the approval collectable once a
        // device is revoked.
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;

        let Some(user_id) = consume(&mut tx, id).await? else {
            return Ok(None);
        };
        let (name, encrypted, approver, account_key_version, enrolled_by) = sqlx::query_as::<
            _,
            (
                Option<String>,
                Option<String>,
                Option<String>,
                i32,
                Option<Uuid>,
            ),
        >(
            "SELECT
             r.device_name,r.encrypted_account_key,r.approver_public_key,u.account_key_version,
             r.responded_by_device_id
             FROM auth_requests r JOIN users u ON u.id=r.user_id WHERE r.id=$1",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        let (Some(device_name), Some(encrypted_account_key), Some(approver_public_key)) =
            (name, encrypted, approver)
        else {
            return Err(AppError::Internal(anyhow::anyhow!(
                "approved device request {id} is missing its key material"
            )));
        };
        let issued = insert_device(
            config,
            &mut tx,
            user_id,
            new_device(device_name),
            enrolled_by,
        )
        .await?;
        if issued.is_some() {
            tx.commit().await?;
        } else {
            tx.rollback().await?;
        }

        Ok(Some(DeviceApproval {
            user_id,
            issued,
            encrypted_account_key,
            approver_public_key,
            account_key_version,
        }))
    }

    pub(crate) async fn pending_requests(
        &self,
        device: &AuthenticatedDevice,
    ) -> AppResult<Vec<AuthRequestPublic>> {
        let requests = sqlx::query_as::<_, AuthRequestPublic>(r#"
        SELECT r.id, r.kind, r.public_key, r.device_name, r.request_ip, r.user_agent,
               r.created_at, r.expires_at,
               (SELECT count(*) FROM auth_request_approvals a WHERE a.request_id = r.id) AS approvals
        FROM auth_requests r
        WHERE r.user_id = $1 AND r.status = 'pending' AND r.expires_at > $3
          AND NOT EXISTS (
              SELECT 1 FROM auth_request_approvals a
              WHERE a.request_id = r.id AND a.device_id = $2
          )
        ORDER BY r.created_at DESC
        "#)
        .bind(device.user_id)
        .bind(device.device_id)
        .bind(chrono::Utc::now())
        .fetch_all(&self.pool)
        .await?;

        Ok(requests)
    }

    pub(crate) async fn pending_request(
        &self,
        user_id: Uuid,
        id: Uuid,
    ) -> AppResult<PendingRequest> {
        let request = sqlx::query_as(
            "SELECT r.kind, r.public_key, u.approval_public_key
             FROM auth_requests r JOIN users u ON u.id = r.user_id
             WHERE r.id = $1 AND r.user_id = $2 AND r.status = 'pending' AND r.expires_at > $3",
        )
        .bind(id)
        .bind(user_id)
        .bind(chrono::Utc::now())
        .fetch_optional(&self.pool)
        .await?
        .ok_or(AppError::NotFound)?;

        Ok(request)
    }

    pub(crate) async fn respond(
        &self,
        device: &AuthenticatedDevice,
        id: Uuid,
        status: &str,
        encrypted_account_key: Option<String>,
        approver_public_key: Option<String>,
    ) -> AppResult<()> {
        let updated = sqlx::query(
            r#"
        UPDATE auth_requests
        SET status = $1, responded_by_device_id = $2, responded_at = CURRENT_TIMESTAMP,
            encrypted_account_key = $3, approver_public_key = $4
        WHERE id = $5 AND user_id = $6 AND status = 'pending' AND expires_at > $7
        "#,
        )
        .bind(status)
        .bind(device.device_id)
        .bind(encrypted_account_key)
        .bind(approver_public_key)
        .bind(id)
        .bind(device.user_id)
        .bind(chrono::Utc::now())
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 0 {
            // Answered by another device, or expired, since the lookup above.
            return Err(AppError::NotFound);
        }

        Ok(())
    }

    pub(crate) async fn approve_reset(
        &self,
        device: &AuthenticatedDevice,
        id: Uuid,
        material: impl FnOnce(bool) -> AppResult<Option<(String, String)>>,
    ) -> AppResult<bool> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;

        let locked = sqlx::query_scalar::<_, Uuid>(dialect!(
            r#"
        SELECT id FROM auth_requests
        WHERE id = $1 AND user_id = $2 AND kind = 'reset' AND status = 'pending'
          AND expires_at > $3
        FOR UPDATE
        "#,
            r#"
        SELECT id FROM auth_requests
        WHERE id = $1 AND user_id = $2 AND kind = 'reset' AND status = 'pending'
          AND expires_at > $3
        "#
        ))
        .bind(id)
        .bind(device.user_id)
        .bind(chrono::Utc::now())
        .fetch_optional(&mut *tx)
        .await?;
        if locked.is_none() {
            return Err(AppError::NotFound);
        }

        let approvers = sqlx::query_scalar::<_, Uuid>(
            "SELECT device_id FROM auth_request_approvals WHERE request_id = $1",
        )
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
        if approvers.contains(&device.device_id) {
            return Err(AppError::Conflict("already_approved".into()));
        }
        if !approvers.is_empty() {
            let independent = sqlx::query_scalar::<_, bool>(concat!(
                "SELECT EXISTS (
                    SELECT 1 FROM auth_requests r
                    JOIN auth_request_approvals a ON a.request_id = r.id
                    JOIN devices x ON x.id = a.device_id
                    JOIN devices y ON y.id = $2
                    WHERE r.id = $1 AND ",
                independent_approvers!(),
                ")"
            ))
            .bind(id)
            .bind(device.device_id)
            .bind(reset_approver_min_age_secs())
            .fetch_one(&mut *tx)
            .await?;
            if !independent {
                return Err(AppError::Conflict(APPROVERS_NOT_INDEPENDENT.into()));
            }
        }

        let keys = material(approvers.is_empty())?;
        sqlx::query("INSERT INTO auth_request_approvals (request_id, device_id) VALUES ($1, $2)")
            .bind(id)
            .bind(device.device_id)
            .execute(&mut *tx)
            .await?;
        let Some((encrypted_account_key, approver_public_key)) = keys else {
            tx.commit().await?;
            return Ok(true);
        };
        sqlx::query(
            r#"
        UPDATE auth_requests
        SET status = 'approved', responded_by_device_id = $1, responded_at = CURRENT_TIMESTAMP,
            encrypted_account_key = $2, approver_public_key = $3
        WHERE id = $4
        "#,
        )
        .bind(device.device_id)
        .bind(encrypted_account_key)
        .bind(approver_public_key)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(false)
    }

    pub(crate) async fn reset_secret_hash(&self, id: Uuid) -> AppResult<Option<String>> {
        let secret_hash = sqlx::query_scalar::<_, String>(
            "SELECT secret_hash FROM auth_requests WHERE id = $1 AND kind = 'reset'",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(secret_hash)
    }

    pub(crate) async fn complete_reset(
        &self,
        id: Uuid,
        reset: PasswordReset,
    ) -> AppResult<(Uuid, Vec<String>)> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;

        // The single claim: approved, unconsumed, unexpired and two approving
        // devices that still count together, all checked in the statement
        // that consumes it.
        let user_id = sqlx::query_scalar::<_, Uuid>(concat!(
            "UPDATE auth_requests AS r SET consumed_at = CURRENT_TIMESTAMP
             WHERE r.id = $1 AND r.kind = 'reset' AND r.status = 'approved'
               AND r.consumed_at IS NULL AND r.expires_at > $2
               AND EXISTS (
                   SELECT 1 FROM auth_request_approvals a
                   JOIN auth_request_approvals b ON b.request_id = a.request_id
                   JOIN devices x ON x.id = a.device_id
                   JOIN devices y ON y.id = b.device_id
                   WHERE a.request_id = r.id AND ",
            independent_approvers!(),
            ")
             RETURNING user_id"
        ))
        .bind(id)
        .bind(chrono::Utc::now())
        .bind(reset_approver_min_age_secs())
        .fetch_optional(&mut *tx)
        .await?;
        let Some(user_id) = user_id else {
            return Err(AppError::Unauthorized);
        };

        let revoked_sessions =
            super::accounts::replace_password(&mut tx, user_id, reset, None).await?;
        tx.commit().await?;

        Ok((user_id, revoked_sessions))
    }
}
