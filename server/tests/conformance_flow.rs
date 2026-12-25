//! The shared protocol traces (`web/src/vault/fixtures/protocol-v1.json`,
//! docs/testing.md) through the HTTP API and the WebSocket on every
//! self-hosted configuration: PostgreSQL and SQLite, each with files in the
//! database, a directory or an S3-compatible bucket served in this process.
//! Device `b` is the listening client the traces describe; `a` writes and
//! sends. Each step's result goes to the conformance gate.

mod common;
#[path = "common/conformance.rs"]
mod conformance;
#[path = "common/installation.rs"]
#[allow(dead_code, reason = "this suite initializes SQLite in process")]
mod installation;
#[path = "common/s3.rs"]
mod s3;
#[path = "common/storage.rs"]
mod storage;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use axum_test::{TestServer, TestWebSocket, WsMessage};
use futures::FutureExt;
use installation::Installation;
use serde_json::{json, Value};
use sqlx::{AssertSqlSafe, Connection, PgPool};
use storage::{register, register_device, server_for, test_config};
use uuid::Uuid;
use xenon_sync_server::config::Config;
use xenon_sync_server::database::{self, Database};
use xenon_sync_server::files::{Files, ObjectFiles, S3Settings};
use xenon_sync_server::notifications::Notifications;
use xenon_sync_server::state::AppState;
use xenon_sync_server::sync::compaction;

const VECTORS: &str = include_str!("../../web/src/vault/fixtures/protocol-v1.json");
const PROFILES: &str = include_str!("../../conformance/profiles.json");
const EMAIL: &str = "conformance@example.com";
/// Wire bytes per fixture byte. The fixture's charges are smaller than an
/// envelope, and the custom profile charges each payload's exact wire size.
const UNIT: i64 = 8;

#[derive(Clone, Copy, PartialEq)]
enum Store {
    Database,
    Filesystem,
    S3,
}

enum Db {
    Postgres(PgPool),
    Sqlite(Installation),
}

/// One installation: its database and its file store.
struct Place {
    db: Db,
    store: Store,
    /// Holds the files of a directory or bucket store.
    dir: Installation,
    endpoint: Option<String>,
}

impl Place {
    async fn new(db: Db, store: Store) -> Self {
        let _ = rustls::crypto::ring::default_provider().install_default();
        if let Db::Sqlite(dir) = &db {
            // In process: a spawned `init-sqlite` would hold a forked copy of
            // a parallel test's SQLite lease until it execs.
            database::initialize_sqlite(&Config {
                database_url: dir.url(),
                ..test_config()
            })
            .await
            .unwrap();
        }
        let dir = Installation::new();
        let endpoint = match store {
            Store::S3 => Some(s3::serve(&dir.0).await),
            _ => None,
        };
        Self {
            db,
            store,
            dir,
            endpoint,
        }
    }

    fn configuration(&self) -> &'static str {
        let files = match self.store {
            Store::Database => "database",
            Store::Filesystem => "filesystem",
            Store::S3 => "s3",
        };
        conformance::configuration(matches!(self.db, Db::Sqlite(_)), files)
    }

    fn files(&self) -> Files {
        let store = match self.store {
            Store::Database => return Files::Database,
            Store::Filesystem => ObjectFiles::filesystem(&self.dir.0.join("files")),
            Store::S3 => ObjectFiles::s3(&S3Settings {
                endpoint: self.endpoint.clone(),
                region: "auto".into(),
                bucket: s3::BUCKET.into(),
                prefix: "installation".into(),
                access_key_id: s3::KEY_ID.into(),
                secret_access_key: s3::SECRET.into(),
            }),
        };
        Files::Store(Arc::new(store.unwrap()))
    }

    /// A server process on this installation, as it starts.
    async fn start(&self, config: &Config) -> AppState {
        let db = match &self.db {
            Db::Postgres(pool) => Database::from(pool.clone()),
            Db::Sqlite(dir) => database::connect(&Config {
                database_url: dir.url(),
                ..config.clone()
            })
            .await
            .unwrap(),
        };
        AppState::new(db.with_files(self.files()).unwrap(), config.clone())
    }

    /// Runs fixture SQL behind the server's back: `postgres` or `sqlite`.
    async fn execute(&self, postgres: &str, sqlite: &str) {
        match &self.db {
            Db::Postgres(pool) => {
                sqlx::query(AssertSqlSafe(postgres.to_string()))
                    .execute(pool)
                    .await
                    .unwrap();
            }
            Db::Sqlite(dir) => {
                let mut conn = sqlx::SqliteConnection::connect(&dir.url()).await.unwrap();
                sqlx::query(AssertSqlSafe(sqlite.to_string()))
                    .execute(&mut conn)
                    .await
                    .unwrap();
                conn.close().await.unwrap();
            }
        }
    }

    async fn user_of(&self, device: Uuid) -> Uuid {
        let sql = "SELECT user_id FROM devices WHERE id = $1";
        match &self.db {
            Db::Postgres(pool) => sqlx::query_scalar(sql)
                .bind(device)
                .fetch_one(pool)
                .await
                .unwrap(),
            Db::Sqlite(dir) => {
                let mut conn = sqlx::SqliteConnection::connect(&dir.url()).await.unwrap();
                let user = sqlx::query_scalar(sql)
                    .bind(device)
                    .fetch_one(&mut conn)
                    .await
                    .unwrap();
                conn.close().await.unwrap();
                user
            }
        }
    }
}

/// What the listening client `b` keeps between steps.
#[derive(Default)]
struct Listener {
    socket: Option<TestWebSocket>,
    /// Numbered from 1 for each socket the client opens.
    number: u64,
    hints: Vec<i64>,
    tabs: Vec<String>,
}

struct Adapter {
    place: Place,
    config: Config,
    state: AppState,
    devices: TestServer,
    web: TestServer,
    csrf: String,
    /// Principal (`a`, `b`) to device id and access token, ordered by id.
    principals: HashMap<&'static str, (Uuid, String)>,
    user: Uuid,
    vectors: Value,
    object: Uuid,
    /// Operation alias to its id, so a retry repeats the same operation.
    ops: HashMap<String, Uuid>,
    listener: Listener,
    /// The IDs of the sent links the traces' `receive` steps returned.
    received: Vec<String>,
    /// The client opted in and has not disconnected.
    online: bool,
    revoked: bool,
    applied: i64,
    fetched: i64,
    pulls: u64,
    /// The pairing request and its requester's secret.
    pairing: Option<(String, String)>,
}

impl Adapter {
    async fn new(place: Place, trace: &Value) -> Self {
        let mut config = test_config();
        config.max_account_storage_bytes = trace["limit"].as_i64().unwrap() * UNIT;
        let state = place.start(&config).await;
        let web = server_for(state.clone(), true);
        let devices = server_for(state.clone(), false);
        let csrf = register(&web, EMAIL).await;
        let mut ids = Vec::new();
        for name in ["first", "second"] {
            let (id, token) = register_device(&devices, EMAIL, name).await;
            ids.push((id.parse::<Uuid>().unwrap(), token));
        }
        ids.sort();
        let user = place.user_of(ids[0].0).await;
        let principals = HashMap::from([("a", ids[0].clone()), ("b", ids[1].clone())]);
        let mut adapter = Self {
            place,
            config,
            state,
            devices,
            web,
            csrf,
            principals,
            user,
            vectors: serde_json::from_str(VECTORS).unwrap(),
            object: Uuid::now_v7(),
            ops: HashMap::new(),
            listener: Listener::default(),
            received: Vec::new(),
            online: false,
            revoked: false,
            applied: 0,
            fetched: 0,
            pulls: 0,
            pairing: None,
        };
        if trace["initiallyConnected"] != false {
            adapter.connect().await;
        }
        adapter
    }

    fn token(&self, principal: &str) -> &str {
        &self.principals[principal].1
    }

    /// The bookmark operation `alias`, whose payload is `bytes` × [`UNIT`]
    /// wire bytes of distinct ciphertext.
    fn operation(&mut self, alias: &str) -> (Value, &'static str) {
        let spec = &self.vectors["operations"][alias];
        let id = *self
            .ops
            .entry(alias.to_string())
            .or_insert_with(Uuid::now_v7);
        let size = (spec["bytes"].as_i64().unwrap() * UNIT) as usize;
        let mut payload = json!({
            "v": 2, "keyVersion": 10, "alg": "xchacha20poly1305", "nonce": "A".repeat(32), "ciphertext": "",
        });
        let empty = payload.to_string().len();
        payload["ciphertext"] = json!(alias[..1].to_uppercase().repeat(size - empty));
        let op = json!({
            "operationId": id, "objectId": self.object, "objectType": "bookmark",
            "deviceSequence": spec["sequence"], "lamportTimestamp": spec["lamport"],
            "operationType": spec["kind"], "encryptionVersion": 1, "payload": payload,
        });
        let writer = if spec["device"] == "b" { "b" } else { "a" };
        (op, writer)
    }

    /// The alias of an operation, from its id or its distinct ciphertext.
    fn alias(&self, op: &Value) -> String {
        if let Some((alias, _)) = self
            .ops
            .iter()
            .find(|(_, id)| json!(id) == op["operationId"])
        {
            return alias.clone();
        }
        let first = op["payload"]["ciphertext"].as_str().unwrap()[..1].to_lowercase();
        self.ops
            .keys()
            .find(|alias| alias.starts_with(&first))
            .unwrap()
            .clone()
    }

    /// Opens a new socket for `b`. `None` when the server refuses it.
    async fn connect(&mut self) -> Option<()> {
        let mut socket = self
            .devices
            .get_websocket("/api/xenon/v1/ws")
            .await
            .into_websocket()
            .await;
        socket.send_text(self.token("b")).await;
        self.listener = Listener {
            number: self.listener.number + 1,
            ..Listener::default()
        };
        loop {
            match socket.receive_message().await {
                WsMessage::Ping(_) => continue,
                WsMessage::Text(text) if text.contains(r#""connected""#) => break,
                // Refused: an authentication error or a bare close.
                _ => return None,
            }
        }
        self.listener.socket = Some(socket);
        self.online = true;
        Some(())
    }

    /// Closes `b`'s socket and waits until the server has let it go.
    async fn disconnect(&mut self) {
        if let Some(socket) = self.listener.socket.take() {
            socket.close().await;
        }
        self.online = false;
        let b = self.principals["b"].0;
        let registry = self.state.ws_registry.clone();
        let user = self.user;
        tokio::time::timeout(Duration::from_secs(10), async move {
            while registry.online_device_ids(user).contains(&b) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the server kept a closed socket");
    }

    /// Reads `b`'s socket up to a marker queued now, keeping cursor hints
    /// and live tabs. Frames to one socket keep their order.
    async fn drain(&mut self) {
        let Some(socket) = self.listener.socket.as_mut() else {
            return;
        };
        let b = self.principals["b"].0;
        self.state
            .ws_registry
            .notify_ruleset_changed(self.user, &[b]);
        loop {
            let frame: Value = match socket.receive_message().await {
                WsMessage::Ping(_) => continue,
                WsMessage::Text(text) => serde_json::from_str(&text).unwrap(),
                other => panic!("unexpected frame {other:?}"),
            };
            match frame["type"].as_str().unwrap() {
                "ruleset_changed" => break,
                "changes_available" => self.listener.hints.push(frame["cursor"].as_i64().unwrap()),
                "tab_send" => self
                    .listener
                    .tabs
                    .push(frame["id"].as_str().unwrap().to_string()),
                "auth_request" => {}
                other => panic!("unexpected frame type {other}"),
            }
        }
    }

    /// `b` reads the changes after its acknowledgement.
    async fn pull(&mut self) -> Value {
        let res = self
            .devices
            .get(&format!(
                "/api/xenon/v1/sync/changes?cursor={}",
                self.applied
            ))
            .authorization_bearer(self.token("b"))
            .await;
        if res.status_code() == StatusCode::CONFLICT {
            return res.json::<Value>()["error"].clone();
        }
        res.assert_status_ok();
        self.pulls += 1;
        let page = res.json::<Value>();
        self.fetched = page["nextCursor"].as_i64().unwrap();
        let ops = page["operations"].as_array().unwrap();
        json!(ops.iter().map(|op| self.alias(op)).collect::<Vec<_>>())
    }

    async fn restart_server(&mut self) {
        if let Db::Sqlite(_) = self.place.db {
            // One server holds the SQLite file at a time.
            self.state.db.close().await;
        }
        self.state = self.place.start(&self.config).await;
        self.devices = server_for(self.state.clone(), false);
        self.web = server_for(self.state.clone(), true);
    }

    async fn send(&self) -> Value {
        let b = self.principals["b"].0;
        let res = self
            .devices
            .post(&format!("/api/xenon/v1/devices/{b}/send-tab"))
            .authorization_bearer(self.token("a"))
            .add_header("x-protocol-version", "1")
            .json(&json!({ "id": Uuid::new_v4(), "envelope": {
                "v": 2, "keyVersion": 1, "alg": "xchacha20poly1305", "nonce": "bm9uY2U", "ciphertext": "dGFi",
            }}))
            .await;
        match res.status_code() {
            StatusCode::OK if res.json::<Value>()["delivered"] == true => json!("delivered"),
            StatusCode::OK => json!("waiting"),
            StatusCode::NOT_FOUND => json!("denied"),
            other => json!(other.as_u16()),
        }
    }

    async fn poll(&self, secret: &str) -> Value {
        let (id, _) = self.pairing.as_ref().unwrap();
        let res = self
            .devices
            .post(&format!("/api/xenon/v1/auth/requests/{id}/poll"))
            .json(&json!({ "secret": secret, "browser": "helium", "extensionVersion": "1.0.0" }))
            .await;
        res.assert_status_ok();
        res.json()
    }

    async fn run(&mut self, step: &Value) -> Value {
        let current = step["listener"]
            .as_u64()
            .is_none_or(|n| n == self.listener.number);
        match step["action"].as_str().unwrap() {
            "append" => {
                let abort = step["abort"] == true;
                if abort {
                    self.place
                        .execute(
                            "CREATE FUNCTION conformance_abort() RETURNS trigger LANGUAGE plpgsql
                             AS $$ BEGIN RAISE EXCEPTION 'injected abort'; END $$",
                            "SELECT 1",
                        )
                        .await;
                    self.place
                        .execute(
                            "CREATE TRIGGER conformance_abort BEFORE INSERT ON sync_operations
                             FOR EACH STATEMENT EXECUTE FUNCTION conformance_abort()",
                            "CREATE TRIGGER conformance_abort BEFORE INSERT ON sync_operations
                             BEGIN SELECT RAISE(ABORT, 'injected abort'); END",
                        )
                        .await;
                }
                let (op, writer) = self.operation(step["op"].as_str().unwrap());
                let res = self
                    .devices
                    .post("/api/xenon/v1/sync/operations")
                    .add_header("x-protocol-version", "1")
                    .authorization_bearer(self.token(writer))
                    .json(&json!({ "operations": [op] }))
                    .await;
                if abort {
                    self.place
                        .execute(
                            "DROP TRIGGER conformance_abort ON sync_operations",
                            "DROP TRIGGER conformance_abort",
                        )
                        .await;
                    self.place
                        .execute("DROP FUNCTION conformance_abort()", "SELECT 1")
                        .await;
                }
                if res.status_code() == StatusCode::INTERNAL_SERVER_ERROR {
                    return json!("aborted");
                }
                res.assert_status_ok();
                let body = res.json::<Value>();
                if body["accepted"] == json!([op["operationId"]]) {
                    json!("accepted")
                } else if body["duplicate"] == json!([op["operationId"]]) {
                    json!("duplicate")
                } else if body["rejected"][0]["reason"] == "storage_quota_exceeded" {
                    json!("quota")
                } else {
                    body
                }
            }
            "signals" => {
                self.drain().await;
                json!(std::mem::take(&mut self.listener.hints))
            }
            "receive" if !current || self.listener.socket.is_none() => json!("ignored"),
            "receive" => {
                self.drain().await;
                let tabs = std::mem::take(&mut self.listener.tabs);
                let received = json!(vec!["tab"; tabs.len()]);
                self.received.extend(tabs);
                received
            }
            "pull" | "hint" if !self.online || !current => {
                // The client does not read, and the server agrees.
                if self.revoked {
                    self.devices
                        .get("/api/xenon/v1/sync/changes?cursor=0")
                        .authorization_bearer(self.token("b"))
                        .await
                        .assert_status(StatusCode::UNAUTHORIZED);
                }
                json!("ignored")
            }
            "pull" | "hint" => self.pull().await,
            "apply" if !current => json!("ignored"),
            "apply" => {
                self.applied = self.fetched;
                json!(self.applied)
            }
            "disconnect" => {
                self.disconnect().await;
                json!("offline")
            }
            // A custom WebSocket is bound to its own token (profiles.json).
            "reconnect" if step["as"] == "a" => json!("unsupported"),
            "reconnect" => {
                self.listener.socket.take();
                match self.connect().await {
                    Some(()) => self.pull().await,
                    None => json!("denied"),
                }
            }
            "restart" => {
                let resume = self.online;
                self.listener.socket.take();
                self.restart_server().await;
                if !resume {
                    return json!("ignored");
                }
                self.connect().await.unwrap();
                self.pull().await
            }
            "compact" => {
                // Every device acknowledges the head behind the client's
                // back, so the client's own acknowledgement is stale.
                let head = self.head().await;
                for principal in ["a", "b"] {
                    self.devices
                        .get(&format!("/api/xenon/v1/sync/changes?cursor={head}"))
                        .authorization_bearer(self.token(principal))
                        .await
                        .assert_status_ok();
                }
                compaction::run_once(&self.state).await.unwrap();
                self.snapshot().await["snapshotCursor"].clone()
            }
            "snapshot" => {
                let snapshot = self.snapshot().await;
                let cursor = snapshot["snapshotCursor"].as_i64().unwrap();
                self.applied = cursor;
                self.fetched = cursor;
                let objects = snapshot["objects"].as_array().unwrap();
                let deleted = snapshot["tombstones"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|t| t["objectId"] == json!(self.object));
                match (objects.as_slice(), deleted) {
                    ([], true) => json!([cursor, "deleted"]),
                    ([object], false) => json!([cursor, self.alias(object)]),
                    _ => json!([cursor, snapshot]),
                }
            }
            "usage" => {
                let stats = self
                    .devices
                    .get("/api/xenon/v1/sync/stats")
                    .authorization_bearer(self.token("b"))
                    .await
                    .json::<Value>();
                let bytes = stats["storageBytes"].as_i64().unwrap();
                // Operations hold no reservations in the custom profile.
                if bytes % UNIT == 0 {
                    json!([bytes / UNIT, 0])
                } else {
                    json!([bytes as f64 / UNIT as f64, 0])
                }
            }
            "pullCount" => json!(self.pulls),
            "send" => self.send().await,
            "acknowledge" => {
                let token = self.token(step["as"].as_str().unwrap_or("b"));
                for id in &self.received {
                    self.devices
                        .delete(&format!("/api/xenon/v1/devices/self/sent-links/{id}"))
                        .authorization_bearer(token)
                        .add_header("x-protocol-version", "1")
                        .await
                        .assert_status(StatusCode::NO_CONTENT);
                }
                json!("acknowledged")
            }
            "revoke" => {
                let b = self.principals["b"].0;
                self.web
                    .post(&format!("/api/xenon/v1/devices/{b}/revoke"))
                    .add_header("x-csrf-token", &self.csrf)
                    .await
                    .assert_status_ok();
                self.revoked = true;
                self.online = false;
                // The server ends the live socket: it closes or drops it.
                // Frames sent before the revocation may still be in flight.
                if let Some(mut socket) = self.listener.socket.take() {
                    loop {
                        let next = std::panic::AssertUnwindSafe(socket.receive_message())
                            .catch_unwind()
                            .await;
                        match next {
                            Ok(WsMessage::Ping(_) | WsMessage::Text(_)) => continue,
                            Ok(WsMessage::Close(_)) | Err(_) => break,
                            Ok(other) => panic!("revoked socket received {other:?}"),
                        }
                    }
                }
                json!("revoked")
            }
            "pair" => {
                let res = self
                    .devices
                    .post("/api/xenon/v1/auth/requests")
                    .json(&json!({
                        "email": EMAIL, "kind": "device", "deviceName": "New laptop",
                        "publicKey": public_key(),
                    }))
                    .await;
                res.assert_status_ok();
                let body = res.json::<Value>();
                let secret = body["secret"].as_str().unwrap().to_string();
                self.pairing = Some((body["id"].as_str().unwrap().to_string(), secret.clone()));
                self.poll(&secret).await["status"].clone()
            }
            "requests" if !self.online => json!("ignored"),
            "requests" => {
                let res = self
                    .devices
                    .get("/api/xenon/v1/devices/auth-requests")
                    .authorization_bearer(self.token("b"))
                    .await;
                res.assert_status_ok();
                let (id, _) = self.pairing.as_ref().unwrap();
                let pending = res.json::<Vec<Value>>();
                json!(pending
                    .iter()
                    .map(|row| if row["id"] == *id {
                        json!("pair")
                    } else {
                        row.clone()
                    })
                    .collect::<Vec<_>>())
            }
            "approve" => {
                let (id, _) = self.pairing.clone().unwrap();
                let res = self
                    .devices
                    .post(&format!("/api/xenon/v1/devices/auth-requests/{id}/respond"))
                    .authorization_bearer(self.token("b"))
                    .json(&json!({
                        "approve": true,
                        "encryptedAccountKey": r#"{"v":1,"alg":"xchacha20poly1305","nonce":"n","ciphertext":"c"}"#,
                        "approverPublicKey": public_key(),
                        "approvalSignature": common::test_approval_signature(&id, "device", &public_key()),
                    }))
                    .await;
                let result = match res.status_code() {
                    StatusCode::OK => json!("approved"),
                    // An expired request no longer exists for the approver.
                    StatusCode::NOT_FOUND => json!("expired"),
                    other => json!(other.as_u16()),
                };
                if step["loseReply"] == true {
                    self.disconnect().await;
                    return json!("offline");
                }
                result
            }
            "expirePair" => {
                self.place
                    .execute(
                        "UPDATE auth_requests SET expires_at = now() - interval '1 second'",
                        "UPDATE auth_requests SET expires_at = strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now', '-1 second')",
                    )
                    .await;
                let (_, secret) = self.pairing.clone().unwrap();
                self.poll(&secret).await["status"].clone()
            }
            "collect" => {
                let (_, secret) = self.pairing.clone().unwrap();
                // Only the requester holds the secret. Anyone else reads
                // a pending request and collects nothing.
                let secret = if step["as"].is_null() {
                    secret
                } else {
                    "not-the-secret".into()
                };
                let body = self.poll(&secret).await;
                match (body["status"].as_str().unwrap(), step["as"].is_null()) {
                    ("pending", false) if body["accessToken"].is_null() => json!("denied"),
                    ("approved", true) if body["accessToken"].is_string() => json!("approved"),
                    (status, _) => json!(status),
                }
            }
            other => panic!("unknown protocol step {other}"),
        }
    }

    async fn head(&self) -> i64 {
        let res = self
            .devices
            .post("/api/xenon/v1/sync/operations")
            .add_header("x-protocol-version", "1")
            .authorization_bearer(self.token("a"))
            .json(&json!({ "operations": [] }))
            .await;
        res.assert_status_ok();
        res.json::<Value>()["serverCursor"].as_i64().unwrap()
    }

    async fn snapshot(&self) -> Value {
        let res = self
            .devices
            .get("/api/xenon/v1/sync/snapshot")
            .authorization_bearer(self.token("b"))
            .await;
        res.assert_status_ok();
        res.json()
    }
}

/// A syntactically valid uncompressed P-256 point. The server checks only
/// its shape.
fn public_key() -> String {
    let mut point = [7u8; 65];
    point[0] = 0x04;
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, point)
}

/// Steps whose result `conformance/profiles.json` declares provider-specific
/// for the custom profile, by trace.
fn declared_steps() -> HashMap<String, HashSet<usize>> {
    let profiles: Value = serde_json::from_str(PROFILES).unwrap();
    let mut steps: HashMap<String, HashSet<usize>> = HashMap::new();
    for d in profiles["differences"].as_array().unwrap() {
        let custom = d["profiles"].as_array().unwrap().contains(&json!("custom"));
        if custom && d["suite"] == "protocol" && d["step"].is_u64() {
            steps
                .entry(d["trace"].as_str().unwrap().to_string())
                .or_default()
                .insert(d["step"].as_u64().unwrap() as usize);
        }
    }
    steps
}

async fn run(db: Db, store: Store, name: &str) {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    assert_eq!(vectors["schema"], 1);
    let trace = vectors["traces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == name)
        .unwrap_or_else(|| panic!("no trace named {name:?}"));
    let declared = declared_steps().remove(name).unwrap_or_default();
    let place = Place::new(db, store).await;
    let mut record = conformance::Record::new(place.configuration(), "protocol", name);
    let mut adapter = Adapter::new(place, trace).await;
    for (index, step) in trace["steps"].as_array().unwrap().iter().enumerate() {
        let observed = adapter.run(step).await;
        record.step(index, &observed);
        if !declared.contains(&index) {
            assert_eq!(observed, step["expect"], "{name}, step {index}: {step}");
        }
    }
    if let Db::Sqlite(_) = adapter.place.db {
        adapter.state.db.close().await;
    }
}

/// One test per trace and configuration. The conformance gate fails on a
/// fixture trace no test here runs and `conformance/profiles.json` does not
/// declare.
macro_rules! protocol_traces {
    ($($module:ident: $trace:literal;)*) => {
        $(
            mod $module {
                use super::*;

                #[sqlx::test(migrations = "./migrations")]
                async fn postgres_database(pool: PgPool) {
                    run(Db::Postgres(pool), Store::Database, $trace).await;
                }

                #[sqlx::test(migrations = "./migrations")]
                async fn postgres_filesystem(pool: PgPool) {
                    run(Db::Postgres(pool), Store::Filesystem, $trace).await;
                }

                #[sqlx::test(migrations = "./migrations")]
                async fn postgres_s3(pool: PgPool) {
                    run(Db::Postgres(pool), Store::S3, $trace).await;
                }

                #[tokio::test]
                async fn sqlite_database() {
                    run(Db::Sqlite(Installation::new()), Store::Database, $trace).await;
                }

                #[tokio::test]
                async fn sqlite_filesystem() {
                    run(Db::Sqlite(Installation::new()), Store::Filesystem, $trace).await;
                }

                #[tokio::test]
                async fn sqlite_s3() {
                    run(Db::Sqlite(Installation::new()), Store::S3, $trace).await;
                }
            }
        )*
    };
}

protocol_traces! {
    rollback: "rollback and lost append response";
    missed_hints: "reconnect after missed and reordered hints";
    restart: "restart replays only unapplied changes and recovers past compaction";
    lost_approval: "approval response lost at disconnect is reconciled once";
    expired_pairing: "expired pairing cannot be approved or collected";
    revocation: "revocation ends live delivery and rejects resubscription";
    lamport_tie: "later arrival loses a Lamport tie to the offline delete";
    offline_delete: "offline delete survives tie, move and stale replay";
    sent_link: "a sent link waits for its device until it is acknowledged";
}
