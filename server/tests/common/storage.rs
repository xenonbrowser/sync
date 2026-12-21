use crate::common;
use axum_test::{TestServer, TestServerConfig, Transport};
use serde_json::{json, Value};
use xenon_sync_server::{config::Config, state::AppState};

pub fn test_config() -> Config {
    Config {
        database_url: String::new(),
        bind_addr: "127.0.0.1:0".parse().unwrap(),
        jwt_signing_key: b"test-signing-key-at-least-32-bytes-long".to_vec(),
        access_token_ttl_secs: 900,
        refresh_token_ttl_secs: 60 * 60 * 24 * 30,
        web_session_ttl_secs: 60 * 60 * 24 * 14,
        require_encryption: false,
        allow_registration: true,
        trusted_proxy_hops: 0,
        cors_allowed_origins: vec![],
        protocol_version: 1,
        minimum_supported_protocol_version: 1,
        api_version: "v1".to_string(),
        tombstone_retention_secs: 60 * 60 * 24 * 30,
        compaction_interval_secs: 60 * 60,
        inactive_device_compaction_grace_period_secs: 60 * 60 * 24 * 30,
        never_synced_device_compaction_grace_period_secs: 60 * 60 * 24 * 30,
        housekeeping_interval_secs: 60 * 60 * 24,
        device_credential_retention_secs: 60 * 60 * 24 * 7,
        audit_log_retention_secs: 60 * 60 * 24 * 90,
        ephemeral_tombstone_retention_secs: 60 * 60 * 24 * 30,
        database_max_connections: 5,
        websocket_ping_interval_secs: 30,
        max_devices_per_account: 25,
        max_account_storage_bytes: 2 * 1024 * 1024 * 1024,
        snapshot_memory_budget_mb: 1024,
        request_timeout_secs: 30,
        websocket_send_timeout_secs: 10,
        upload_semaphore_acquire_timeout_secs: 20,
        shutdown_deadline_secs: 30,
        restore_points: Default::default(),
        backup: Default::default(),
    }
}

pub fn server_for(state: AppState, save_cookies: bool) -> TestServer {
    let config = TestServerConfig {
        transport: Some(Transport::HttpRandomPort),
        save_cookies,
        ..Default::default()
    };
    let make_service =
        xenon_sync_server::app(state).into_make_service_with_connect_info::<std::net::SocketAddr>();
    TestServer::new_with_config(make_service, config)
}

pub const PASSWORD: &str = "correct horse battery staple";

/// Registers an account, leaving its web session on `web`. Returns the CSRF
/// token.
pub async fn register(web: &TestServer, email: &str) -> String {
    let res = web
        .post("/api/xenon/v1/auth/register")
        .json(&json!({
            "email": email,
            "authKey": common::test_auth_key(PASSWORD),
            "kdfSalt": common::test_kdf_salt(),
            "kdfParams": common::test_kdf_params(),
            "wrappedAk": common::test_wrapped_ak(),
            "recoveryAuthKey": common::test_recovery_auth_key(),
            "recoveryWrappedAk": common::test_recovery_wrapped_ak(),
        }))
        .await;
    res.assert_status_ok();
    res.json::<Value>()["csrfToken"]
        .as_str()
        .unwrap()
        .to_string()
}

/// Registers a device, returning its id and access token.
pub async fn register_device(devices: &TestServer, email: &str, name: &str) -> (String, String) {
    let res = devices
        .post("/api/xenon/v1/devices/register")
        .json(&json!({ "email": email, "authKey": common::test_auth_key(PASSWORD), "name": name }))
        .await;
    res.assert_status_ok();
    let body: Value = res.json();
    (
        body["deviceId"].as_str().unwrap().to_string(),
        body["accessToken"].as_str().unwrap().to_string(),
    )
}
