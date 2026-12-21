use serde_json::json;
use uuid::Uuid;
pub fn sample_bookmark_op(
    op_id: Uuid,
    object_id: Uuid,
    seq: i64,
    lamport: i64,
) -> serde_json::Value {
    json!({
        "operationId": op_id,
        "deviceSequence": seq,
        "lamportTimestamp": lamport,
        "objectType": "bookmark",
        "objectId": object_id,
        "operationType": "create",
        "encryptionVersion": 0,
        "payload": { "title": "Example", "url": "https://example.com", "parent": null, "position": "a0" }
    })
}

pub fn assert_quota_decision(a: axum_test::TestResponse, b: axum_test::TestResponse) {
    a.assert_status_ok();
    b.assert_status_ok();
    let mut outcomes = [a.json::<serde_json::Value>(), b.json()];
    outcomes.sort_by_key(|body| body["accepted"].as_array().unwrap().len());
    assert_eq!(
        outcomes[0]["rejected"][0]["reason"], "storage_quota_exceeded",
        "{outcomes:?}"
    );
    assert_eq!(outcomes[1]["accepted"].as_array().unwrap().len(), 1);
    for body in outcomes {
        assert_eq!(body["serverCursor"], 1);
    }
}

pub async fn ordered_tombstones(server: &axum_test::TestServer) {
    let email = "order@example.com";
    crate::storage::register(server, email).await;
    let (_, token) = crate::storage::register_device(server, email, "Laptop").await;
    let (first, second) = (Uuid::now_v7(), Uuid::now_v7());
    let op = |object, seq, kind: &str| {
        let mut value = sample_bookmark_op(Uuid::now_v7(), object, seq, seq);
        value["operationType"] = json!(kind);
        value
    };
    for ops in [
        vec![
            op(first, 1, "create"),
            op(second, 2, "create"),
            op(first, 3, "delete"),
        ],
        vec![
            op(first, 4, "restore"),
            op(first, 5, "delete"),
            op(second, 6, "delete"),
            op(second, 7, "restore"),
        ],
    ] {
        let reply = server
            .post("/api/xenon/v1/sync/operations")
            .add_header("x-protocol-version", "1")
            .authorization_bearer(&token)
            .json(&json!({"operations":ops}))
            .await;
        reply.assert_status_ok();
        assert_eq!(
            reply.json::<serde_json::Value>()["accepted"]
                .as_array()
                .unwrap()
                .len(),
            ops.len()
        );
    }
    let view = server
        .get("/api/xenon/v1/sync/snapshot")
        .authorization_bearer(&token)
        .await
        .json::<serde_json::Value>();
    assert_eq!(
        view["tombstones"],
        json!([{"objectId":first,"objectType":"bookmark"}])
    );
    assert_eq!(view["objects"][0]["objectId"], json!(second));
}

/// Downloads twice so the server records the ack (docs/protocol.md §4.4),
/// like `sync_device` in `compaction_flow.rs`.
pub async fn sync_device(server: &axum_test::TestServer, token: &str) {
    sync_device_from(server, token, 0).await;
}

/// Downloads every page after `cursor`, then once more from the end, so the
/// server records the ack.
async fn sync_device_from(server: &axum_test::TestServer, token: &str, mut cursor: i64) {
    loop {
        let res = server
            .get(&format!("/api/xenon/v1/sync/changes?cursor={cursor}"))
            .authorization_bearer(token)
            .await;
        res.assert_status_ok();
        let next = res.json::<serde_json::Value>()["nextCursor"]
            .as_i64()
            .unwrap();
        if next == cursor {
            return;
        }
        cursor = next;
    }
}

/// What an account occupies after compaction, read straight from storage.
pub struct Usage {
    /// `sync_stats.storage_bytes`.
    pub counter: i64,
    /// Payload bytes of the operations still in the log.
    pub log: i64,
    /// Uncompressed size of the stored snapshot parts.
    pub snapshot: i64,
}

impl Usage {
    /// The counter and the log's payload bytes, on either backend.
    pub const COUNTERS: &str = "SELECT (SELECT storage_bytes FROM sync_stats), \
         CAST((SELECT COALESCE(SUM(payload_bytes), 0) FROM sync_operations) AS BIGINT)";
    pub const PARTS: &str = "SELECT data FROM sync_snapshots";

    pub fn new((counter, log): (i64, i64), parts: &[Vec<u8>]) -> Self {
        Self {
            counter,
            log,
            snapshot: Self::snapshot_size(parts),
        }
    }

    fn snapshot_size(parts: &[Vec<u8>]) -> i64 {
        use std::io::Read;
        parts
            .iter()
            .map(|part| {
                let mut json = Vec::new();
                flate2::read::GzDecoder::new(part.as_slice())
                    .read_to_end(&mut json)
                    .unwrap();
                json.len() as i64
            })
            .sum()
    }
}

/// An encrypted operation with a 1 KiB ciphertext.
fn sealed_op(
    object_type: &str,
    object_id: Uuid,
    operation_type: &str,
    seq: i64,
) -> serde_json::Value {
    json!({
        "operationId": Uuid::now_v7(),
        "deviceSequence": seq,
        "lamportTimestamp": seq,
        "objectType": object_type,
        "objectId": object_id,
        "operationType": operation_type,
        "encryptionVersion": 1,
        "payload": { "v": 2, "keyVersion": 1, "alg": "xchacha20poly1305", "nonce": "AAAA", "ciphertext": "a".repeat(1024) }
    })
}

async fn upload_accepted(
    server: &axum_test::TestServer,
    token: &str,
    ops: &[serde_json::Value],
) -> serde_json::Value {
    let reply = server
        .post("/api/xenon/v1/sync/operations")
        .add_header("x-protocol-version", "1")
        .authorization_bearer(token)
        .json(&json!({"operations":ops}))
        .await;
    reply.assert_status_ok();
    reply.json()
}

pub async fn one_account(server: &axum_test::TestServer, email: &str) -> String {
    crate::storage::register(server, email).await;
    crate::storage::register_device(server, email, "Laptop")
        .await
        .1
}

/// Distinct objects that fill the quota still fill it once compacted
/// (XSYNC-62). Expects the only account of `state`, whose quota is below
/// 30 KiB.
pub async fn compacted_objects_keep_their_quota<F>(
    state: &xenon_sync_server::state::AppState,
    usage: impl Fn() -> F,
) where
    F: std::future::Future<Output = Usage>,
{
    let server = crate::storage::server_for(state.clone(), false);
    let token = one_account(&server, "quota@example.com").await;
    let ops: Vec<_> = (1..=30)
        .map(|seq| sealed_op("bookmark", Uuid::now_v7(), "create", seq))
        .collect();
    let reply = upload_accepted(&server, &token, &ops).await;
    assert_eq!(reply["accepted"].as_array().unwrap().len(), ops.len());
    sync_device(&server, &token).await;
    xenon_sync_server::sync::compaction::run_once(state)
        .await
        .unwrap();

    let used = usage().await;
    assert_eq!(used.log, 0, "compaction left operations behind");
    assert_eq!(used.counter, used.log + used.snapshot);
    assert!(used.counter >= state.config.max_account_storage_bytes);
    let stats = server
        .get("/api/xenon/v1/sync/stats")
        .authorization_bearer(&token)
        .await
        .json::<serde_json::Value>();
    assert_eq!(stats["storageBytes"], used.counter);

    let next = [sealed_op("bookmark", Uuid::now_v7(), "create", 31)];
    let reply = upload_accepted(&server, &token, &next).await;
    assert_eq!(
        reply["rejected"][0]["reason"], "storage_quota_exceeded",
        "{reply}"
    );
}

/// An object rewritten many times costs about one payload once compacted,
/// and compaction corrects a counter that drifted to 0 (XSYNC-62). Expects
/// the only account of `state`; `forget` sets its counter to 0.
pub async fn compaction_recounts_rewritten_object<F, G>(
    state: &xenon_sync_server::state::AppState,
    usage: impl Fn() -> F,
    forget: impl Fn() -> G,
) where
    F: std::future::Future<Output = Usage>,
    G: std::future::Future<Output = ()>,
{
    let server = crate::storage::server_for(state.clone(), false);
    let token = one_account(&server, "rewrite@example.com").await;
    let object = Uuid::now_v7();
    // Two rounds of 250: each is past compaction's 200-operation threshold.
    let mut seq = 0;
    for round in 0..2 {
        if round == 1 {
            forget().await;
        }
        let ops: Vec<_> = (0..250)
            .map(|_| {
                seq += 1;
                sealed_op("extensionStorageEntry", object, "set", seq)
            })
            .collect();
        upload_accepted(&server, &token, &ops).await;
        sync_device_from(&server, &token, seq - 250).await;
        xenon_sync_server::sync::compaction::run_once(state)
            .await
            .unwrap();

        let used = usage().await;
        assert_eq!(used.log, 0, "compaction left operations behind");
        assert!(used.snapshot > 1024, "the snapshot holds the object");
        assert_eq!(used.counter, used.snapshot, "round {round}");
        assert!(
            used.counter < 2 * 1024 + 512,
            "round {round}: {}",
            used.counter
        );
    }
}

/// One operation as `/changes` and `/snapshot` return it, with its payload
/// kept as the server sent it: a `Value` refuses some of these payloads.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawOperation {
    object_id: Uuid,
    payload: Box<serde_json::value::RawValue>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawChanges {
    operations: Vec<RawOperation>,
    next_cursor: i64,
}

#[derive(serde::Deserialize)]
struct RawSnapshot {
    objects: Vec<RawOperation>,
}

/// JSON nested past `serde_json::Value`'s depth limit, and an integer past
/// `f64`, both of which an upload accepts.
pub fn unparsable_payloads() -> Vec<String> {
    vec![
        format!("{}{}", "[".repeat(200), "]".repeat(200)),
        format!(r#"{{"n":1{}}}"#, "0".repeat(399)),
    ]
}

/// Uploads one operation per payload, each written into the request as is,
/// on a fresh object whose id is also the operation's. Returns the reply
/// and each payload's object.
pub async fn upload_raw(
    server: &axum_test::TestServer,
    token: &str,
    payloads: &[String],
) -> (axum_test::TestResponse, Vec<(Uuid, String)>) {
    let sent: Vec<(Uuid, String)> = payloads
        .iter()
        .map(|payload| (Uuid::now_v7(), payload.clone()))
        .collect();
    let ops: Vec<String> = sent
        .iter()
        .enumerate()
        .map(|(i, (object, payload))| {
            json!({
                "operationId": object,
                "deviceSequence": i + 1,
                "lamportTimestamp": i + 1,
                "objectType": "extensionStorageEntry",
                "objectId": object,
                "operationType": "set",
                "encryptionVersion": 1,
                "payload": "PAYLOAD",
            })
            .to_string()
            .replace(r#""PAYLOAD""#, payload)
        })
        .collect();
    let reply = server
        .post("/api/xenon/v1/sync/operations")
        .add_header("x-protocol-version", "1")
        .authorization_bearer(token)
        .content_type("application/json")
        .text(format!(r#"{{"operations":[{}]}}"#, ops.join(",")))
        .await;
    (reply, sent)
}

/// Every page of `/changes` from the start. Downloading a page also
/// acknowledges it, so compaction can run.
pub async fn download_raw(server: &axum_test::TestServer, token: &str) -> Vec<RawOperation> {
    let mut cursor = 0;
    let mut downloaded = Vec::new();
    loop {
        let res = server
            .get(&format!("/api/xenon/v1/sync/changes?cursor={cursor}"))
            .authorization_bearer(token)
            .await;
        res.assert_status_ok();
        let page: RawChanges = serde_json::from_slice(res.as_bytes()).unwrap();
        downloaded.extend(page.operations);
        if page.next_cursor == cursor {
            return downloaded;
        }
        cursor = page.next_cursor;
    }
}

/// `operations` hold exactly the `sent` payloads. They compare as text,
/// less the spaces PostgreSQL adds, so they must hold no strings.
pub fn assert_returned(operations: &[RawOperation], sent: &[(Uuid, String)], source: &str) {
    assert_eq!(operations.len(), sent.len(), "{source}");
    for (object, payload) in sent {
        let got = operations
            .iter()
            .find(|op| op.object_id == *object)
            .unwrap_or_else(|| panic!("{source} lost {object}"))
            .payload
            .get();
        assert!(
            got.replace(' ', "") == *payload,
            "{source} returned {} for {payload}",
            got.chars().take(80).collect::<String>()
        );
    }
}

/// The payloads of [`unparsable_payloads`] read back from `/changes`,
/// `/snapshot` and a compacted snapshot (XSYNC-66). Expects the only
/// account of `state`.
pub async fn unparsable_payloads_read_back(state: &xenon_sync_server::state::AppState) {
    let server = crate::storage::server_for(state.clone(), false);
    let token = one_account(&server, "raw@example.com").await;
    let (reply, sent) = upload_raw(&server, &token, &unparsable_payloads()).await;
    reply.assert_status_ok();
    assert_eq!(
        reply.json::<serde_json::Value>()["accepted"]
            .as_array()
            .unwrap()
            .len(),
        sent.len()
    );

    let snapshot = || async {
        let res = server
            .get("/api/xenon/v1/sync/snapshot")
            .authorization_bearer(&token)
            .await;
        res.assert_status_ok();
        serde_json::from_slice::<RawSnapshot>(res.as_bytes())
            .unwrap()
            .objects
    };

    assert_returned(&download_raw(&server, &token).await, &sent, "/changes");
    assert_returned(&snapshot().await, &sent, "/snapshot");

    xenon_sync_server::sync::compaction::run_once(state)
        .await
        .unwrap();
    // Compaction stored a snapshot and pruned the log it covers.
    server
        .get("/api/xenon/v1/sync/changes?cursor=0")
        .authorization_bearer(&token)
        .await
        .assert_status(axum::http::StatusCode::CONFLICT);
    assert_returned(&snapshot().await, &sent, "/snapshot after compaction");
}

/// JSON that PostgreSQL's `jsonb` cannot hold is refused per operation on
/// either backend, and the rest of its batch is accepted (XSYNC-79).
/// Expects the only account of `state`.
pub async fn unsupported_json_is_refused(state: &xenon_sync_server::state::AppState) {
    let server = crate::storage::server_for(state.clone(), false);
    let token = one_account(&server, "unsupported@example.com").await;
    let payloads = [
        r#"{"a":1}"#.to_owned(),
        r#"{"s":"a\u0000b"}"#.to_owned(),
        // One digit past PostgreSQL's numeric limit of 131,072.
        format!("[1{}]", "0".repeat(131_072)),
    ];
    let (reply, sent) = upload_raw(&server, &token, &payloads).await;
    reply.assert_status_ok();
    let body = reply.json::<serde_json::Value>();
    assert_eq!(body["accepted"], json!([sent[0].0]), "{body}");
    assert_eq!(
        body["rejected"],
        json!([
            { "operationId": sent[1].0, "reason": "payload_unsupported_json" },
            { "operationId": sent[2].0, "reason": "payload_unsupported_json" },
        ]),
        "{body}"
    );
}
