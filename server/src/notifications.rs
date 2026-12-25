//! Delivery contract for server routes (protocol §18.5). Transport framing,
//! subscription lifetimes and backpressure belong to the adapter.

use uuid::Uuid;

#[derive(Debug, PartialEq, Eq)]
#[must_use]
pub enum Delivery {
    /// Accepted by the live channel. The peer may still disconnect.
    Delivered,
    /// No active channel or no capacity.
    Unavailable,
}

/// A link one device sent to another (protocol §12.5). Only they can open
/// the envelope.
#[derive(sqlx::FromRow)]
pub struct SentLink {
    pub id: Uuid,
    pub from_device_id: Uuid,
    pub envelope: serde_json::Value,
}

impl SentLink {
    /// The frame that delivers it, at once or when its device connects.
    pub fn frame(&self) -> String {
        serde_json::json!({
            "type": "tab_send",
            "id": self.id,
            "fromDeviceId": self.from_device_id,
            "envelope": self.envelope,
        })
        .to_string()
    }
}

pub trait Notifications: Send + Sync {
    /// Publish only after commit. Receivers pull from their own acknowledgement.
    fn notify_changes(&self, user_id: Uuid, cursor: i64, exclude_device_id: Option<Uuid>);
    fn notify_ruleset_changed(&self, user_id: Uuid, device_ids: &[Uuid]);
    /// Refetch pending requests. This hint never carries an approval.
    fn notify_auth_request(&self, user_id: Uuid);

    /// Only for a link that is already stored, which a missed frame leaves
    /// waiting for the next connection.
    fn send_tab(&self, user_id: Uuid, target: Uuid, link: &SentLink) -> Delivery;
    fn online_device_ids(&self, user_id: Uuid) -> Vec<Uuid>;
    fn disconnect_device(&self, user_id: Uuid, device_id: Uuid);
}
