//! Admission for the large upload routes (`/sync/operations` and the
//! restore-point upload).
//!
//! Each route has a global slot count that caps how many bodies are held in
//! memory at once. A slot is held while its body arrives, so without a
//! per-account limit one account could stall bodies on every slot and block
//! everyone else's uploads. [`UploadGate::receive`] therefore authenticates
//! the device, takes one of the account's `PER_ACCOUNT_UPLOADS` permits, then
//! a global slot, then reads the body with the route's size limit and an idle
//! timeout (`docs/security.md` §6).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::{Body, Bytes, HttpBody};
use axum::extract::{FromRequestParts, Request};
use axum::http::HeaderMap;
use futures::StreamExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::auth::model::AuthenticatedDevice;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

/// Uploads one account may have in flight on one route. Further requests
/// from that account wait for one of these.
const PER_ACCOUNT_UPLOADS: usize = 2;

/// A body that sends nothing for this long ends with `408`, freeing both
/// permits.
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(15);

/// Per-account permit and in-flight count. The entry is removed when the
/// count drops to zero.
type Accounts = Arc<Mutex<HashMap<Uuid, (Arc<Semaphore>, usize)>>>;

pub struct UploadGate {
    slots: Arc<Semaphore>,
    accounts: Accounts,
}

/// An admitted upload. Keep it alive until the request is done: dropping it
/// releases the account permit and the global slot.
pub struct Upload {
    pub device: AuthenticatedDevice,
    pub headers: HeaderMap,
    pub body: Bytes,
    _permits: Permits,
}

struct Permits {
    // Released before the account permit, so a waiter from this account
    // finds the slot free.
    _slot: OwnedSemaphorePermit,
    _account: AccountPermit,
}

/// Counts toward its account's entry from before it waits, so a request
/// dropped while waiting still leaves no entry behind.
struct AccountPermit {
    accounts: Accounts,
    user_id: Uuid,
    permit: Option<OwnedSemaphorePermit>,
}

impl Drop for AccountPermit {
    fn drop(&mut self) {
        self.permit.take();
        let mut accounts = self.accounts.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, in_flight)) = accounts.get_mut(&self.user_id) {
            *in_flight -= 1;
            if *in_flight == 0 {
                accounts.remove(&self.user_id);
            }
        }
    }
}

impl UploadGate {
    pub fn new(slots: usize) -> Self {
        Self {
            slots: Arc::new(Semaphore::new(slots)),
            accounts: Arc::default(),
        }
    }

    /// Authenticates the device, waits for its account's permit and a global
    /// slot, then reads at most `limit` body bytes.
    pub async fn receive(
        &self,
        state: &AppState,
        request: Request,
        limit: usize,
    ) -> AppResult<Upload> {
        let (mut parts, body) = request.into_parts();
        let device = AuthenticatedDevice::from_request_parts(&mut parts, state).await?;
        let (body, permits) = self.admit_and_read(device.user_id, body, limit).await?;
        Ok(Upload {
            device,
            headers: parts.headers,
            body,
            _permits: permits,
        })
    }

    async fn admit_and_read(
        &self,
        user_id: Uuid,
        body: Body,
        limit: usize,
    ) -> AppResult<(Bytes, Permits)> {
        let account = self.account_permit(user_id).await;
        let slot = self
            .slots
            .clone()
            .acquire_owned()
            .await
            .expect("upload slots are never closed");
        let body = read_body(body, limit).await?;
        Ok((
            body,
            Permits {
                _slot: slot,
                _account: account,
            },
        ))
    }

    async fn account_permit(&self, user_id: Uuid) -> AccountPermit {
        let semaphore = {
            let mut accounts = self.accounts.lock().unwrap_or_else(PoisonError::into_inner);
            let (semaphore, in_flight) = accounts
                .entry(user_id)
                .or_insert_with(|| (Arc::new(Semaphore::new(PER_ACCOUNT_UPLOADS)), 0));
            *in_flight += 1;
            semaphore.clone()
        };
        let mut permit = AccountPermit {
            accounts: self.accounts.clone(),
            user_id,
            permit: None,
        };
        permit.permit = Some(
            semaphore
                .acquire_owned()
                .await
                .expect("account upload permits are never closed"),
        );
        permit
    }
}

async fn read_body(body: Body, limit: usize) -> AppResult<Bytes> {
    if body.size_hint().lower() > limit as u64 {
        return Err(AppError::PayloadTooLarge);
    }
    let mut stream = body.into_data_stream();
    let mut buf = Vec::new();
    loop {
        match tokio::time::timeout(BODY_IDLE_TIMEOUT, stream.next()).await {
            Err(_) => return Err(AppError::RequestTimeout),
            Ok(None) => return Ok(buf.into()),
            Ok(Some(Err(e))) => {
                return Err(AppError::Validation(format!(
                    "failed to read request body: {e}"
                )))
            }
            Ok(Some(Ok(chunk))) => {
                if buf.len() + chunk.len() > limit {
                    return Err(AppError::PayloadTooLarge);
                }
                buf.extend_from_slice(&chunk);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use futures::FutureExt;
    use tokio::sync::mpsc;

    /// A body whose chunks the test sends one at a time.
    fn chunked_body() -> (mpsc::Sender<Result<Bytes, std::io::Error>>, Body) {
        let (tx, rx) = mpsc::channel(1);
        let stream = futures::stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|chunk| (chunk, rx))
        });
        (tx, Body::from_stream(stream))
    }

    fn in_flight(gate: &UploadGate) -> usize {
        gate.accounts.lock().unwrap().len()
    }

    #[tokio::test(start_paused = true)]
    async fn idle_body_times_out_and_frees_both_permits() {
        let gate = UploadGate::new(4);
        let (_tx, body) = chunked_body();
        let upload = gate.admit_and_read(Uuid::now_v7(), body, 1024);
        tokio::pin!(upload);

        tokio::select! {
            _ = &mut upload => panic!("ended before the idle timeout"),
            _ = tokio::time::sleep(BODY_IDLE_TIMEOUT - Duration::from_secs(1)) => {}
        }
        assert_eq!(gate.slots.available_permits(), 3);
        assert_eq!(in_flight(&gate), 1);

        assert!(matches!(upload.await, Err(AppError::RequestTimeout)));
        assert_eq!(gate.slots.available_permits(), 4);
        assert_eq!(in_flight(&gate), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn chunks_reset_the_idle_timeout() {
        let gate = UploadGate::new(4);
        let (tx, body) = chunked_body();
        let upload = tokio::spawn(async move {
            gate.admit_and_read(Uuid::now_v7(), body, 1024)
                .await
                .map(|(body, _)| body)
        });
        for chunk in ["{\"a\"", ":", "1}"] {
            tokio::time::sleep(BODY_IDLE_TIMEOUT - Duration::from_secs(1)).await;
            tx.send(Ok(Bytes::from(chunk))).await.unwrap();
        }
        drop(tx);
        assert_eq!(upload.await.unwrap().unwrap(), Bytes::from("{\"a\":1}"));
    }

    #[tokio::test]
    async fn body_over_the_limit_is_refused() {
        let gate = UploadGate::new(4);
        let (tx, body) = chunked_body();
        let upload = gate.admit_and_read(Uuid::now_v7(), body, 4);
        let send = async {
            tx.send(Ok(Bytes::from("abc"))).await.unwrap();
            tx.send(Ok(Bytes::from("de"))).await.unwrap();
        };
        let (result, ()) = tokio::join!(upload, send);
        assert!(matches!(result, Err(AppError::PayloadTooLarge)));
        assert_eq!(in_flight(&gate), 0);
    }

    #[tokio::test]
    async fn a_dropped_waiter_leaves_no_account_entry() {
        let gate = UploadGate::new(4);
        let user = Uuid::now_v7();
        let first = gate.account_permit(user).await;
        let second = gate.account_permit(user).await;

        let mut third = Box::pin(gate.account_permit(user));
        assert!((&mut third).now_or_never().is_none(), "third must wait");
        drop(third);
        drop(first);
        assert_eq!(in_flight(&gate), 1);
        drop(second);
        assert_eq!(in_flight(&gate), 0);
    }
}
