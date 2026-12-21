mod common;
#[path = "common/installation.rs"]
mod installation;
#[path = "common/storage.rs"]
mod storage;
use installation::Installation;
use serde_json::{json, Value};
use sqlx::{Connection, SqliteConnection};
use storage::{register, register_device, server_for, test_config};
use uuid::Uuid;
use xenon_sync_server::{config::Config, database, state::AppState, sync::compaction};
#[test]
fn only_explicit_initialization_can_create_a_database() {
    let dir = Installation::new();
    let path = dir.0.join("sync.db");
    assert!(!dir.command("backup-now").status().unwrap().success());
    assert!(!path.exists());
    dir.init();
    assert!(std::fs::read(&path)
        .unwrap()
        .starts_with(b"SQLite format 3\0"));
    assert!(!dir.command("init-sqlite").status().unwrap().success());
}

#[path = "common/uploads.rs"]
#[allow(
    dead_code,
    reason = "this suite reads changes without acknowledging them"
)]
mod uploads;
use axum_test::{TestResponse, TestServer};
use uploads::{assert_quota_decision, sample_bookmark_op};
use xenon_sync_server::{backup::files::Kind, config::BackupConfig, housekeeping};

const ACCOUNT: &str = "device@example.com";

impl Installation {
    fn config(&self) -> Config {
        Config {
            database_url: self.url(),
            database_max_connections: 1,
            backup: BackupConfig::new(
                true,
                Some("temporary-backup-key-at-least-32-bytes".into()),
                "0 3 * * *",
                &self.0,
                7,
            ),
            ..test_config()
        }
    }
    async fn start(&self) -> AppState {
        let config = self.config();
        let db = database::connect(&config).await.unwrap();
        db.migrate().await.unwrap();
        AppState::new(db, config)
    }
    async fn probe(&self) -> SqliteConnection {
        SqliteConnection::connect(&self.url()).await.unwrap()
    }
}

async fn upload(server: &TestServer, token: &str, ops: &[Value]) -> TestResponse {
    server
        .post("/api/xenon/v1/sync/operations")
        .add_header("x-protocol-version", "1")
        .authorization_bearer(token)
        .json(&json!({"operations":ops}))
        .await
}

#[test]
fn rejects_conflicting_and_nonpersistent_configuration() {
    let dir = Installation::new();
    for url in [
        "sqlite::memory:",
        "sqlite://relative.db",
        "sqlite:///db?mode=rwc",
        "mysql://example.invalid/db",
    ] {
        let result = dir
            .command("init-sqlite")
            .env("DATABASE_URL", url)
            .output()
            .unwrap();
        assert!(!result.status.success(), "{url}");
        assert!(
            String::from_utf8_lossy(&result.stderr).contains("SQLite")
                || String::from_utf8_lossy(&result.stderr).contains("DATABASE_URL")
        );
    }
    let result = dir
        .command("init-sqlite")
        .env("DATABASE_MAX_CONNECTIONS", "2")
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&result.stderr).contains("DATABASE_MAX_CONNECTIONS=1"));
    assert!(!dir.0.join("sync.db").exists());
}

#[tokio::test]
async fn upgrades_once_and_refuses_incompatible_databases() {
    let dir = Installation::new();
    std::fs::File::create_new(dir.0.join("sync.db")).unwrap();
    assert!(database::connect(&dir.config()).await.is_err());
    let mut probe = dir.probe().await;
    sqlx::migrate!("./sqlite-migrations")
        .run_to(1, &mut probe)
        .await
        .unwrap();
    sqlx::query("INSERT INTO audit_logs(event_type) VALUES('before_upgrade')")
        .execute(&mut probe)
        .await
        .unwrap();
    for _ in 0..2 {
        let state = dir.start().await;
        assert!(database::connect(&dir.config())
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("another instance"));
        state.db.close().await;
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT max(version) FROM _sqlx_migrations")
            .fetch_one(&mut probe)
            .await
            .unwrap(),
        5
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT event_type FROM audit_logs")
            .fetch_one(&mut probe)
            .await
            .unwrap(),
        "before_upgrade"
    );
    sqlx::query("UPDATE _sqlx_migrations SET checksum=x'01' WHERE version=1")
        .execute(&mut probe)
        .await
        .unwrap();
    assert!(database::connect(&dir.config())
        .await
        .err()
        .unwrap()
        .to_string()
        .contains("migration history"));
}

#[tokio::test]
async fn concurrent_devices_share_one_quota_decision() {
    let dir = Installation::new();
    dir.init();
    let mut config = dir.config();
    config.max_account_storage_bytes = 50;
    let db = database::connect(&config).await.unwrap();
    let server = server_for(AppState::new(db, config), false);
    register(&server, ACCOUNT).await;
    let (_, a) = register_device(&server, ACCOUNT, "Laptop").await;
    let (_, b) = register_device(&server, ACCOUNT, "Phone").await;
    let ops_a = [sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), 1, 1)];
    let ops_b = [sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), 1, 1)];
    let (one, two) = tokio::join!(upload(&server, &a, &ops_a), upload(&server, &b, &ops_b));
    assert_quota_decision(one, two);
    let committed=sqlx::query_as::<_,(i64,i64,i64)>("SELECT count(*),sum(payload_bytes),max(storage_bytes) FROM sync_operations JOIN sync_stats USING(user_id)").fetch_one(&mut dir.probe().await).await.unwrap();
    assert_eq!(committed.0, 1);
    assert_eq!(committed.1, committed.2);
}

#[tokio::test]
async fn busy_writer_and_failed_batch_leave_no_partial_cursor() {
    let dir = Installation::new();
    dir.init();
    let server = server_for(dir.start().await, false);
    register(&server, ACCOUNT).await;
    let (_, token) = register_device(&server, ACCOUNT, "Laptop").await;
    let mut conn = dir.probe().await;
    let ops = [
        sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), 1, 1),
        sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), 2, 2),
    ];
    let gate = conn.begin_with("BEGIN IMMEDIATE").await.unwrap();
    upload(&server, &token, &ops)
        .await
        .assert_status_internal_server_error();
    gate.rollback().await.unwrap();
    sqlx::query("CREATE TRIGGER stop_batch BEFORE INSERT ON sync_operations WHEN NEW.device_sequence=2 BEGIN SELECT RAISE(ABORT,'injected rollback'); END").execute(&mut conn).await.unwrap();
    upload(&server, &token, &ops)
        .await
        .assert_status_internal_server_error();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sync_operations")
            .fetch_one(&mut conn)
            .await
            .unwrap(),
        0
    );
    sqlx::query("DROP TRIGGER stop_batch")
        .execute(&mut conn)
        .await
        .unwrap();
    let result = upload(&server, &token, &ops).await;
    result.assert_status_ok();
    assert_eq!(
        result.json::<Value>()["accepted"],
        json!([ops[0]["operationId"], ops[1]["operationId"]])
    );
    let page = server
        .get("/api/xenon/v1/sync/changes?cursor=0")
        .authorization_bearer(&token)
        .await
        .json::<Value>();
    for (i, op) in ops.iter().enumerate() {
        assert_eq!(page["operations"][i]["serverCursor"], i + 1);
        assert_eq!(page["operations"][i]["operationId"], op["operationId"]);
    }
}

#[tokio::test]
async fn interrupted_writer_preserves_acknowledgement_and_discards_uncommitted_erase() {
    // The child exits without dropping its SQLx connection or transaction.
    if let Some(path) = std::env::var_os("XENON_TEST_CRASH_DIR") {
        let dir = std::mem::ManuallyDrop::new(Installation(path.into()));
        let server = server_for(dir.start().await, false);
        register(&server, ACCOUNT).await;
        let (_, token) = register_device(&server, ACCOUNT, "Laptop").await;
        let op = sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), 1, 1);
        let reply = upload(&server, &token, std::slice::from_ref(&op)).await;
        assert_eq!(
            reply.json::<Value>()["accepted"],
            json!([op["operationId"]])
        );
        let mut conn = dir.probe().await;
        let mut tx = conn.begin_with("BEGIN IMMEDIATE").await.unwrap();
        assert_eq!(
            sqlx::query("DELETE FROM users")
                .execute(&mut *tx)
                .await
                .unwrap()
                .rows_affected(),
            1
        );
        std::fs::write(dir.0.join("receipt"), json!([token, op]).to_string()).unwrap();
        std::process::exit(73);
    }
    let dir = Installation::new();
    dir.init();
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .env("XENON_TEST_CRASH_DIR", &dir.0)
        .args([
            "--exact",
            "interrupted_writer_preserves_acknowledgement_and_discards_uncommitted_erase",
        ])
        .status()
        .unwrap();
    assert_eq!(child.code(), Some(73));
    let (token, op): (String, Value) =
        serde_json::from_slice(&std::fs::read(dir.0.join("receipt")).unwrap()).unwrap();
    let server = server_for(dir.start().await, false);
    let replay = upload(&server, &token, std::slice::from_ref(&op))
        .await
        .json::<Value>();
    assert_eq!(replay["duplicate"], json!([op["operationId"]]));
    assert_eq!(replay["serverCursor"], 1);
    let snapshot = server
        .get("/api/xenon/v1/sync/snapshot")
        .authorization_bearer(&token)
        .await
        .json::<Value>();
    assert_eq!(snapshot["objects"][0]["objectId"], op["objectId"]);
}

#[tokio::test]
async fn encrypted_backup_restores_compacted_state_rules_and_replay_ceiling() {
    let dir = Installation::new();
    dir.init();
    let (token, ops, expected, file) = {
        let state = dir.start().await;
        let web = server_for(state.clone(), true);
        let server = server_for(state.clone(), false);
        register(&web, ACCOUNT).await;
        let (_, token) = register_device(&server, ACCOUNT, "Laptop").await;
        let mut kept = sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), 1, 1);
        kept["encryptionVersion"] = json!(1);
        kept["payload"] = json!({"ciphertext":"opaque-snapshot-bytes"});
        let removed = Uuid::now_v7();
        let mut delete = sample_bookmark_op(Uuid::now_v7(), removed, 3, 3);
        delete["operationType"] = json!("delete");
        let ops = [
            kept,
            sample_bookmark_op(Uuid::now_v7(), removed, 2, 2),
            delete,
        ];
        let reply = upload(&server, &token, &ops).await.json::<Value>();
        assert_eq!(reply["serverCursor"], 3, "{reply}");
        server
            .get("/api/xenon/v1/sync/changes?cursor=3")
            .authorization_bearer(&token)
            .await
            .assert_status_ok();
        compaction::run_once(&state).await.unwrap();
        let mut probe = dir.probe().await;
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT snapshot_cursor FROM sync_snapshots")
                .fetch_one(&mut probe)
                .await
                .unwrap(),
            3
        );
        let expected = server
            .get("/api/xenon/v1/rulesets/self")
            .authorization_bearer(&token)
            .await
            .json::<Value>();
        assert_eq!(expected["rulesets"][0]["isDefault"], true);
        let backup = state
            .db
            .run_backup(&state.config.backup, Kind::Manual, chrono::Utc::now())
            .await
            .unwrap();
        assert!(std::fs::read(&backup.path)
            .unwrap()
            .starts_with(b"age-encryption.org/"));
        sqlx::query("DELETE FROM users")
            .execute(&mut probe)
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sync_snapshots")
                .fetch_one(&mut probe)
                .await
                .unwrap(),
            0
        );
        probe.close().await.unwrap();
        state.db.close().await;
        (token, ops, expected, backup.path)
    };
    // Discovery and retention must ignore files belonging to PostgreSQL.
    let pg_file = xenon_sync_server::backup::files::file_name(
        chrono::Utc::now() + chrono::Duration::days(1),
        Kind::Scheduled,
    );
    std::fs::write(dir.0.join(&pg_file), b"foreign backup").unwrap();
    assert_eq!(
        xenon_sync_server::backup::files::Format::Sqlite
            .list(&dir.0)
            .unwrap()[0]
            .path,
        file
    );
    let report = database::restore_backup(&dir.config(), None, |_| Ok(true))
        .await
        .unwrap();
    assert!(report.safety_backup.unwrap().exists());
    assert!(dir
        .reconcile(json!({"erasedAccounts":[],"revokedDevices":[],"retiredPasswords":[],"retiredRecoveryCodes":[]}))
        .status
        .success());
    let server = server_for(dir.start().await, false);
    let rules = server
        .get("/api/xenon/v1/rulesets/self")
        .authorization_bearer(&token)
        .await
        .json::<Value>();
    assert_eq!(rules, expected);
    let replay = upload(&server, &token, &ops).await.json::<Value>();
    assert_eq!(replay["duplicate"].as_array().unwrap().len(), 3);
    let data = server
        .get("/api/xenon/v1/sync/snapshot")
        .authorization_bearer(&token)
        .await
        .json::<Value>();
    assert_eq!(data["snapshotCursor"], 3);
    // An old device may send the exact number now allocated on a different
    // timeline. Only a client that applied this snapshot can acknowledge it.
    let stale = changes(&server, &token, 3).await;
    assert_eq!(stale.json::<Value>()["error"], "cursor_invalid");
    let generation = data["cursorGeneration"].as_str().unwrap();
    server
        .get(&format!(
            "/api/xenon/v1/sync/changes?cursor=3&cursorGeneration={generation}"
        ))
        .authorization_bearer(&token)
        .await
        .assert_status_ok();
    assert_eq!(data["objects"].as_array().unwrap().len(), 1);
    assert_eq!(data["objects"][0]["payload"], ops[0]["payload"]);
    assert_eq!(data["tombstones"][0]["objectId"], ops[1]["objectId"]);
}

#[tokio::test]
async fn expired_web_session_is_refused_and_pruned() {
    let dir = Installation::new();
    dir.init();
    let state = dir.start().await;
    let web = server_for(state.clone(), true);
    register(&web, ACCOUNT).await;
    let mut probe = dir.probe().await;
    let result = sqlx::query("UPDATE web_sessions SET expires_at='2000-01-01T00:00:00+00:00'")
        .execute(&mut probe)
        .await
        .unwrap();
    assert_eq!(result.rows_affected(), 1);
    state.web_session_cache.clear();
    web.get("/api/xenon/v1/rulesets")
        .await
        .assert_status_unauthorized();
    housekeeping::run_once(&state).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM web_sessions")
            .fetch_one(&mut probe)
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn failed_publication_reclaims_only_sqlite_partials() {
    use xenon_sync_server::backup::files::Format;

    let dir = Installation::new();
    dir.init();
    let state = dir.start().await;
    let now = chrono::DateTime::from_timestamp(1_800_000_000, 0).unwrap();
    let name = |format: Format, kind| dir.0.join(format.file_name(now, kind));
    let stale = name(Format::Sqlite, Kind::Scheduled).with_added_extension("partial");
    let other = name(Format::Postgres, Kind::Scheduled).with_added_extension("partial");
    let unrelated = dir
        .0
        .join("xenonsync-sqlite-v1-not-a-backup.sqlite.zst.age.partial");
    let target = name(Format::Sqlite, Kind::Manual);
    for path in [&stale, &other, &unrelated, &target] {
        std::fs::write(path, b"kept").unwrap();
    }

    // An existing final file forces the last publication step to fail.
    let err = state
        .db
        .run_backup(&state.config.backup, Kind::Manual, now)
        .await
        .unwrap_err();
    assert_eq!(
        err.downcast_ref::<std::io::Error>().unwrap().kind(),
        std::io::ErrorKind::AlreadyExists
    );
    assert!(
        !target.with_added_extension("partial").exists(),
        "failed write leaked its partial"
    );
    assert!(
        !stale.exists(),
        "a prior interrupted backup was left behind"
    );
    for path in [&other, &unrelated, &target] {
        assert_eq!(std::fs::read(path).unwrap(), b"kept");
    }
}

#[tokio::test]
async fn last_accepted_transition_wins() {
    let dir = Installation::new();
    dir.init();
    uploads::ordered_tombstones(&server_for(dir.start().await, false)).await;
}

async fn synced_account(dir: &Installation, ops: &[Value]) -> (AppState, TestServer, String) {
    dir.init();
    let state = dir.start().await;
    let server = server_for(state.clone(), false);
    register(&server, ACCOUNT).await;
    let (_, token) = register_device(&server, ACCOUNT, "Laptop").await;
    let response = upload(&server, &token, ops).await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["serverCursor"], ops.len());
    (state, server, token)
}

async fn changes(server: &TestServer, token: &str, cursor: i64) -> TestResponse {
    server
        .get(&format!("/api/xenon/v1/sync/changes?cursor={cursor}"))
        .authorization_bearer(token)
        .await
}

#[tokio::test]
async fn invalid_cursor_cannot_acknowledge_restored_operations() {
    let dir = Installation::new();
    let ops = [
        sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), 1, 1),
        sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), 2, 2),
    ];
    let (_state, server, token) = synced_account(&dir, &ops).await;
    changes(&server, &token, 1).await.assert_status_ok();
    assert_eq!(
        changes(&server, &token, 3).await.json::<Value>()["error"],
        "cursor_invalid"
    );
    let saved = sqlx::query_scalar::<_, i64>(
        "SELECT cursor_value FROM sync_cursors WHERE device_id IS NOT NULL",
    )
    .fetch_one(&mut dir.probe().await)
    .await
    .unwrap();
    assert_eq!(
        saved, 1,
        "invalid cursor advanced the saved acknowledgement"
    );
}

#[tokio::test]
async fn returning_device_limits_backlog_pruning() {
    let dir = Installation::new();
    let object = Uuid::now_v7();
    let create = sample_bookmark_op(Uuid::now_v7(), object, 1, 1);
    let mut delete = sample_bookmark_op(Uuid::now_v7(), object, 2, 2);
    delete["operationType"] = json!("delete");
    let (state, server, token) = synced_account(&dir, &[create, delete]).await;
    changes(&server, &token, 2).await.assert_status_ok();
    compaction::run_once(&state).await.unwrap();
    let mut conn = dir.probe().await;
    let saved = sqlx::query_scalar::<_, i64>("SELECT snapshot_cursor FROM sync_snapshots")
        .fetch_one(&mut conn)
        .await
        .unwrap();
    assert_eq!(saved, 2);
    let (_, returning) = register_device(&server, ACCOUNT, "Returning").await;
    let reply = changes(&server, &returning, 1).await;
    assert_eq!(reply.json::<Value>()["error"], "cursor_too_old");
    sqlx::query("UPDATE sync_operations SET created_at='2000-01-01T00:00:00+00:00'")
        .execute(&mut conn)
        .await
        .unwrap();
    compaction::run_once(&state).await.unwrap();
    let count = sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sync_operations")
        .fetch_one(&mut conn)
        .await
        .unwrap();
    assert_eq!(
        count, 1,
        "pruning exceeded the returning device's acknowledgement"
    );
    changes(&server, &returning, 2).await.assert_status_ok();
    compaction::run_once(&state).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sync_operations")
            .fetch_one(&mut conn)
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn snapshot_parts_restore_together_and_detect_missing_data() {
    let dir = Installation::new();
    let ops: Vec<_> = (1..=6)
        .map(|seq| {
            let mut op = sample_bookmark_op(Uuid::now_v7(), Uuid::now_v7(), seq, seq);
            op["encryptionVersion"] = json!(1);
            op["payload"] = json!({"ciphertext":"a".repeat(200_000)});
            op
        })
        .collect();
    let (state, server, token) = synced_account(&dir, &ops).await;
    changes(&server, &token, 6).await.assert_status_ok();
    compaction::run_once(&state).await.unwrap();
    let mut conn = dir.probe().await;
    let parts = sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sync_snapshots")
        .fetch_one(&mut conn)
        .await
        .unwrap();
    assert!(parts > 1, "compaction stored all objects in a single part");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sync_operations")
            .fetch_one(&mut conn)
            .await
            .unwrap(),
        0
    );
    let read = || {
        server
            .get("/api/xenon/v1/sync/snapshot")
            .authorization_bearer(&token)
    };
    let view = read().await.json::<Value>();
    assert_eq!(view["objects"].as_array().unwrap().len(), ops.len());
    assert_eq!(view["snapshotCursor"], 6);
    sqlx::query("DELETE FROM sync_snapshots WHERE rowid=(SELECT max(rowid) FROM sync_snapshots)")
        .execute(&mut conn)
        .await
        .unwrap();
    read().await.assert_status_internal_server_error();
}

impl Installation {
    async fn usage(&self) -> uploads::Usage {
        let mut conn = self.probe().await;
        let counters = sqlx::query_as(uploads::Usage::COUNTERS)
            .fetch_one(&mut conn)
            .await
            .unwrap();
        let parts: Vec<Vec<u8>> = sqlx::query_scalar(uploads::Usage::PARTS)
            .fetch_all(&mut conn)
            .await
            .unwrap();
        uploads::Usage::new(counters, &parts)
    }
}

#[tokio::test]
async fn compacted_objects_keep_their_quota() {
    let dir = Installation::new();
    dir.init();
    let mut config = dir.config();
    config.max_account_storage_bytes = 20_000;
    let db = database::connect(&config).await.unwrap();
    let state = AppState::new(db, config);
    uploads::compacted_objects_keep_their_quota(&state, || dir.usage()).await;
}

#[tokio::test]
async fn compaction_recounts_rewritten_object() {
    let dir = Installation::new();
    dir.init();
    let state = dir.start().await;
    let forget = || async {
        sqlx::query("UPDATE sync_stats SET storage_bytes = 0")
            .execute(&mut dir.probe().await)
            .await
            .unwrap();
    };
    uploads::compaction_recounts_rewritten_object(&state, || dir.usage(), forget).await;
}

#[tokio::test]
async fn unparsable_payloads_read_back() {
    let dir = Installation::new();
    dir.init();
    uploads::unparsable_payloads_read_back(&dir.start().await).await;
}

#[tokio::test]
async fn unsupported_json_is_refused() {
    let dir = Installation::new();
    dir.init();
    uploads::unsupported_json_is_refused(&dir.start().await).await;
}

#[tokio::test]
async fn independent_installations_cannot_share_backup_retention() {
    let one = Installation::new();
    let two = Installation::new();
    one.init();
    two.init();
    let first = one.start().await;
    first
        .db
        .run_backup(&first.config.backup, Kind::Scheduled, chrono::Utc::now())
        .await
        .unwrap();
    let mut wrong = two.config();
    wrong.backup.dir = one.0.clone();
    let error = database::connect(&wrong).await.err().map(|e| e.to_string());
    assert!(
        error.is_some_and(|e| e.contains("another SQLite installation")),
        "shared backup directory accepted"
    );
    assert!(database::restore_backup(&wrong, None, |_| Ok(true))
        .await
        .is_err());
}

impl Installation {
    fn reconcile(&self, record: Value) -> std::process::Output {
        let path = self.0.join("recovery.json");
        std::fs::write(&path, record.to_string()).unwrap();
        self.command("reconcile-sqlite").arg(path).output().unwrap()
    }
}

#[tokio::test]
async fn restored_installation_waits_for_erasure_and_revocation_records() {
    let dir = Installation::new();
    dir.init();
    let state = dir.start().await;
    let server = server_for(state.clone(), true);
    register(&server, "erased@example.com").await;
    register(&server, ACCOUNT).await;
    let (device, token) = register_device(&server, ACCOUNT, "Lost").await;
    let erased =
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM users WHERE email='erased@example.com'")
            .fetch_one(&mut dir.probe().await)
            .await
            .unwrap();
    state
        .db
        .run_backup(&state.config.backup, Kind::Manual, chrono::Utc::now())
        .await
        .unwrap();
    state.db.close().await;
    database::restore_backup(&dir.config(), None, |_| Ok(true))
        .await
        .unwrap();
    let blocked = || async {
        database::connect(&dir.config())
            .await
            .err()
            .is_some_and(|err| err.to_string().contains("reconcile-sqlite"))
    };
    assert!(
        blocked().await,
        "restored data was available without reconciliation"
    );
    assert!(!dir
        .reconcile(json!({"erasedAccounts":[erased]}))
        .status
        .success());
    assert!(blocked().await);
    let incomplete = dir.reconcile(json!({"erasedAccounts":[erased],"revokedDevices":[device]}));
    assert!(
        !incomplete.status.success(),
        "missing credential retirement record reopened the database"
    );
    assert!(blocked().await);
    let retained = sqlx::query_scalar::<_, Uuid>("SELECT id FROM users WHERE email=$1")
        .bind(ACCOUNT)
        .fetch_one(&mut dir.probe().await)
        .await
        .unwrap();
    let applied = dir.reconcile(json!({
        "erasedAccounts":[erased],"revokedDevices":[device],
        "retiredPasswords":[retained],"retiredRecoveryCodes":[retained]
    }));
    assert!(
        applied.status.success(),
        "{}",
        String::from_utf8_lossy(&applied.stderr)
    );
    let restarted = server_for(dir.start().await, false);
    changes(&restarted, &token, 0)
        .await
        .assert_status_unauthorized();
    let counts=sqlx::query_as::<_,(i64,i64,i64)>("SELECT (SELECT count(*) FROM users WHERE id=$1), (SELECT count(*) FROM web_sessions), (SELECT count(*) FROM device_credentials WHERE revoked_at IS NULL)").bind(erased).fetch_one(&mut dir.probe().await).await.unwrap();
    assert_eq!(counts, (0, 0, 0));
    let cleared = sqlx::query_scalar::<_, bool>(
        "SELECT password_hash='' AND recovery_auth_hash='' AND recovery_code_confirmed_at IS NULL
         FROM users WHERE id=$1",
    )
    .bind(retained)
    .fetch_one(&mut dir.probe().await)
    .await
    .unwrap();
    assert!(
        cleared,
        "retired verifiers must not survive on the retained account"
    );
}

#[tokio::test]
async fn interrupted_directory_claim_is_retryable() {
    let dir = Installation::new();
    dir.init();
    // A previous writer lost power before a complete ID reached disk.
    std::fs::write(dir.0.join(".xenonsync-sqlite-backup.lock"), b"short").unwrap();
    let partial = dir.0.join(".xenonsync-sqlite-owner.partial");
    std::fs::write(&partial, b"short").unwrap();
    let connection = database::connect(&dir.config()).await;
    assert!(
        connection.is_ok(),
        "an interrupted first directory claim blocked startup"
    );
    connection.unwrap().close().await;
    assert!(!partial.exists(), "unpublished owner survived retry");
    dir.start().await.db.close().await;
}
