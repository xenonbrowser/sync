use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::HeaderMap;
use axum::response::IntoResponse;
use chrono::Utc;
use dashmap::DashMap;
use futures::{Sink, SinkExt};
use serde::Serialize;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::auth::extractors::{cached_device_active, write_device_revocation_cache_entry};
use crate::error::AppError;
use crate::middleware::client_ip::{client_ip, rate_limit_ip_key};
use crate::middleware::rate_limit::{
    enforce, enforce_with_retry_after, WEBSOCKET_CONNECT_LIMIT, WEBSOCKET_HANDSHAKE_LIMIT,
};
use crate::notifications::{Delivery, Notifications, SentLink};
use crate::state::AppState;

struct Connection {
    id: u64,
    device_id: Uuid,
    expires_at: i64,
    sender: mpsc::Sender<String>,
}

impl Connection {
    fn active(&self) -> bool {
        !self.sender.is_closed() && self.expires_at > Utc::now().timestamp()
    }
}

/// Connected websocket senders per user, used to push "changes_available".
/// Websocket is only a hint (docs/protocol.md §12); clients still poll.
/// So channels are bounded and a full channel just drops the message.
pub struct ConnectionRegistry {
    connections: DashMap<Uuid, Vec<Connection>>,
    next_id: AtomicU64,
}

impl ConnectionRegistry {
    pub fn new() -> Self {
        Self {
            connections: DashMap::new(),
            next_id: AtomicU64::new(0),
        }
    }

    /// `expires_at` is the device token expiry in Unix seconds.
    /// Returns a connection id. Pass it to `unregister` when the socket closes.
    pub fn register(
        &self,
        user_id: Uuid,
        device_id: Uuid,
        expires_at: i64,
        sender: mpsc::Sender<String>,
    ) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut entry = self.connections.entry(user_id).or_default();
        // Drop any old connection for this device first. Dropping its
        // sender makes the old task exit and unregister itself.
        // Other devices of the same user are not touched.
        entry.retain(|c| c.device_id != device_id);
        entry.push(Connection {
            id,
            device_id,
            expires_at,
            sender,
        });
        id
    }

    /// Removes connection `id`, and the user's entry once it's empty.
    /// Called on every exit from `handle_socket`, including ping timeouts.
    pub fn unregister(&self, user_id: Uuid, id: u64) {
        self.remove_connections(user_id, |c| c.id == id);
    }

    /// Removes the user's connections matching `matches`, and the user's
    /// entry once it's empty.
    fn remove_connections(&self, user_id: Uuid, matches: impl Fn(&Connection) -> bool) {
        if let Some(mut entry) = self.connections.get_mut(&user_id) {
            entry.retain(|c| !matches(c));
            let now_empty = entry.is_empty();
            drop(entry);
            if now_empty {
                // A fast reconnect may have added a new connection since we
                // dropped the guard. `remove_if` only removes if still empty.
                self.connections.remove_if(&user_id, |_, v| v.is_empty());
            }
        }
    }

    fn broadcast(&self, user_id: Uuid, matches: impl Fn(Uuid) -> bool, frame: impl Serialize) {
        if let Some(conns) = self.connections.get(&user_id) {
            let msg = serde_json::to_string(&frame).expect("serializable notification");
            for conn in conns.iter().filter(|c| matches(c.device_id) && c.active()) {
                // A full channel may lose a hint. Never block another device.
                let _ = conn.sender.try_send(msg.clone());
            }
        }
    }

    fn send_to_device(&self, user_id: Uuid, device_id: Uuid, msg: String) -> bool {
        self.connections.get(&user_id).is_some_and(|conns| {
            conns
                .iter()
                .find(|c| c.device_id == device_id)
                .is_some_and(|c| c.active() && c.sender.try_send(msg).is_ok())
        })
    }
}

impl Notifications for ConnectionRegistry {
    fn disconnect_device(&self, user_id: Uuid, device_id: Uuid) {
        self.remove_connections(user_id, |c| c.device_id == device_id);
    }

    fn notify_changes(&self, user_id: Uuid, cursor: i64, exclude_device_id: Option<Uuid>) {
        self.broadcast(
            user_id,
            |id| Some(id) != exclude_device_id,
            ChangesAvailable {
                r#type: "changes_available",
                cursor,
            },
        );
    }

    fn send_tab(&self, user_id: Uuid, target: Uuid, link: &SentLink) -> Delivery {
        if self.send_to_device(user_id, target, link.frame()) {
            Delivery::Delivered
        } else {
            Delivery::Unavailable
        }
    }

    fn online_device_ids(&self, user_id: Uuid) -> Vec<Uuid> {
        self.connections
            .get(&user_id)
            .map(|conns| {
                conns
                    .iter()
                    .filter(|c| c.active())
                    .map(|c| c.device_id)
                    .collect()
            })
            .unwrap_or_default()
    }

    fn notify_ruleset_changed(&self, user_id: Uuid, device_ids: &[Uuid]) {
        let targets: std::collections::HashSet<_> = device_ids.iter().collect();
        self.broadcast(
            user_id,
            |id| targets.contains(&id),
            serde_json::json!({"type": "ruleset_changed"}),
        );
    }

    fn notify_auth_request(&self, user_id: Uuid) {
        self.broadcast(
            user_id,
            |_| true,
            serde_json::json!({"type": "auth_request"}),
        );
    }
}

impl Default for ConnectionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Serialize)]
struct ChangesAvailable {
    r#type: &'static str,
    cursor: i64,
}

/// Websocket upgrade handler. The client authenticates with its first text
/// frame (a device access token), not the URL, so tokens stay out of logs
/// (docs/protocol.md §12, docs/security.md §1.3).
///
/// Two rate limits:
/// - Here, per IP, before the upgrade (no device known yet). Limits raw
///   connection attempts with a plain 429.
/// - In `handle_socket`, per device, after auth. Limits reconnect storms.
pub async fn ws_handler(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<impl IntoResponse, AppError> {
    let ip = client_ip(&headers, addr, state.config.trusted_proxy_hops);
    enforce(
        &state.rate_limiter,
        WEBSOCKET_HANDSHAKE_LIMIT,
        &rate_limit_ip_key(ip),
    )?;

    // Clients only send the auth frame and pongs, so cap frame sizes well
    // below tungstenite's defaults (64 MiB) to reject big frames early.
    let ws = ws.max_message_size(64 * 1024).max_frame_size(16 * 1024);

    Ok(ws.on_upgrade(move |socket| handle_socket(socket, state)))
}

/// Checks if the device is active, using `device_revocation_cache` first
/// and the DB on a miss (same as `AuthenticatedDevice`). Used at connect
/// time and on every ping.
///
/// Returns `None` if the DB query failed, which is not the same as
/// `Some(false)` (revoked). On `None` the cache is left alone, so a DB blip
/// doesn't lock the device out of HTTP too.
async fn device_active_status(state: &AppState, device_id: Uuid, user_id: Uuid) -> Option<bool> {
    if let Some(active) = cached_device_active(&state.device_revocation_cache, device_id) {
        return Some(active);
    }

    // Taken before the DB query so a racing revocation always wins.
    let read_started_at = Instant::now();

    match state.db.active_device(device_id, user_id).await {
        Ok(active) => {
            write_device_revocation_cache_entry(
                &state.device_revocation_cache,
                device_id,
                read_started_at,
                active,
            );
            Some(active)
        }
        // Don't touch the cache on a DB error; see the doc comment.
        Err(_) => None,
    }
}

/// Connect-time check. A DB error rejects the connection but leaves the
/// cache alone.
async fn device_is_active(state: &AppState, device_id: Uuid, user_id: Uuid) -> bool {
    device_active_status(state, device_id, user_id)
        .await
        .unwrap_or(false)
}

/// `socket.send` with a timeout. A client that stops reading could
/// otherwise block this task forever. A timeout is treated like a send error.
async fn send_with_timeout(
    socket: &mut WebSocket,
    msg: Message,
    timeout: Duration,
) -> Result<(), ()> {
    match tokio::time::timeout(timeout, socket.send(msg)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) | Err(_) => Err(()),
    }
}

/// The final status and close share one deadline. If either write stalls,
/// drop the socket so the task can unregister without another write.
async fn close_socket(
    socket: &mut (impl Sink<Message> + Unpin),
    timeout: Duration,
    status: Option<serde_json::Value>,
) {
    let _ = tokio::time::timeout(timeout, async {
        if let Some(frame) = status {
            socket.send(Message::Text(frame.to_string().into())).await?;
        }
        socket.send(Message::Close(None)).await
    })
    .await;
}

async fn send_session_expired(socket: &mut (impl Sink<Message> + Unpin), timeout: Duration) {
    close_socket(
        socket,
        timeout,
        Some(serde_json::json!({"type": "session_expired"})),
    )
    .await;
}

// Dropping the last sender closes a replaced or revoked subscription,
// but recv alone would still drain its buffered frames to the old socket.
async fn next_live_frame(rx: &mut mpsc::Receiver<String>) -> Option<String> {
    rx.recv().await.filter(|_| !rx.is_closed())
}

async fn handle_socket(mut socket: WebSocket, state: AppState) {
    let send_timeout = Duration::from_secs(state.config.websocket_send_timeout_secs);

    // Require the first frame to be an auth message within a short deadline.
    let auth_result = tokio::time::timeout(std::time::Duration::from_secs(10), socket.recv()).await;

    let Ok(Some(Ok(Message::Text(token)))) = auth_result else {
        close_socket(&mut socket, send_timeout, None).await;
        return;
    };

    let claims = match crate::auth::tokens::verify_device_access_token(
        &state.config.jwt_signing_key,
        token.trim(),
    ) {
        Ok(c) => c,
        Err(_) => {
            close_socket(
                &mut socket,
                send_timeout,
                Some(serde_json::json!({"type": "auth_error"})),
            )
            .await;
            return;
        }
    };

    // Rate limit before touching the DB, so reconnect storms don't use up
    // pool connections.
    if let Err(retry_after) = enforce_with_retry_after(
        &state.rate_limiter,
        WEBSOCKET_CONNECT_LIMIT,
        &claims.sub.to_string(),
    ) {
        // Tell the client when to retry, so it doesn't reconnect in a loop.
        close_socket(
            &mut socket,
            send_timeout,
            Some(serde_json::json!({
                "type": "rate_limited",
                "retryAfterMs": retry_after.as_millis() as u64,
            })),
        )
        .await;
        return;
    }

    // Make sure the device isn't revoked (cache first, like HTTP auth).
    if !device_is_active(&state, claims.sub, claims.user_id).await {
        close_socket(&mut socket, send_timeout, None).await;
        return;
    }

    // A slow consumer loses hints and reports unavailable for live tabs.
    let (tx, mut rx) = mpsc::channel::<String>(32);
    let conn_id = state
        .ws_registry
        .register(claims.user_id, claims.sub, claims.exp, tx);

    // A revocation may have completed between the initial lookup and registration.
    if cached_device_active(&state.device_revocation_cache, claims.sub) == Some(false) {
        state.ws_registry.unregister(claims.user_id, conn_id);
        close_socket(&mut socket, send_timeout, None).await;
        return;
    }

    // Read after registering, so a link sent meanwhile is in here, in the
    // channel, or both. Receivers drop the second copy.
    let waiting = match state.db.sent_links(claims.sub).await {
        Ok(links) => links,
        Err(e) => {
            // They stay stored for the next connection.
            tracing::error!(error = %e, "websocket: could not load waiting links");
            Vec::new()
        }
    };
    let connected = serde_json::json!({"type": "connected"}).to_string();
    for frame in std::iter::once(connected).chain(waiting.iter().map(SentLink::frame)) {
        // Closed: this device was replaced or revoked meanwhile.
        if rx.is_closed()
            || send_with_timeout(&mut socket, Message::Text(frame.into()), send_timeout)
                .await
                .is_err()
        {
            break;
        }
    }

    // Heartbeat, so clients that vanish without closing (sleep, NAT drop)
    // are detected and cleaned up.
    let mut ping_interval = tokio::time::interval(Duration::from_secs(
        state.config.websocket_ping_interval_secs,
    ));
    ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Start at now, so the first tick doesn't close a fresh connection.
    let mut last_pong = Instant::now();
    // Allow a couple of missed pongs before closing.
    let pong_timeout = Duration::from_secs(90);

    loop {
        tokio::select! {
            outgoing = next_live_frame(&mut rx) => {
                match outgoing {
                    Some(_) if claims.exp <= Utc::now().timestamp() => {
                        send_session_expired(&mut socket, send_timeout).await;
                        break;
                    }
                    Some(msg) => {
                        if send_with_timeout(&mut socket, Message::Text(msg.into()), send_timeout)
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    None => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    Some(Ok(Message::Pong(_))) => { last_pong = Instant::now(); }
                    Some(Ok(Message::Text(_))) | Some(Ok(Message::Binary(_))) => {
                        // Clients shouldn't send data after auth. Close the
                        // connection.
                        close_socket(&mut socket, send_timeout, None).await;
                        break;
                    }
                    Some(Ok(Message::Ping(_))) => {} // axum answers Pings automatically
                }
            }
            _ = ping_interval.tick() => {
                if last_pong.elapsed() > pong_timeout {
                    break;
                }
                // Retire idle sockets too, even without outgoing traffic.
                let token_expired = claims.exp <= Utc::now().timestamp();
                // `None` means the DB query failed, not that the device is
                // revoked. Keep the socket and try again next tick.
                let revoked = match device_active_status(&state, claims.sub, claims.user_id).await
                {
                    Some(active) => !active,
                    None => false,
                };
                if token_expired || revoked {
                    send_session_expired(&mut socket, send_timeout).await;
                    break;
                }
                if send_with_timeout(&mut socket, Message::Ping(Bytes::new()), send_timeout)
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    }

    // Every exit from the loop ends here, so this is where we unregister.
    state.ws_registry.unregister(claims.user_id, conn_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stalled_expiry_does_not_attempt_another_write() {
        use std::pin::Pin;
        use std::task::{Context, Poll};

        // The peer stops reading during the first flush. Record any further
        // frame before returning an error so a regression cannot hang the test.
        struct Stalled(Vec<Message>);
        impl Sink<Message> for Stalled {
            type Error = ();

            fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), ()>> {
                Poll::Ready(Ok(()))
            }

            fn start_send(mut self: Pin<&mut Self>, frame: Message) -> Result<(), ()> {
                self.0.push(frame);
                Ok(())
            }

            fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), ()>> {
                if self.0.len() == 1 {
                    Poll::Pending
                } else {
                    Poll::Ready(Err(()))
                }
            }

            fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), ()>> {
                self.poll_flush(cx)
            }
        }
        let mut socket = Stalled(Vec::new());
        send_session_expired(&mut socket, Duration::ZERO).await;
        assert_eq!(
            socket.0,
            [Message::Text(r#"{"type":"session_expired"}"#.into())]
        );
    }

    // Like `revoke_device`: the connection is removed and its channel
    // closes, which is what makes `handle_socket` exit.
    #[tokio::test]
    async fn disconnect_device_drops_sender_and_prunes_registry() {
        let registry = ConnectionRegistry::new();
        let user_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();
        let other_device_id = Uuid::new_v4();

        let (tx, mut rx) = mpsc::channel::<String>(32);
        registry.register(user_id, device_id, i64::MAX, tx);

        let (other_tx, mut other_rx) = mpsc::channel::<String>(32);
        registry.register(user_id, other_device_id, i64::MAX, other_tx);

        registry.disconnect_device(user_id, device_id);

        // The channel closed, so `handle_socket` would exit.
        assert_eq!(rx.recv().await, None);

        // The user's other device is untouched.
        registry.notify_changes(user_id, 1, None);
        assert_eq!(
            other_rx.recv().await.as_deref(),
            Some(r#"{"type":"changes_available","cursor":1}"#)
        );

        // The registry no longer lists the revoked device.
        let conns = registry.connections.get(&user_id).unwrap();
        assert!(conns.iter().all(|c| c.device_id != device_id));
    }

    // A reconnect for the same device must replace the old connection.
    #[tokio::test]
    async fn register_evicts_stale_connection_for_same_device() {
        let registry = ConnectionRegistry::new();
        let user_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();
        let other_device_id = Uuid::new_v4();

        let (tx, mut rx) = mpsc::channel::<String>(32);
        registry.register(user_id, device_id, i64::MAX, tx);

        let (other_tx, mut other_rx) = mpsc::channel::<String>(32);
        registry.register(user_id, other_device_id, i64::MAX, other_tx);

        assert!(registry.send_to_device(user_id, device_id, "queued tab".into()));
        let (new_tx, mut new_rx) = mpsc::channel::<String>(32);
        registry.register(user_id, device_id, i64::MAX, new_tx);

        // Neither the old socket nor its replacement gets the buffered tab.
        assert_eq!(next_live_frame(&mut rx).await, None);

        // Only the new connection gets notifications.
        registry.notify_changes(user_id, 1, None);
        assert_eq!(
            next_live_frame(&mut new_rx).await.as_deref(),
            Some(r#"{"type":"changes_available","cursor":1}"#)
        );

        // The user's other device is untouched.
        assert_eq!(
            other_rx.recv().await.as_deref(),
            Some(r#"{"type":"changes_available","cursor":1}"#)
        );
    }

    #[tokio::test]
    async fn disconnect_device_is_a_no_op_for_unknown_user_or_device() {
        let registry = ConnectionRegistry::new();
        let user_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();

        let (tx, mut rx) = mpsc::channel::<String>(32);
        registry.register(user_id, device_id, i64::MAX, tx);

        // Different user entirely — must not touch anything.
        registry.disconnect_device(Uuid::new_v4(), device_id);
        // Same user, unrelated device id — must not touch anything either.
        registry.disconnect_device(user_id, Uuid::new_v4());

        registry.notify_changes(user_id, 7, None);
        assert_eq!(
            rx.recv().await.as_deref(),
            Some(r#"{"type":"changes_available","cursor":7}"#)
        );
    }

    #[test]
    fn expired_subscription_is_unavailable_before_heartbeat() {
        let registry = ConnectionRegistry::new();
        let user = Uuid::new_v4();
        let device = Uuid::new_v4();
        let (tx, mut rx) = mpsc::channel(4);
        registry.register(user, device, 0, tx);
        assert!(!registry.send_to_device(user, device, "tab".into()));
        registry.notify_changes(user, 1, None);
        registry.notify_auth_request(user);
        registry.notify_ruleset_changed(user, &[device]);
        assert!(rx.try_recv().is_err());
        assert!(registry.online_device_ids(user).is_empty());
    }

    // Goes to the target only; absent devices and full channels return false.
    #[tokio::test]
    async fn send_to_device_reaches_only_the_target() {
        let registry = ConnectionRegistry::new();
        let user_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();
        let other_device_id = Uuid::new_v4();

        let (tx, mut rx) = mpsc::channel::<String>(32);
        registry.register(user_id, device_id, i64::MAX, tx);
        let (other_tx, mut other_rx) = mpsc::channel::<String>(32);
        registry.register(user_id, other_device_id, i64::MAX, other_tx);

        assert!(registry.send_to_device(user_id, device_id, "hello".into()));
        assert_eq!(rx.recv().await.as_deref(), Some("hello"));
        assert!(other_rx.try_recv().is_err());

        // Unknown device, and a device of another user, are not reachable.
        assert!(!registry.send_to_device(user_id, Uuid::new_v4(), "x".into()));
        assert!(!registry.send_to_device(Uuid::new_v4(), device_id, "x".into()));
    }

    #[tokio::test]
    async fn send_to_device_returns_false_when_channel_is_full() {
        let registry = ConnectionRegistry::new();
        let user_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();

        let (tx, _rx) = mpsc::channel::<String>(1);
        registry.register(user_id, device_id, i64::MAX, tx);

        assert!(registry.send_to_device(user_id, device_id, "one".into()));
        assert!(!registry.send_to_device(user_id, device_id, "two".into()));
    }

    #[tokio::test]
    async fn online_device_ids_lists_connected_devices_of_the_user() {
        let registry = ConnectionRegistry::new();
        let user_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();
        let other_device_id = Uuid::new_v4();

        assert!(registry.online_device_ids(user_id).is_empty());

        let (tx, _rx) = mpsc::channel::<String>(32);
        registry.register(user_id, device_id, i64::MAX, tx);
        let (other_tx, _other_rx) = mpsc::channel::<String>(32);
        registry.register(user_id, other_device_id, i64::MAX, other_tx);
        let (stranger_tx, _stranger_rx) = mpsc::channel::<String>(32);
        registry.register(Uuid::new_v4(), Uuid::new_v4(), i64::MAX, stranger_tx);

        let mut online = registry.online_device_ids(user_id);
        online.sort();
        let mut expected = vec![device_id, other_device_id];
        expected.sort();
        assert_eq!(online, expected);

        // A dropped receiver can precede the socket task's unregister.
        drop(_rx);
        assert_eq!(registry.online_device_ids(user_id), vec![other_device_id]);
        registry.disconnect_device(user_id, other_device_id);
        assert!(registry.online_device_ids(user_id).is_empty());
    }
}
