//! Offline moves between PostgreSQL and SQLite and between file stores
//! (docs/deployment.md, "Moving an installation"). Each test builds a small
//! synthetic library through the API, moves it, and checks the result the
//! way an old client sees it: same snapshot, rules and restore points, no
//! duplicate or resurrected operations, revoked devices still revoked.

mod common;
#[path = "common/conformance.rs"]
mod conformance;
#[path = "common/installation.rs"]
mod installation;
#[path = "common/s3.rs"]
mod s3;
#[path = "common/storage.rs"]
mod storage;
#[path = "common/uploads.rs"]
#[allow(dead_code, reason = "this suite needs only some of the shared uploads")]
mod uploads;

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use axum_test::TestServer;
use futures::future::BoxFuture;
use installation::Installation;
use serde_json::{json, Value};
use sqlx::postgres::PgConnectOptions;
use sqlx::{AssertSqlSafe, Connection, PgConnection, PgPool};
use storage::{register, register_device, server_for, test_config};
use uploads::sample_bookmark_op;
use uuid::Uuid;
use xenon_sync_server::config::Config;
use xenon_sync_server::database::migrate::{self, Location, Side};
use xenon_sync_server::database::{self, Database};
use xenon_sync_server::files::{FileStore, Files, ObjectFiles, S3Settings};
use xenon_sync_server::state::AppState;
use xenon_sync_server::sync::compaction;

const EMAIL: &str = "mover@example.com";

/// A separate file store: a local directory or a prefix of the bucket
/// served in this process.
#[derive(Clone)]
enum Store {
    Dir(PathBuf),
    Bucket(String, String),
}

impl Store {
    fn open(&self) -> ObjectFiles {
        match self {
            Self::Dir(root) => ObjectFiles::filesystem(root).unwrap(),
            Self::Bucket(endpoint, prefix) => ObjectFiles::s3(&S3Settings {
                endpoint: Some(endpoint.clone()),
                region: "auto".into(),
                bucket: s3::BUCKET.into(),
                prefix: prefix.clone(),
                access_key_id: s3::KEY_ID.into(),
                secret_access_key: s3::SECRET.into(),
            })
            .unwrap(),
        }
    }

    async fn names(&self) -> Vec<String> {
        let mut names: Vec<_> = self.open().list().await.unwrap();
        names.sort();
        names.into_iter().map(|(name, _)| name).collect()
    }
}

#[derive(Clone)]
enum Db {
    Postgres(Box<PgConnectOptions>),
    Sqlite(PathBuf),
}

/// One installation's database and file store.
#[derive(Clone)]
struct Place {
    db: Db,
    store: Option<Store>,
}

impl Place {
    fn files(&self) -> Files {
        self.store.as_ref().map_or(Files::Database, |store| {
            Files::Store(Arc::new(store.open()))
        })
    }

    fn side(&self) -> Side {
        self.side_with(self.files())
    }

    fn side_with(&self, files: Files) -> Side {
        Side {
            location: match &self.db {
                Db::Postgres(options) => Location::Postgres(options.clone()),
                Db::Sqlite(path) => Location::Sqlite(path.clone()),
            },
            files,
            file_dir: match &self.store {
                Some(Store::Dir(root)) => Some(root.clone()),
                _ => None,
            },
        }
    }

    /// The server on this installation, as after a cutover.
    async fn start(&self) -> AppState {
        let (db, url) = match &self.db {
            Db::Postgres(options) => (
                Database::from(PgPool::connect_with((**options).clone()).await.unwrap()),
                String::new(),
            ),
            Db::Sqlite(path) => {
                let url = format!("sqlite://{}", path.display());
                let config = Config {
                    database_url: url.clone(),
                    ..test_config()
                };
                (database::connect(&config).await.unwrap(), url)
            }
        };
        let db = db.with_files(self.files()).unwrap();
        db.migrate().await.unwrap();
        AppState::new(
            db,
            Config {
                database_url: url,
                ..test_config()
            },
        )
    }
}

/// Empty databases on the test's PostgreSQL server, dropped at the end.
struct Cluster {
    admin: PgConnectOptions,
    made: Vec<String>,
}

impl Cluster {
    fn new(pool: &PgPool) -> Self {
        Self {
            admin: (*pool.connect_options()).clone(),
            made: Vec::new(),
        }
    }

    async fn run(&self, sql: String) {
        let mut conn = PgConnection::connect_with(&self.admin).await.unwrap();
        sqlx::query(AssertSqlSafe(sql))
            .execute(&mut conn)
            .await
            .unwrap();
        conn.close().await.unwrap();
    }

    async fn empty(&mut self) -> PgConnectOptions {
        let name = format!("xenon_move_{}", Uuid::new_v4().simple());
        self.run(format!("CREATE DATABASE {name}")).await;
        self.made.push(name.clone());
        self.admin.clone().database(&name)
    }

    async fn drop_all(self) {
        for name in &self.made {
            self.run(format!("DROP DATABASE {name} WITH (FORCE)")).await;
        }
    }
}

async fn scalar(options: &PgConnectOptions, sql: &str) -> i64 {
    let mut conn = PgConnection::connect_with(options).await.unwrap();
    let value = sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
        .fetch_one(&mut conn)
        .await
        .unwrap();
    conn.close().await.unwrap();
    value
}

async fn execute(options: &PgConnectOptions, sql: &str) {
    let mut conn = PgConnection::connect_with(options).await.unwrap();
    sqlx::query(AssertSqlSafe(sql.to_owned()))
        .execute(&mut conn)
        .await
        .unwrap();
    conn.close().await.unwrap();
}

/// What an old client of the moved library holds.
#[derive(Default)]
struct Client {
    token: String,
    revoked: String,
    ops: Vec<Value>,
    cursor: i64,
    deleted: Uuid,
    point: Uuid,
}

impl Client {
    /// Uploads `ops` and acknowledges the new cursor, as a client does.
    async fn upload(&mut self, server: &TestServer, ops: Vec<Value>) {
        let reply = server
            .post("/api/xenon/v1/sync/operations")
            .add_header("x-protocol-version", "1")
            .authorization_bearer(&self.token)
            .json(&json!({ "operations": ops }))
            .await;
        reply.assert_status_ok();
        let body = reply.json::<Value>();
        assert_eq!(
            body["accepted"].as_array().unwrap().len(),
            ops.len(),
            "{body}"
        );
        self.cursor = body["serverCursor"].as_i64().unwrap();
        self.ops.extend(ops);
        server
            .get(&format!(
                "/api/xenon/v1/sync/changes?cursor={}",
                self.cursor
            ))
            .authorization_bearer(&self.token)
            .await
            .assert_status_ok();
    }

    /// The `n`th operation after the ones uploaded so far.
    fn next_op(&self, n: i64, ciphertext: String) -> Value {
        let seq = self.ops.len() as i64 + n;
        let mut op = sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), seq, seq);
        op["encryptionVersion"] = json!(1);
        op["payload"] = json!({ "ciphertext": ciphertext });
        op
    }
}

fn envelope(alg: &str, nonce: usize, ciphertext: &str) -> Value {
    json!({ "v": 2, "keyVersion": 1, "alg": alg, "nonce": "A".repeat(nonce), "ciphertext": ciphertext })
}

/// One account with a device that synced, a revoked device, a delete, a
/// compacted snapshot plus later operations, a ruleset assigned to the
/// device and a restore point.
async fn library(state: &AppState) -> Client {
    let web = server_for(state.clone(), true);
    let devices = server_for(state.clone(), false);
    let csrf = register(&web, EMAIL).await;
    let (laptop, token) = register_device(&devices, EMAIL, "Laptop").await;
    let (_, revoked) = register_device(&devices, EMAIL, "Old").await;
    let mut client = Client {
        token,
        revoked,
        ops: Vec::new(),
        cursor: 0,
        deleted: Uuid::now_v7(),
        point: Uuid::now_v7(),
    };
    let kept = client.next_op(1, "kept".into());
    let created = sample_bookmark_op(Uuid::now_v7(), client.deleted, 2, 2);
    let mut delete = sample_bookmark_op(Uuid::now_v7(), client.deleted, 3, 3);
    delete["operationType"] = json!("delete");
    client.upload(&devices, vec![kept, created, delete]).await;
    devices
        .post("/api/xenon/v1/devices/self/revoke")
        .authorization_bearer(&client.revoked)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    compaction::run_once(state).await.unwrap();
    let later = client.next_op(1, "later".into());
    client.upload(&devices, vec![later]).await;

    // Waits for a phone that is not connected.
    let (phone, _) = register_device(&devices, EMAIL, "Phone").await;
    devices
        .post(&format!("/api/xenon/v1/devices/{phone}/send-tab"))
        .add_header("x-protocol-version", "1")
        .authorization_bearer(&client.token)
        .json(
            &json!({ "id": Uuid::now_v7(), "envelope": envelope("xchacha20poly1305", 32, "link") }),
        )
        .await
        .assert_status_ok();

    let rules = Uuid::now_v7();
    web.post("/api/xenon/v1/rulesets")
        .add_header("x-csrf-token", &csrf)
        .json(&json!({ "id": rules, "envelope": envelope("xchacha20poly1305", 32, "rules") }))
        .await
        .assert_status(StatusCode::CREATED);
    web.put(&format!("/api/xenon/v1/rulesets/{rules}/devices"))
        .add_header("x-csrf-token", &csrf)
        .json(&json!({ "deviceIds": [laptop] }))
        .await
        .assert_status_ok();
    devices
        .post("/api/xenon/v1/restore-points")
        .add_header("x-protocol-version", "1")
        .authorization_bearer(&client.token)
        .json(&json!({
            "id": client.point, "kind": "manual", "bookmarkCount": 1, "encryptionVersion": 1,
            "codec": "deflate-raw", "envelope": envelope("A256GCM", 16, "point"),
        }))
        .await
        .assert_status_ok();
    client
}

/// Sorts what the server returns in hash order and cuts timestamps to the
/// microseconds PostgreSQL keeps.
fn normalize(value: &mut Value) {
    match value {
        Value::Array(items) => {
            items.iter_mut().for_each(normalize);
            items.sort_by_key(|item| item["objectId"].to_string());
        }
        Value::Object(map) => map.values_mut().for_each(normalize),
        Value::String(text) => {
            if let Ok(time) = chrono::DateTime::parse_from_rfc3339(text) {
                *text = chrono::SubsecRound::trunc_subsecs(time.to_utc(), 6).to_rfc3339();
            }
        }
        _ => {}
    }
}

async fn snapshot(state: &AppState, token: &str) -> Value {
    let mut seen = server_for(state.clone(), false)
        .get("/api/xenon/v1/sync/snapshot")
        .authorization_bearer(token)
        .await
        .json::<Value>();
    normalize(&mut seen);
    seen
}

/// Everything the client reads back.
async fn observe(state: &AppState, client: &Client) -> Value {
    let server = server_for(state.clone(), false);
    let mut seen = json!({});
    for path in [
        "/api/xenon/v1/sync/snapshot".to_string(),
        "/api/xenon/v1/rulesets/self".to_string(),
        "/api/xenon/v1/restore-points".to_string(),
        format!("/api/xenon/v1/restore-points/{}", client.point),
    ] {
        let reply = server.get(&path).authorization_bearer(&client.token).await;
        reply.assert_status_ok();
        seen[path] = reply.json();
    }
    let snapshot = &seen["/api/xenon/v1/sync/snapshot"];
    let deleted = json!(client.deleted);
    assert!(
        snapshot["tombstones"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["objectId"] == deleted),
        "the delete is gone: {snapshot}"
    );
    assert!(
        !snapshot["objects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["objectId"] == deleted),
        "a deleted bookmark came back: {snapshot}"
    );
    normalize(&mut seen);
    seen
}

/// An old client reconnects: it gets nothing twice, its replayed uploads
/// change nothing, its revoked device stays out, and new work continues
/// from its cursor. Returns those four results, as the `pull`, `replay`,
/// `revoked` and `append` steps of `fixtures/migration-v1.json` name them.
async fn rejoin(state: &AppState, client: &mut Client) -> [Value; 4] {
    let server = server_for(state.clone(), false);
    let pending = server
        .get(&format!(
            "/api/xenon/v1/sync/changes?cursor={}",
            client.cursor
        ))
        .authorization_bearer(&client.token)
        .await
        .json::<Value>();
    let pull = if pending["nextCursor"] == client.cursor {
        pending["operations"].clone()
    } else {
        pending
    };
    let replay = server
        .post("/api/xenon/v1/sync/operations")
        .add_header("x-protocol-version", "1")
        .authorization_bearer(&client.token)
        .json(&json!({ "operations": client.ops }))
        .await
        .json::<Value>();
    let replay = if replay["accepted"] == json!([])
        && replay["duplicate"].as_array().map(Vec::len) == Some(client.ops.len())
        && replay["serverCursor"] == client.cursor
    {
        json!("duplicate")
    } else {
        replay
    };
    let revoked = match server
        .get("/api/xenon/v1/sync/snapshot")
        .authorization_bearer(&client.revoked)
        .await
        .status_code()
    {
        StatusCode::UNAUTHORIZED => json!("denied"),
        other => json!(other.as_u16()),
    };
    let cursor = client.cursor;
    let next = client.next_op(1, "after the move".into());
    client.upload(&server, vec![next]).await;
    let append = if client.cursor == cursor + 1 {
        json!("accepted")
    } else {
        json!(client.cursor)
    };
    [pull, replay, revoked, append]
}

async fn converge(state: &AppState, client: &mut Client) {
    assert_eq!(
        rejoin(state, client).await,
        [
            json!([]),
            json!("duplicate"),
            json!("denied"),
            json!("accepted")
        ]
    );
}

fn state_on(pool: PgPool, files: Files) -> AppState {
    AppState::new(
        Database::from(pool).with_files(files).unwrap(),
        test_config(),
    )
}

async fn copy(from: &Place, to: &Place) -> migrate::Report {
    migrate::copy(&from.side(), &to.side())
        .await
        .unwrap_or_else(|e| panic!("{e:#}"))
}

async fn refused(from: &Side, to: &Side) -> String {
    format!("{:#}", migrate::copy(from, to).await.unwrap_err())
}

/// The library on the test's own PostgreSQL database, with its files inline
/// or in a directory, and empty databases to move it to. Close the pool to
/// stop the server.
struct Source {
    cluster: Cluster,
    dir: Installation,
    origin: Place,
    client: Client,
    expected: Value,
}

impl Source {
    async fn new(pool: &PgPool, store: Option<&str>) -> Self {
        let cluster = Cluster::new(pool);
        let dir = Installation::new();
        let origin = Place {
            db: Db::Postgres(Box::new(cluster.admin.clone())),
            store: store.map(|name| Store::Dir(dir.0.join(name))),
        };
        let state = state_on(pool.clone(), origin.files());
        let client = library(&state).await;
        let expected = observe(&state, &client).await;
        Self {
            cluster,
            dir,
            origin,
            client,
            expected,
        }
    }

    /// An empty PostgreSQL database, with files in `store` under the
    /// installation or inline.
    async fn target(&mut self, store: Option<&str>) -> (Place, PgConnectOptions) {
        let db = self.cluster.empty().await;
        let place = Place {
            db: Db::Postgres(Box::new(db.clone())),
            store: store.map(|name| Store::Dir(self.dir.0.join(name))),
        };
        (place, db)
    }

    /// The source still serves the library as before, so starting it again
    /// is a rollback.
    async fn finish(self) {
        let source = self.origin.start().await;
        assert_eq!(observe(&source, &self.client).await, self.expected);
        source.db.close().await;
        self.cluster.drop_all().await;
    }
}

async fn users(db: &PgConnectOptions) -> i64 {
    scalar(db, "SELECT count(*) FROM users").await
}

/// How many tables a destination has: none until a copy creates them.
async fn tables(db: &PgConnectOptions) -> i64 {
    scalar(
        db,
        "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'",
    )
    .await
}

#[sqlx::test(migrations = "./migrations")]
async fn a_dry_run_plans_the_move_and_writes_nothing(pool: PgPool) {
    let source = Source::new(&pool, None).await;
    pool.close().await;
    let path = source.dir.0.join("moved.db");
    let sqlite = Place {
        db: Db::Sqlite(path.clone()),
        store: None,
    };
    let plan = migrate::check(&source.origin.side(), &sqlite.side())
        .await
        .unwrap();
    assert!(plan.creates_destination);
    assert_eq!(plan.files, 2, "{plan:?}");
    assert!(!path.exists());
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn an_inline_postgres_library_moves_to_sqlite(pool: PgPool) {
    let mut source = Source::new(&pool, None).await;
    // Rows from before digests were recorded keep their bytes inline only.
    for sql in [
        "UPDATE sync_snapshots SET data_sha256 = NULL",
        "UPDATE bookmark_restore_points SET envelope_sha256 = NULL",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
    pool.close().await;
    let sqlite = Place {
        db: Db::Sqlite(source.dir.0.join("moved.db")),
        store: None,
    };
    let report = copy(&source.origin, &sqlite).await;
    assert_eq!(
        migrate::verify(&source.origin.side(), &sqlite.side())
            .await
            .unwrap(),
        report.fingerprint
    );
    let moved = sqlite.start().await;
    assert_eq!(observe(&moved, &source.client).await, source.expected);
    converge(&moved, &mut source.client).await;
    moved.db.close().await;
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn a_sqlite_library_with_files_in_a_directory_moves_to_postgres_with_a_bucket(pool: PgPool) {
    let mut cluster = Cluster::new(&pool);
    let dir = Installation::new();
    dir.init();
    let sqlite = Place {
        db: Db::Sqlite(dir.0.join("sync.db")),
        store: Some(Store::Dir(dir.0.join("files"))),
    };
    let state = sqlite.start().await;
    let mut client = library(&state).await;

    // SQLite stores a large snapshot in parts, each its own file;
    // PostgreSQL takes it whole.
    // A second account, since an account's first snapshot is the one
    // compaction writes right away.
    let server = server_for(state.clone(), false);
    register(&server_for(state.clone(), true), "large@example.com").await;
    let mut large = Client {
        token: register_device(&server, "large@example.com", "Desktop")
            .await
            .1,
        ..Client::default()
    };
    let ops = (1..=6)
        .map(|n| large.next_op(n, "a".repeat(200_000)))
        .collect();
    large.upload(&server, ops).await;
    compaction::run_once(&state).await.unwrap();
    let mut probe = sqlx::SqliteConnection::connect(&dir.url()).await.unwrap();
    let parts: i64 = sqlx::query_scalar("SELECT max(parts) FROM sync_snapshots")
        .fetch_one(&mut probe)
        .await
        .unwrap();
    probe.close().await.unwrap();
    assert!(parts > 1, "the snapshot was not split");
    let expected = observe(&state, &client).await;
    let large_before = snapshot(&state, &large.token).await;
    assert_eq!(large_before["objects"].as_array().unwrap().len(), 6);
    state.db.close().await;

    let bucket = Store::Bucket(s3::serve(&dir.0).await, "moved".into());
    let postgres = Place {
        db: Db::Postgres(Box::new(cluster.empty().await)),
        store: Some(bucket.clone()),
    };
    copy(&sqlite, &postgres).await;
    migrate::verify(&sqlite.side(), &postgres.side())
        .await
        .unwrap();
    assert_eq!(
        bucket.names().await.len(),
        3,
        "two snapshots, one restore point"
    );
    let moved = postgres.start().await;
    assert_eq!(observe(&moved, &client).await, expected);
    assert_eq!(snapshot(&moved, &large.token).await, large_before);
    converge(&moved, &mut client).await;
    moved.db.close().await;

    let source = sqlite.start().await;
    assert_eq!(observe(&source, &client).await, expected);
    source.db.close().await;
    cluster.drop_all().await;
}

/// Payloads no `serde_json::Value` holds exactly move from SQLite to
/// PostgreSQL and back, and read back as uploaded (XSYNC-79).
#[sqlx::test(migrations = "./migrations")]
async fn payloads_move_between_databases_as_uploaded(pool: PgPool) {
    let mut cluster = Cluster::new(&pool);
    let dir = Installation::new();
    dir.init();
    let sqlite = Place {
        db: Db::Sqlite(dir.0.join("sync.db")),
        store: None,
    };
    let state = sqlite.start().await;
    let server = server_for(state.clone(), false);
    let token = uploads::one_account(&server, EMAIL).await;
    let mut payloads = uploads::unparsable_payloads();
    // Past 2^64, so a `Value` keeps it only as a rounded `f64`.
    payloads.push(r#"{"n":123456789012345678901234567890}"#.to_owned());
    let (reply, sent) = uploads::upload_raw(&server, &token, &payloads).await;
    reply.assert_status_ok();
    assert_eq!(
        reply.json::<Value>()["accepted"].as_array().unwrap().len(),
        sent.len()
    );
    state.db.close().await;

    let postgres = Place {
        db: Db::Postgres(Box::new(cluster.empty().await)),
        store: None,
    };
    let back = Place {
        db: Db::Sqlite(dir.0.join("back.db")),
        store: None,
    };
    for (from, to, label) in [
        (&sqlite, &postgres, "SQLite to PostgreSQL"),
        (&postgres, &back, "PostgreSQL to SQLite"),
    ] {
        copy(from, to).await;
        let moved = to.start().await;
        let server = server_for(moved.clone(), false);
        uploads::assert_returned(&uploads::download_raw(&server, &token).await, &sent, label);
        moved.db.close().await;
    }
    cluster.drop_all().await;
}

/// A SQLite installation whose account came back from a backup, so its
/// history carries a cursor generation (docs/protocol.md §10.1).
async fn restored_sqlite(dir: &Installation) -> (Place, Client, Value) {
    dir.init();
    let place = Place {
        db: Db::Sqlite(dir.0.join("sync.db")),
        store: None,
    };
    let state = place.start().await;
    let client = library(&state).await;
    let mut conn = sqlx::SqliteConnection::connect(&dir.url()).await.unwrap();
    sqlx::query("UPDATE users SET cursor_generation = 'restored-history'")
        .execute(&mut conn)
        .await
        .unwrap();
    conn.close().await.unwrap();
    let expected = observe(&state, &client).await;
    assert_eq!(
        expected["/api/xenon/v1/sync/snapshot"]["cursorGeneration"],
        "restored-history"
    );
    state.db.close().await;
    (place, client, expected)
}

#[sqlx::test(migrations = "./migrations")]
async fn a_restored_sqlite_account_keeps_its_cursor_generation(_pool: PgPool) {
    let dir = Installation::new();
    let (source, client, expected) = restored_sqlite(&dir).await;
    let moved = Place {
        db: Db::Sqlite(dir.0.join("moved.db")),
        store: None,
    };
    copy(&source, &moved).await;
    migrate::verify(&source.side(), &moved.side())
        .await
        .unwrap();
    let state = moved.start().await;
    assert_eq!(observe(&state, &client).await, expected);
    state.db.close().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn a_restored_sqlite_account_is_not_moved_to_postgres(pool: PgPool) {
    let mut cluster = Cluster::new(&pool);
    let dir = Installation::new();
    let (source, _, _) = restored_sqlite(&dir).await;
    let db = cluster.empty().await;
    let postgres = Place {
        db: Db::Postgres(Box::new(db.clone())),
        store: None,
    };
    let error = refused(&source.side(), &postgres.side()).await;
    assert!(error.contains("cursor generation"), "{error}");
    assert_eq!(tables(&db).await, 0);
    cluster.drop_all().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn files_move_between_every_pair_of_stores(pool: PgPool) {
    let mut source = Source::new(&pool, None).await;
    pool.close().await;
    let endpoint = s3::serve(&source.dir.0).await;
    let local = |name: &str| Some(Store::Dir(source.dir.0.join(name)));
    let bucket = |prefix: &str| Some(Store::Bucket(endpoint.clone(), prefix.into()));
    let mut from = source.origin.clone();
    // database → directory → bucket → database → bucket → directory → database
    for store in [local("a"), bucket("b"), None, bucket("c"), local("d"), None] {
        let to = Place {
            db: Db::Postgres(Box::new(source.cluster.empty().await)),
            store,
        };
        copy(&from, &to).await;
        for place in [&from, &to] {
            if let Some(store) = &place.store {
                assert_eq!(store.names().await.len(), 2, "a store lost or gained files");
            }
        }
        let state = to.start().await;
        assert_eq!(observe(&state, &source.client).await, source.expected);
        state.db.close().await;
        from = to;
    }
    let state = from.start().await;
    converge(&state, &mut source.client).await;
    state.db.close().await;
    source.finish().await;
}

/// The conformance gate's migration suite (docs/testing.md): the library
/// moves from PostgreSQL with inline files through every other self-hosted
/// configuration in `fixtures/migration-v1.json`'s cycle and back, and each
/// move is checked the way an old client sees it.
#[sqlx::test(migrations = "./migrations")]
async fn a_library_moves_through_every_configuration(pool: PgPool) {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/migration-v1.json")).unwrap();
    assert_eq!(fixture["schema"], 1);
    let trace = &fixture["traces"][0];
    let name = trace["name"].as_str().unwrap();
    let cycle: Vec<&str> = fixture["cycle"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_str().unwrap())
        .collect();
    assert_eq!(cycle[0], "postgres-database");
    let mut source = Source::new(&pool, None).await;
    pool.close().await;
    let endpoint = s3::serve(&source.dir.0).await;
    let mut from = source.origin.clone();
    for (n, &configuration) in cycle.iter().enumerate().skip(1).chain([(0, &cycle[0])]) {
        let (database, files) = configuration.split_once('-').unwrap();
        let store = match files {
            "database" => None,
            "filesystem" => Some(Store::Dir(source.dir.0.join(format!("files-{n}")))),
            "s3" => Some(Store::Bucket(endpoint.clone(), format!("prefix-{n}"))),
            other => panic!("unknown file store {other}"),
        };
        let db = match database {
            "postgres" => Db::Postgres(Box::new(source.cluster.empty().await)),
            "sqlite" => Db::Sqlite(source.dir.0.join(format!("moved-{n}.db"))),
            other => panic!("unknown database {other}"),
        };
        let to = Place { db, store };
        let id = conformance::configuration(matches!(to.db, Db::Sqlite(_)), files);
        assert_eq!(id, configuration);
        let mut record = conformance::Record::new(id, "migration", name);
        let mut observed = Vec::new();
        let fingerprint = match migrate::copy(&from.side(), &to.side()).await {
            Ok(report) => {
                observed.push(json!("copied"));
                Some(report.fingerprint)
            }
            Err(error) => {
                observed.push(json!(format!("{error:#}")));
                None
            }
        };
        if let Some(fingerprint) = fingerprint {
            let verified = migrate::verify(&from.side(), &to.side()).await;
            observed.push(match verified {
                Ok(found) if found == fingerprint => json!("matched"),
                Ok(_) => json!("another fingerprint"),
                Err(error) => json!(format!("{error:#}")),
            });
            let state = to.start().await;
            let seen = observe(&state, &source.client).await;
            observed.push(if seen == source.expected {
                json!("unchanged")
            } else {
                seen
            });
            observed.extend(rejoin(&state, &mut source.client).await);
            source.expected = observe(&state, &source.client).await;
            state.db.close().await;
        }
        for (index, value) in observed.iter().enumerate() {
            record.step(index, value);
        }
        let expected: Vec<&Value> = trace["steps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|step| &step["expect"])
            .collect();
        assert_eq!(
            observed.iter().collect::<Vec<_>>(),
            expected,
            "into {configuration}"
        );
        from = to;
    }
    source.cluster.drop_all().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn a_source_still_in_use_is_refused(pool: PgPool) {
    let mut source = Source::new(&pool, None).await;
    let (target, db) = source.target(None).await;
    let error = refused(&source.origin.side(), &target.side()).await;
    assert!(error.contains("offline"), "{error}");
    pool.close().await;
    assert_eq!(tables(&db).await, 0);
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn a_schema_this_server_does_not_know_is_refused(pool: PgPool) {
    let mut source = Source::new(&pool, None).await;
    pool.close().await;
    let admin = source.cluster.admin.clone();
    // A later migration, or a table a later migration would add.
    for (change, undo, message) in [
        (
            "INSERT INTO _sqlx_migrations VALUES (99, 'later', now(), true, '\\x00', 0)",
            "DELETE FROM _sqlx_migrations WHERE version = 99",
            "schema",
        ),
        (
            "CREATE TABLE later (id BIGINT)",
            "DROP TABLE later",
            "does not copy table later",
        ),
    ] {
        execute(&admin, change).await;
        let (target, db) = source.target(None).await;
        let error = refused(&source.origin.side(), &target.side()).await;
        assert!(error.contains(message), "{error}");
        assert_eq!(tables(&db).await, 0);
        execute(&admin, undo).await;
    }
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn the_source_as_its_own_destination_is_refused(pool: PgPool) {
    let source = Source::new(&pool, None).await;
    pool.close().await;
    let error = refused(&source.origin.side(), &source.origin.side()).await;
    assert!(error.contains("same database"), "{error}");
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn a_destination_serving_an_account_is_refused(pool: PgPool) {
    let source = Source::new(&pool, None).await;
    pool.close().await;
    let occupied = Installation::new();
    occupied.init();
    let other = Place {
        db: Db::Sqlite(occupied.0.join("sync.db")),
        store: None,
    };
    let state = other.start().await;
    register(&server_for(state.clone(), true), "someone@example.com").await;
    state.db.close().await;
    let error = refused(&source.origin.side(), &other.side()).await;
    assert!(error.contains("already holds data"), "{error}");
    let mut probe = sqlx::SqliteConnection::connect(&occupied.url())
        .await
        .unwrap();
    let emails: Vec<String> = sqlx::query_scalar("SELECT email FROM users")
        .fetch_all(&mut probe)
        .await
        .unwrap();
    probe.close().await.unwrap();
    assert_eq!(emails, ["someone@example.com"]);
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn a_store_holding_other_files_or_the_sources_is_refused(pool: PgPool) {
    let mut source = Source::new(&pool, Some("source")).await;
    pool.close().await;
    let foreign = Store::Dir(source.dir.0.join("foreign"));
    foreign.open();
    std::fs::write(source.dir.0.join("foreign/notes"), b"not ours").unwrap();
    for (store, message) in [
        ("foreign", "another installation"),
        ("source", "the source's"),
    ] {
        let (target, db) = source.target(Some(store)).await;
        let error = refused(&source.origin.side(), &target.side()).await;
        assert!(error.contains(message), "{error}");
        assert_eq!(tables(&db).await, 0);
    }
    assert_eq!(foreign.names().await, ["notes"]);
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn a_damaged_source_file_stops_the_copy(pool: PgPool) {
    let mut source = Source::new(&pool, Some("source")).await;
    pool.close().await;
    let (target, db) = source.target(Some("target")).await;
    let damaged = source
        .dir
        .0
        .join("source")
        .join(&source.origin.store.as_ref().unwrap().names().await[0]);
    let original = std::fs::read(&damaged).unwrap();
    std::fs::write(&damaged, b"altered").unwrap();
    let error = refused(&source.origin.side(), &target.side()).await;
    assert!(error.contains("cannot be read"), "{error}");
    assert_eq!(users(&db).await, 0);
    std::fs::write(&damaged, original).unwrap();
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn an_interrupted_copy_resumes(pool: PgPool) {
    let mut source = Source::new(&pool, Some("source")).await;
    pool.close().await;
    let (target, db) = source.target(Some("target")).await;
    let files = target.store.clone().unwrap();
    let flaky = Files::Store(Arc::new(Flaky {
        inner: files.open(),
        // The check that the store is not the source's, then one file.
        left: AtomicUsize::new(2),
    }));
    let error = refused(&source.origin.side(), &target.side_with(flaky)).await;
    assert!(error.contains("injected fault"), "{error}");
    assert_eq!(users(&db).await, 0);
    assert_eq!(files.names().await.len(), 1);

    // Running the copy again reuses what arrived instead of refusing it.
    copy(&source.origin, &target).await;
    assert_eq!(files.names().await.len(), 2);
    migrate::verify(&source.origin.side(), &target.side())
        .await
        .unwrap();
    let moved = target.start().await;
    assert_eq!(observe(&moved, &source.client).await, source.expected);
    moved.db.close().await;
    source.finish().await;
}

/// A finished copy into `target`, then `change` applied to the destination.
async fn verify_after(
    source: &mut Source,
    change: impl AsyncFnOnce(&Place, &PgConnectOptions),
) -> String {
    let (target, db) = source.target(Some("target")).await;
    copy(&source.origin, &target).await;
    change(&target, &db).await;
    format!(
        "{:#}",
        migrate::verify(&source.origin.side(), &target.side())
            .await
            .unwrap_err()
    )
}

#[sqlx::test(migrations = "./migrations")]
async fn verify_finds_a_device_reactivated_after_the_copy(pool: PgPool) {
    let mut source = Source::new(&pool, Some("source")).await;
    pool.close().await;
    let error = verify_after(&mut source, async |_, db| {
        execute(db, "UPDATE devices SET revoked_at = NULL").await;
    })
    .await;
    assert!(error.contains("devices"), "{error}");
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn verify_finds_a_file_altered_after_the_copy(pool: PgPool) {
    let mut source = Source::new(&pool, Some("source")).await;
    pool.close().await;
    let error = verify_after(&mut source, async |target, _| {
        let Some(Store::Dir(root)) = &target.store else {
            unreachable!()
        };
        let names = target.store.as_ref().unwrap().names().await;
        std::fs::write(root.join(&names[0]), b"altered").unwrap();
    })
    .await;
    assert!(error.contains("cannot be read"), "{error}");
    source.finish().await;
}

#[sqlx::test(migrations = "./migrations")]
async fn a_connection_during_the_copy_commits_nothing(pool: PgPool) {
    let mut source = Source::new(&pool, Some("source")).await;
    pool.close().await;
    let (target, db) = source.target(None).await;
    // A client connects to the source while it is read and tries to write.
    let meddling = Arc::new(Meddling {
        inner: source.origin.store.as_ref().unwrap().open(),
        source: source.cluster.admin.clone(),
        writer: Mutex::default(),
    });
    let error = refused(
        &source.origin.side_with(Files::Store(meddling.clone())),
        &target.side(),
    )
    .await;
    assert!(error.contains("other connection"), "{error}");
    assert_eq!(users(&db).await, 0);

    // The write was held back until the copy ended, and lands in the source
    // only; the next copy includes it.
    let writer = meddling.writer.lock().unwrap().take().unwrap();
    writer.await.unwrap();
    copy(&source.origin, &target).await;
    assert_eq!(
        scalar(
            &db,
            "SELECT count(*) FROM audit_logs WHERE event_type = 'late_write'"
        )
        .await,
        1
    );
    source.finish().await;
}

/// Fails every transfer after the first `left`.
struct Flaky {
    inner: ObjectFiles,
    left: AtomicUsize,
}

impl FileStore for Flaky {
    fn stage<'a>(&'a self, id: Uuid, bytes: &'a [u8]) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            anyhow::ensure!(
                self.left.load(Ordering::SeqCst) > 0,
                "injected fault: the destination went away"
            );
            self.left.fetch_sub(1, Ordering::SeqCst);
            self.inner.stage(id, bytes).await
        })
    }
    fn read(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<Option<Vec<u8>>>> {
        self.inner.read(id)
    }
    fn remove(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<()>> {
        self.inner.remove(id)
    }
    fn list(&self) -> BoxFuture<'_, anyhow::Result<Vec<(String, u64)>>> {
        self.inner.list()
    }
}

/// The source's files, read while a client connects to the source database
/// and tries to write. The write waits for the copy and lands afterwards.
struct Meddling {
    inner: ObjectFiles,
    source: PgConnectOptions,
    writer: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl FileStore for Meddling {
    fn stage<'a>(&'a self, id: Uuid, bytes: &'a [u8]) -> BoxFuture<'a, anyhow::Result<()>> {
        self.inner.stage(id, bytes)
    }
    fn read(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<Option<Vec<u8>>>> {
        Box::pin(async move {
            if self.writer.lock().unwrap().is_none() {
                let mut conn = PgConnection::connect_with(&self.source).await?;
                let writer = tokio::spawn(async move {
                    sqlx::query("INSERT INTO audit_logs (event_type) VALUES ('late_write')")
                        .execute(&mut conn)
                        .await
                        .unwrap();
                    conn.close().await.unwrap();
                });
                *self.writer.lock().unwrap() = Some(writer);
            }
            self.inner.read(id).await
        })
    }
    fn remove(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<()>> {
        self.inner.remove(id)
    }
    fn list(&self) -> BoxFuture<'_, anyhow::Result<Vec<(String, u64)>>> {
        self.inner.list()
    }
}
