//! S2-4 tests: sending, retry, inbound apply, pagination, sync, requests,
//! blocks, and receipts. Mock transport only.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use keel_contracts::error::ErrorCode;
use keel_contracts::messaging::{
    AvatarSource, BlockListRequest, BlockListResponse, BlockRequest, ConversationListResponse,
    DeliveryStatus, MessageAckRequest, MessageDirection, MessageFailureKind, MessageKind,
    MessageListRequest, MessagePeerGetRequest, MessageRetryRequest, MessageRevealRequest,
    MessageSendRequest, MessageStatus, PeerProfileGetRequest, ProfileSetRequest, Relation,
    RelationsSyncRequest, RequestAcceptRequest, RequestListResponse, RequestRejectRequest,
    SyncPullRequest,
};
use keel_contracts::push::{NotificationPermission, PushState};
use keel_contracts::settings::{SettingsPatch, SettingsUpdateRequest};
use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
use keel_core::keys::comm_key;
use keel_core::{KeyPair, Mnemonic, envelope};
use serde_json::{Value, json};

use super::LoginBoundary;
use super::MessagingService;
use super::ReadyOrigin;
use super::error::{TransportError, UnansweredKind};
use super::events::{MessagingEvent, MessagingEventSink};
use super::http;
use super::messages::{InboundFailure, TerminalReason};
use super::profile::effective_avatar;
use super::rows;
use super::tokens::RefreshTokenStore;
use super::transport::{HttpRequest, HttpResponse, HttpTransport, MockHttp};
use crate::StorageGate;
use crate::store::FileStore;
use crate::{BiometricSnapshot, SessionEnv, VaultSession};

const PASSWORD: &str = "correct horse battery staple";
const FAR_FUTURE: u64 = 4_000_000_000_000;
const PEER_MNEMONIC: [u8; 16] = [0x22; 16];

struct Env;

impl SessionEnv for Env {
    fn biometric(&self) -> BiometricSnapshot {
        BiometricSnapshot {
            availability: BiometricAvailability::Unsupported,
            strong: false,
        }
    }

    fn push_state(&self) -> PushState {
        PushState {
            enabled: false,
            permission: NotificationPermission::Undetermined,
            token_available: false,
        }
    }

    fn push_registration(&self) -> Option<crate::PushRegistration> {
        None
    }

    fn delete_biometric(&self, _blob_ref: &str) -> bool {
        true
    }
}

struct TestDir(PathBuf);

impl TestDir {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("keel-msg-stage-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Collector(std::sync::Mutex<Vec<MessagingEvent>>);

impl Collector {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn events(&self) -> Vec<MessagingEvent> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

impl MessagingEventSink for Collector {
    fn emit(&self, event: MessagingEvent) {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(event);
    }
}

struct Harness {
    vault: Arc<VaultSession>,
    service: Arc<MessagingService>,
    mock: Arc<MockHttp>,
    events: Arc<Collector>,
    /// One fence per data directory; simulated restarts reuse it.
    gate: Arc<StorageGate>,
    _dir: TestDir,
}

struct ManualClock(AtomicU64);

impl ManualClock {
    fn new(now_ms: u64) -> Arc<Self> {
        Arc::new(Self(AtomicU64::new(now_ms)))
    }

    fn set(&self, now_ms: u64) {
        self.0.store(now_ms, Ordering::SeqCst);
    }

    fn advance(&self, delta_ms: u64) {
        let current = self.0.load(Ordering::SeqCst);
        self.0
            .store(current.saturating_add(delta_ms), Ordering::SeqCst);
    }
}

impl super::clock::Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }

    fn monotonic_ms(&self) -> u64 {
        0
    }
}

fn harness(name: &str, network: bool) -> Harness {
    harness_with_clock(name, network, Arc::new(super::clock::SystemClock::new()))
}

fn harness_with_clock(name: &str, network: bool, clock: Arc<dyn super::clock::Clock>) -> Harness {
    let dir = TestDir::new(name);
    let vault = Arc::new(VaultSession::new(
        FileStore::new(dir.path().join("keystore.v1")),
        Arc::new(Env),
    ));
    let words = Mnemonic::from_entropy(&[0u8; 16])
        .expect("mnemonic")
        .phrase()
        .expect("phrase")
        .split(' ')
        .map(str::to_owned)
        .collect();
    vault
        .import(VaultImportRequest {
            words,
            password: PASSWORD.to_string(),
        })
        .expect("import");
    if network {
        assert!(vault.network_enable().expect("enable").enabled);
    }
    let mock = Arc::new(MockHttp::new());
    let events = Collector::new();
    let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
    let service = MessagingService::open_ready(
        Arc::clone(&vault),
        dir.path().join("messages.db"),
        "https://api.test",
        Arc::clone(&mock) as Arc<dyn HttpTransport>,
        Arc::new(super::tokens::MemoryTokenStore::new())
            as Arc<dyn super::tokens::RefreshTokenStore>,
        clock,
        Arc::clone(&gate),
        ReadyOrigin::CommitOrImport,
        LoginBoundary::Resume,
        Arc::new(
            crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
        ),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
    )
    .expect("service");
    Harness {
        vault,
        service: Arc::new(service),
        mock,
        events,
        gate,
        _dir: dir,
    }
}

fn peer() -> (KeyPair, String) {
    peer_with(PEER_MNEMONIC)
}

fn peer_with(entropy: [u8; 16]) -> (KeyPair, String) {
    let key = comm_key(&Mnemonic::from_entropy(&entropy).expect("mnemonic")).expect("comm");
    let address = keel_core::address::of_key(&key).expect("address");
    (key, address)
}

fn own_address(harness: &Harness) -> String {
    harness.vault.chat_address().expect("own address")
}

fn set_local_block_direct(harness: &Harness, peer: &str, blocked_at: u64, marker: bool) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO local_blocks (peer, blocked_at, updated_at) VALUES (?1, ?2, 1) \
                 ON CONFLICT(peer) DO UPDATE SET blocked_at = excluded.blocked_at, updated_at = 1",
                rusqlite::params![peer, blocked_at as i64],
            )?;
            if marker {
                connection.execute(
                    "INSERT OR IGNORE INTO block_cleanup_pending (peer, marker_id) VALUES (?1, 'test-marker')",
                    [peer],
                )?;
            }
            Ok(())
        })
        .expect("seed local block");
}

fn clear_local_block_direct(harness: &Harness, peer: &str) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute("DELETE FROM local_blocks WHERE peer = ?1", [peer])?;
            Ok(())
        })
        .expect("clear local block");
}

fn login_challenge_response() -> Vec<u8> {
    json!({
        "challengeId": "challenge-1",
        "challenge": http::base64url_encode(&[0x5A; 32]),
        "iat": 1_700_000_000u64,
        "expiresAt": FAR_FUTURE,
        "purpose": "login",
    })
    .to_string()
    .into_bytes()
}

fn login_credentials_response(address: &str) -> Vec<u8> {
    json!({
        "address": address,
        "accessToken": "access-1",
        "accessExpiresAt": FAR_FUTURE,
        "refreshToken": "refresh-1",
        "refreshExpiresAt": FAR_FUTURE,
        "isNewAccount": false,
    })
    .to_string()
    .into_bytes()
}

async fn login_service(harness: &Harness, service: &MessagingService) {
    harness.mock.push(200, login_challenge_response());
    harness
        .mock
        .push(200, login_credentials_response(&own_address(harness)));
    service
        .session_login(keel_contracts::messaging::SessionLoginRequest {})
        .await
        .expect("login");
}

async fn login(harness: &Harness) {
    login_service(harness, &harness.service).await;
}

fn accepted(server_seq: u64) -> impl Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static {
    move |request| {
        let body: Value =
            serde_json::from_slice(request.body.as_deref().expect("body")).expect("json");
        let wire = http::base64url_decode(body["envelope"].as_str().expect("envelope"))
            .expect("base64url");
        let envelope = envelope::decode(&wire).expect("envelope decode");
        HttpResponse {
            status: 202,
            body: json!({
                "id": http::base64url_encode(&envelope.header.id),
                "serverSeq": server_seq,
                "receivedAt": 100u64,
            })
            .to_string()
            .into_bytes(),
            retry_after_ms: None,
        }
    }
}

fn send_request(peer_address: &str, client_id: &str, text: &str) -> MessageSendRequest {
    MessageSendRequest {
        to: peer_address.to_owned(),
        client_id: client_id.to_owned(),
        kind: MessageKind::Text,
        text: Some(text.to_owned()),
        attachments: None,
        reply_to: None,
    }
}

fn unanswered_timeout() -> TransportError {
    TransportError::Unanswered {
        kind: UnansweredKind::Timeout,
    }
}

fn blocked_server_error() -> TransportError {
    TransportError::server(403, Some("blocked"), None)
}

fn peer_table_count(harness: &Harness, table: &str, peer: &str) -> i64 {
    let sql = format!("SELECT COUNT(*) FROM {table} WHERE peer = ?1");
    let peer = peer.to_owned();
    harness
        .service
        .db()
        .with_connection(move |connection| {
            Ok(connection.query_row(&sql, [peer.as_str()], |row| row.get(0))?)
        })
        .expect("count")
}

fn row_failure_kind(harness: &Harness, id: &str) -> Option<String> {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT failure_kind FROM messages WHERE id = ?1",
                [id],
                |row| row.get(0),
            )?)
        })
        .expect("failure kind")
}

fn seed_pending_local_rows(harness: &Harness, peer: &str, id: &str) {
    insert_test_message_row(harness, id, peer, rows::DIRECTION_OUT, 1, None, false);
    let peer = peer.to_owned();
    let id = id.to_owned();
    harness
        .service
        .db()
        .with_connection(move |connection| {
            connection.execute(
                "UPDATE messages SET status = 'failed', failure_kind = 'network' \
                 WHERE id = ?1 AND peer = ?2",
                rusqlite::params![id, peer],
            )?;
            connection.execute(
                "INSERT INTO client_id_map (peer, client_id, message_id) VALUES (?1, ?2, ?3)",
                rusqlite::params![peer, format!("client-{id}"), id],
            )?;
            connection.execute(
                "INSERT OR REPLACE INTO conversation_prefs \
                 (peer, pinned, folded, marked_unread, hidden_at, deleted_through_server_seq) \
                 VALUES (?1, 1, 0, 0, NULL, 0)",
                [peer.as_str()],
            )?;
            Ok(())
        })
        .expect("seed pending rows");
}

/// Answers a receipt query by echoing every requested id with `status`, so the
/// generated message id does not have to be known before the send.
fn statuses_echo(
    status: &'static str,
) -> impl Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static {
    move |request| {
        let body: Value =
            serde_json::from_slice(request.body.as_deref().expect("body")).expect("json");
        let statuses: Vec<Value> = body["ids"]
            .as_array()
            .expect("ids")
            .iter()
            .map(|id| json!({"id": id, "status": status}))
            .collect();
        HttpResponse {
            status: 200,
            body: json!({"statuses": statuses}).to_string().into_bytes(),
            retry_after_ms: None,
        }
    }
}

fn statuses_empty() -> HttpResponse {
    HttpResponse {
        status: 200,
        body: json!({"statuses": []}).to_string().into_bytes(),
        retry_after_ms: None,
    }
}

fn failed_membership() -> HttpResponse {
    HttpResponse {
        status: 403,
        body: json!({ "error": { "code": "membership_required" } })
            .to_string()
            .into_bytes(),
        retry_after_ms: None,
    }
}

fn message_id_for(harness: &Harness, address: &str) -> String {
    harness
        .service
        .message_list(MessageListRequest {
            address: address.to_owned(),
            before_seq: None,
            limit: 10,
        })
        .expect("list")
        .messages
        .first()
        .expect("row")
        .id
        .clone()
}

/// Leaves a `failed` row with `failure_kind = 'network'`: the send times out
/// and the receipt query finds the mock exhausted.
async fn network_failed_send(harness: &Harness, address: &str, client_id: &str) -> String {
    harness.mock.push_error(unanswered_timeout());
    let error = harness
        .service
        .message_send(send_request(address, client_id, "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    message_id_for(harness, address)
}

/// Leaves a `failed` row with `failure_kind = 'terminal'` and no reconcile.
async fn terminal_failed_send(harness: &Harness, address: &str, client_id: &str) -> String {
    harness.mock.push_response(failed_membership());
    let error = harness
        .service
        .message_send(send_request(address, client_id, "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::MembershipRequired);
    message_id_for(harness, address)
}

fn row_status(harness: &Harness, id: &str) -> String {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(
                connection.query_row("SELECT status FROM messages WHERE id = ?1", [id], |row| {
                    row.get(0)
                })?,
            )
        })
        .expect("status")
}

fn wire_envelope(request: &HttpRequest) -> envelope::Envelope {
    let body: Value = serde_json::from_slice(request.body.as_deref().expect("body")).expect("json");
    let wire =
        http::base64url_decode(body["envelope"].as_str().expect("envelope")).expect("base64url");
    envelope::decode(&wire).expect("decode")
}

/// Builds a peer→self inbound media envelope for `media-in` and returns its
/// sealed bytes plus the ciphertext the download endpoint serves.
fn inbound_media_object(harness: &Harness) -> (Vec<u8>, Vec<u8>) {
    inbound_media_object_for(harness, "media-in", 0x77)
}

fn inbound_media_object_for(harness: &Harness, media_id: &str, tag: u8) -> (Vec<u8>, Vec<u8>) {
    let (peer_key, peer_address) = peer();
    let key = [0x44u8; 32];
    let sealed = keel_core::media_stream::encrypt(&key, &[9u8; 5], |_, _| {}).expect("encrypt");
    let attachment = keel_core::envelope::InnerAttachment {
        attachment_id: format!("att-{tag:02x}"),
        variant: 0,
        media_id: media_id.into(),
        content_key: key,
        header: sealed.header.to_vec(),
        ciphertext_size: sealed.ciphertext.len() as u64,
        plaintext_sha256: Some(sealed.plaintext_sha256),
        mime: "image/jpeg".into(),
        width: None,
        height: None,
        duration_ms: None,
        filename: None,
        chunk_bytes: sealed.chunk_bytes,
        chunks: sealed.chunks,
    };
    let inner = envelope::media_inner(
        envelope::INNER_IMAGE,
        None,
        std::slice::from_ref(&attachment),
    );
    let own_key = harness.vault.comm_public_key().expect("own key");
    let sealed_envelope = envelope::seal(
        &peer_key,
        &peer_address,
        &own_address(harness),
        &own_key,
        [tag; 16],
        1_000,
        envelope::KIND_MEDIA,
        &inner,
    )
    .expect("seal");
    let ciphertext = sealed.ciphertext.to_vec();
    (envelope::encode(&sealed_envelope), ciphertext)
}

#[tokio::test]
async fn sending_encrypts_the_wire_and_keeps_a_retryable_encrypted_copy() {
    let harness = harness("send", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness.mock.push_fn(accepted(5));

    let response = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello peer"))
        .await
        .expect("send");
    assert_eq!(response.status, MessageStatus::Sent);
    assert!(response.sent_at.is_some());
    assert_eq!(
        harness
            .events
            .events()
            .iter()
            .filter(|event| matches!(event, MessagingEvent::RelationUpdated(_)))
            .count(),
        1,
        "starting a request must notify the UI"
    );

    let requests = harness.mock.requests();
    assert_eq!(requests.len(), 3);
    let envelope = wire_envelope(&requests[2]);
    assert_eq!(envelope.header.from, own_address(&harness));
    assert_eq!(envelope.header.to, peer_address);
    assert_eq!(http::base64url_encode(&envelope.header.id), response.id);

    let sender_public = harness.vault.comm_public_key().expect("own key");
    let (_, inner) = envelope::open(&peer_key, &sender_public, &envelope).expect("peer decrypts");
    match envelope::parse_inner(&inner).expect("inner") {
        envelope::InnerPayload::Text(text) => assert_eq!(text, "hello peer"),
        other => panic!("unexpected payload: {other:?}"),
    }

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].status, MessageStatus::Sent);
    assert_eq!(listed.messages[0].text.as_deref(), Some("hello peer"));
    assert_eq!(listed.messages[0].server_seq, Some(5));
    assert_eq!(listed.messages[0].client_id.as_deref(), Some("client-1"));

    // The local blob is LSK ciphertext, not the plaintext.
    let blob: Vec<u8> = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT local_blob FROM messages WHERE id = ?1",
                [response.id.as_str()],
                |row| row.get(0),
            )?)
        })
        .expect("blob");
    assert!(!blob.windows(10).any(|window| window == b"hello peer"));

    // The server's `receivedAt` is persisted alongside the accepted message.
    let received_at: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT received_at FROM messages WHERE id = ?1",
                [response.id.as_str()],
                |row| row.get(0),
            )?)
        })
        .expect("received_at");
    assert_eq!(received_at, 100);
}

#[tokio::test]
async fn a_repeated_client_id_reuses_the_stored_row() {
    let harness = harness("client-id", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));

    let first = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("first");
    let second = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("second");
    assert_eq!(first.id, second.id);
    assert_eq!(harness.mock.requests().len(), 3, "no extra send request");
}

#[tokio::test]
async fn a_failed_send_stays_retryable_with_the_same_id() {
    let harness = harness("retry", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness.mock.push_error(TransportError::Offline);

    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "retry me"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages[0].status, MessageStatus::Failed);
    let id = listed.messages[0].id.clone();

    harness.mock.push_fn(accepted(9));
    let retried = harness
        .service
        .message_retry(MessageRetryRequest { id: id.clone() })
        .await
        .expect("retry");
    assert_eq!(retried.id, id);
    assert_eq!(retried.status, MessageStatus::Sent);

    let requests = harness.mock.requests();
    assert_eq!(requests.len(), 5);
    // The failed send is followed by the receipt query, then the retry.
    assert!(requests[3].url.ends_with("/v1/messages/status"));
    let envelope = wire_envelope(&requests[4]);
    assert_eq!(http::base64url_encode(&envelope.header.id), id);
    let sender_public = harness.vault.comm_public_key().expect("own key");
    let (_, inner) = envelope::open(&peer_key, &sender_public, &envelope).expect("open");
    assert_eq!(
        envelope::parse_inner(&inner).expect("inner"),
        envelope::InnerPayload::Text("retry me".into())
    );
}

#[tokio::test]
async fn timeout_then_delivered_returns_delivered_without_resend() {
    let harness = harness("reconcile-delivered", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_error(unanswered_timeout());
    harness.mock.push_fn(statuses_echo("delivered"));

    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("reconciled send");
    assert_eq!(sent.status, MessageStatus::Delivered);

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].status, MessageStatus::Delivered);
    assert_eq!(listed.messages[0].server_seq, None);

    // login (2) + the timed-out POST + one receipt query; no resend.
    let requests = harness.mock.requests();
    assert_eq!(requests.len(), 4);
    assert!(requests[3].url.ends_with("/v1/messages/status"));
}

#[tokio::test]
async fn timeout_then_absent_resends_once_and_returns_sent() {
    let harness = harness("reconcile-resend", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_error(unanswered_timeout());
    harness.mock.push_response(statuses_empty());
    harness.mock.push_fn(accepted(9));

    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("resent send");
    assert_eq!(sent.status, MessageStatus::Sent);

    let requests = harness.mock.requests();
    assert_eq!(requests.len(), 5);
    assert!(requests[3].url.ends_with("/v1/messages/status"));
    // The resend repeats the exact envelope, so the id cannot change.
    assert_eq!(
        wire_envelope(&requests[4]).header.id,
        wire_envelope(&requests[2]).header.id
    );
}

#[tokio::test]
async fn resend_timeout_marks_failed() {
    let harness = harness("reconcile-resend-timeout", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_error(unanswered_timeout());
    harness.mock.push_response(statuses_empty());
    harness.mock.push_error(unanswered_timeout());

    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages[0].status, MessageStatus::Failed);
    // One resend, then no further attempts.
    assert_eq!(harness.mock.requests().len(), 5);
}

#[tokio::test]
async fn status_query_failure_marks_failed_without_resend() {
    let harness = harness("reconcile-query-failure", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_error(unanswered_timeout());
    // The receipt query finds the mock exhausted and fails as offline.

    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages[0].status, MessageStatus::Failed);

    let requests = harness.mock.requests();
    assert_eq!(requests.len(), 4);
    assert!(requests[3].url.ends_with("/v1/messages/status"));
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.url.ends_with("/v1/messages"))
            .count(),
        1,
        "an unreachable status query must not resend"
    );
}

#[tokio::test]
async fn server_refusal_never_reconciles() {
    let harness = harness("reconcile-refusal", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(|_| HttpResponse {
        status: 403,
        body: json!({ "error": { "code": "membership_required" } })
            .to_string()
            .into_bytes(),
        retry_after_ms: None,
    });

    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::MembershipRequired);
    assert_eq!(
        harness.mock.requests().len(),
        3,
        "a server refusal must not trigger a receipt query"
    );
}

#[tokio::test]
async fn delivered_reconcile_on_first_message_sets_relation_accepted() {
    let harness = harness("reconcile-first-accepted", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_error(unanswered_timeout());
    harness.mock.push_fn(statuses_echo("delivered"));

    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("reconciled send");
    assert_eq!(sent.status, MessageStatus::Delivered);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Accepted,
        "a delivered receipt proves the request was accepted"
    );
}

#[tokio::test]
async fn undelivered_receipt_settles_relation_rejected() {
    let harness = harness("reconcile-undelivered", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_error(unanswered_timeout());
    harness.mock.push_fn(statuses_echo("undelivered"));

    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Rejected
    );
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages[0].status, MessageStatus::Failed);
    // A terminal ledger answer ends the polling for this row.
    assert!(
        !harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .iter()
            .any(|pending| pending == &listed.messages[0].id)
    );
}

#[tokio::test]
async fn retry_after_a_terminal_failure_polls_again() {
    let harness = harness("retry-terminal-network", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let id = terminal_failed_send(&harness, &peer_address, "client-1").await;

    // The retry itself times out: the envelope may have been taken, so the row
    // must go back to the receipt poll instead of staying terminal.
    harness.mock.push_error(unanswered_timeout());
    let error = harness
        .service
        .message_retry(MessageRetryRequest { id: id.clone() })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);

    let kind: Option<String> = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT failure_kind FROM messages WHERE id = ?1",
                [id.as_str()],
                |row| row.get(0),
            )?)
        })
        .expect("kind");
    assert_eq!(kind.as_deref(), Some("network"));
    assert!(
        harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .contains(&id)
    );
}

#[tokio::test]
async fn retry_reconcile_path_returns_delivered() {
    let harness = harness("reconcile-retry-delivered", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("send");
    assert_eq!(sent.status, MessageStatus::Sent);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );

    harness.mock.push_error(unanswered_timeout());
    harness.mock.push_fn(statuses_echo("delivered"));
    let retried = harness
        .service
        .message_retry(MessageRetryRequest {
            id: sent.id.clone(),
        })
        .await
        .expect("retry");
    assert_eq!(retried.status, MessageStatus::Delivered);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Accepted
    );
}

#[tokio::test]
async fn poll_includes_recent_network_failed_rows_only() {
    let harness = harness("poll-failed-kind", true);
    login(&harness).await;
    let (_, network_peer) = peer();
    let network_id = network_failed_send(&harness, &network_peer, "client-net").await;
    let (_, terminal_peer) = peer_with([0x33; 16]);
    let terminal_id = terminal_failed_send(&harness, &terminal_peer, "client-term").await;

    let pending = harness.service.pending_receipt_ids().expect("pending");
    assert_eq!(pending, vec![network_id]);
    assert!(!pending.contains(&terminal_id));
}

#[tokio::test]
async fn poll_skips_terminal_failures_and_rows_older_than_7d() {
    let harness = harness("poll-window", true);
    login(&harness).await;
    let (_, network_peer) = peer();
    let old_id = network_failed_send(&harness, &network_peer, "client-old").await;
    let cutoff = harness
        .service
        .clock()
        .now_ms()
        .saturating_sub(8 * 24 * 60 * 60 * 1000);
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET sent_at = ?2 WHERE id = ?1",
                rusqlite::params![old_id, i64::try_from(cutoff).unwrap_or(i64::MAX)],
            )?;
            Ok(())
        })
        .expect("age");
    let (_, terminal_peer) = peer_with([0x33; 16]);
    terminal_failed_send(&harness, &terminal_peer, "client-term").await;

    let pending = harness.service.pending_receipt_ids().expect("pending");
    assert!(pending.is_empty(), "old and terminal failures stay out");
}

#[tokio::test]
async fn delivered_receipt_promotes_failed_row_and_emits_once() {
    let harness = harness("poll-delivered", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let id = network_failed_send(&harness, &peer_address, "client-net").await;
    let relation_events = |events: &[MessagingEvent]| {
        events
            .iter()
            .filter(|event| matches!(event, MessagingEvent::RelationUpdated(_)))
            .count()
    };
    let before = relation_events(&harness.events.events());

    let delivered = json!({"statuses": [{"id": id, "status": "delivered"}]});
    harness.mock.push(200, delivered.to_string().into_bytes());
    let applied = harness
        .service
        .refresh_receipts(std::slice::from_ref(&id))
        .await
        .expect("first poll");
    assert_eq!(applied, vec![(id.clone(), DeliveryStatus::Delivered)]);
    assert_eq!(row_status(&harness, &id), "delivered");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Accepted
    );
    assert_eq!(relation_events(&harness.events.events()), before + 1);

    // A repeated receipt is applied once; nothing new is reported.
    harness.mock.push(200, delivered.to_string().into_bytes());
    let applied = harness
        .service
        .refresh_receipts(std::slice::from_ref(&id))
        .await
        .expect("second poll");
    assert!(applied.is_empty());
    assert_eq!(relation_events(&harness.events.events()), before + 1);
    assert!(
        !harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .contains(&id)
    );
}

#[tokio::test]
async fn poll_never_resends_a_failed_row() {
    let harness = harness("poll-no-resend", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let id = network_failed_send(&harness, &peer_address, "client-net").await;
    let before = harness.mock.requests().len();

    harness.mock.push_response(statuses_empty());
    assert!(harness.service.recover_missed_receipts().await);

    let requests = harness.mock.requests();
    assert_eq!(requests.len(), before + 1);
    assert!(
        requests
            .last()
            .expect("poll")
            .url
            .ends_with("/v1/messages/status")
    );
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.url.ends_with("/v1/messages"))
            .count(),
        1,
        "a failed row is only queried, never resent"
    );
    assert_eq!(row_status(&harness, &id), "failed");
}

#[tokio::test]
async fn expired_receipt_settles_failed_row() {
    let harness = harness("poll-expired", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_error(unanswered_timeout());
    harness.mock.push_fn(statuses_echo("expired"));

    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    let id = message_id_for(&harness, &peer_address);
    assert_eq!(row_status(&harness, &id), "expired");

    // Settled and terminal: no resend, and the row leaves the poll set.
    assert_eq!(harness.mock.requests().len(), 4);
    assert!(
        !harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .contains(&id)
    );
}

/// CBOR `{t: 99}`: an inner message type this client does not know.
const UNSUPPORTED_INNER: [u8; 5] = [0xA1, 0x61, 0x74, 0x18, 0x63];

fn seal_unsupported_inbound(
    harness: &Harness,
    peer: &KeyPair,
    address: &str,
    id: [u8; 16],
) -> Vec<u8> {
    let own = own_address(harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let sealed = envelope::seal(
        peer,
        address,
        &own,
        &own_public,
        id,
        1_700_000_777_000,
        envelope::KIND_TEXT,
        &UNSUPPORTED_INNER,
    )
    .expect("seal");
    envelope::encode(&sealed)
}

#[tokio::test]
async fn unsupported_inner_kind_maps_to_unknown() {
    let harness = harness("unknown-inner", false);
    let (peer_key, peer_address) = peer();
    let id = [0x5Au8; 16];
    let bytes = seal_unsupported_inbound(&harness, &peer_key, &peer_address, id);

    let applied = harness
        .service
        .apply_inbound(&bytes, 11)
        .expect("apply")
        .expect("inserted");
    assert_eq!(applied.message_id, http::base64url_encode(&id));
    assert_eq!(
        placeholder_of(&harness, &http::base64url_encode(&id)),
        None,
        "an unknown inner kind is not a bad frame"
    );
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(
        listed.messages[0].kind,
        MessageKind::Unknown { inner_kind: 99 }
    );
    // The row and its raw envelope are kept, but nothing is rendered or
    // downloaded for a type this client cannot parse.
    assert_eq!(listed.messages[0].text, None);
    assert_eq!(listed.messages[0].attachments, None);
    let media_rows: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("media rows");
    assert_eq!(media_rows, 0);
    assert!(harness.mock.requests().is_empty(), "listing must not fetch");
}

#[tokio::test]
async fn unknown_kind_row_lists_and_acks_like_text() {
    let harness = harness("unknown-ack", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    let id = [0x5Bu8; 16];
    let bytes = seal_unsupported_inbound(&harness, &peer_key, &peer_address, id);
    harness.service.apply_inbound(&bytes, 12).expect("apply");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    let id_text = http::base64url_encode(&id);
    harness
        .mock
        .push(200, json!({ "acked": [id_text] }).to_string().into_bytes());
    let acked = harness
        .service
        .message_ack(MessageAckRequest {
            ids: vec![id_text.clone()],
        })
        .await
        .expect("ack");
    assert_eq!(acked.acked, vec![id_text.clone()]);
    let requests = harness.mock.requests();
    assert!(requests[2].url.ends_with("/v1/ack"));

    // Delivery states are terminal: an inbound row is stored `delivered` and a
    // later ledger answer cannot move it — exactly like an inbound text row.
    harness.mock.push(
        200,
        json!({"statuses": [{"id": id_text, "status": "expired"}]})
            .to_string()
            .into_bytes(),
    );
    let applied = harness
        .service
        .refresh_receipts(std::slice::from_ref(&id_text))
        .await
        .expect("receipts");
    assert!(
        applied.is_empty(),
        "a delivered inbound row never downgrades"
    );
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(
        listed.messages[0].kind,
        MessageKind::Unknown { inner_kind: 99 }
    );
    assert_eq!(listed.messages[0].status, MessageStatus::Delivered);
}

#[tokio::test]
async fn unknown_kind_rows_produce_no_preview() {
    let harness = harness("unknown-preview", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    let bytes = seal_unsupported_inbound(&harness, &peer_key, &peer_address, [0x5Cu8; 16]);
    harness.service.apply_inbound(&bytes, 13).expect("apply");

    // A first-contact request for the unknown kind carries no preview.
    harness.mock.push(
        200,
        json!({ "requests": [{ "id": "req-1", "peer": peer_address, "receivedAt": 1 }] })
            .to_string()
            .into_bytes(),
    );
    let requests = harness.service.request_list().await.expect("requests");
    assert_eq!(requests.requests.len(), 1);
    assert!(requests.requests[0].preview.is_none());

    // Accepted, the conversation row still has no preview text.
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let conversations = harness
        .service
        .conversation_list()
        .expect("conversations")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert!(conversations[0].last_preview.is_none());
}

/// A well-formed frame sealed to the wrong recipient: decryption can never
/// succeed on this device.
fn seal_poison_inbound(harness: &Harness, peer: &KeyPair, address: &str, id: [u8; 16]) -> Vec<u8> {
    let own = own_address(harness);
    let sealed = envelope::seal(
        peer,
        address,
        &own,
        peer.public_key(),
        id,
        1_700_000_777_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("poison"),
    )
    .expect("seal poison");
    envelope::encode(&sealed)
}

fn seal_with_inner(
    harness: &Harness,
    peer: &KeyPair,
    address: &str,
    id: [u8; 16],
    kind: u8,
    inner: &[u8],
) -> Vec<u8> {
    let own = own_address(harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let sealed = envelope::seal(
        peer,
        address,
        &own,
        &own_public,
        id,
        1_700_000_777_000,
        kind,
        inner,
    )
    .expect("seal");
    envelope::encode(&sealed)
}

fn seal_invalid_media_inbound(
    harness: &Harness,
    peer: &KeyPair,
    address: &str,
    id: [u8; 16],
) -> Vec<u8> {
    // Structurally valid CBOR with a known media kind but no attachments:
    // `parse_inner` accepts it, the metadata check does not.
    let inner = envelope::media_inner(envelope::INNER_IMAGE, None, &[]);
    seal_with_inner(harness, peer, address, id, envelope::KIND_MEDIA, &inner)
}

fn media_attachment(variant: u8, media_id: &str) -> envelope::InnerAttachment {
    envelope::InnerAttachment {
        attachment_id: "att-1".into(),
        variant,
        media_id: media_id.into(),
        content_key: [0x44; 32],
        header: vec![0x0B; keel_core::media_stream::HEADER_BYTES],
        ciphertext_size: keel_core::media_stream::HEADER_BYTES as u64
            + 64
            + keel_core::media_stream::TAG_BYTES as u64,
        plaintext_sha256: None,
        mime: "image/jpeg".into(),
        width: Some(1),
        height: Some(1),
        duration_ms: None,
        filename: None,
        chunk_bytes: 4096,
        chunks: 1,
    }
}

fn seal_media_attachments(
    harness: &Harness,
    peer: &KeyPair,
    address: &str,
    id: [u8; 16],
    attachments: &[envelope::InnerAttachment],
) -> Vec<u8> {
    let inner = envelope::media_inner(envelope::INNER_IMAGE, None, attachments);
    seal_with_inner(harness, peer, address, id, envelope::KIND_MEDIA, &inner)
}

fn placeholder_of(harness: &Harness, id: &str) -> Option<String> {
    use rusqlite::OptionalExtension;

    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection
                .query_row(
                    "SELECT inbound_placeholder FROM messages WHERE id = ?1",
                    rusqlite::params![id],
                    |row| row.get(0),
                )
                .optional()?
                .flatten())
        })
        .expect("placeholder")
}

fn cursor_and_relations(harness: &Harness) -> (i64, i64) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            let cursor: i64 = connection.query_row(
                "SELECT last_applied_seq FROM sync_state WHERE scope = 'inbound'",
                [],
                |row| row.get(0),
            )?;
            let relations: i64 =
                connection.query_row("SELECT count(*) FROM relations", [], |row| row.get(0))?;
            Ok((cursor, relations))
        })
        .expect("state")
}

fn row_count(harness: &Harness) -> i64 {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM messages", [], |row| row.get(0))?)
        })
        .expect("rows")
}

#[tokio::test]
async fn undecryptable_frame_becomes_a_placeholder() {
    let harness = harness("poison-placeholder", false);
    let (peer_key, peer_address) = peer();
    let id = [0xC1; 16];
    let id_text = http::base64url_encode(&id);
    let bytes = seal_poison_inbound(&harness, &peer_key, &peer_address, id);

    let payload = harness
        .service
        .apply_inbound_classified(&bytes, 11)
        .expect("terminal frame is handled")
        .expect("inserted");
    assert_eq!(payload.server_seq, 11);
    assert_eq!(
        placeholder_of(&harness, &id_text).as_deref(),
        Some("undecryptable")
    );
    let (cursor, relations) = cursor_and_relations(&harness);
    assert_eq!(cursor, 11, "the placeholder advances the cursor");
    assert_eq!(relations, 0, "a placeholder creates no request semantics");
    let unread: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT unread FROM messages WHERE id = ?1",
                rusqlite::params![id_text],
                |row| row.get(0),
            )?)
        })
        .expect("unread");
    assert_eq!(unread, 0);

    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].undecodable, Some(true));
    assert_eq!(listed.messages[0].text, None);
    assert_eq!(listed.messages[0].attachments, None);
    let conversations = harness
        .service
        .conversation_list()
        .expect("conversations")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert!(conversations[0].last_preview.is_none());
}

#[tokio::test]
async fn invalid_media_frame_becomes_an_invalid_media_placeholder() {
    let harness = harness("invalid-media-placeholder", false);
    let (peer_key, peer_address) = peer();
    let id = [0xC2; 16];
    let bytes = seal_invalid_media_inbound(&harness, &peer_key, &peer_address, id);

    harness
        .service
        .apply_inbound_classified(&bytes, 12)
        .expect("terminal frame is handled")
        .expect("inserted");
    assert_eq!(
        placeholder_of(&harness, &http::base64url_encode(&id)).as_deref(),
        Some("invalid_media")
    );
    let media: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("media rows");
    assert_eq!(media, 0, "an invalid media frame downloads nothing");
    let (cursor, relations) = cursor_and_relations(&harness);
    assert_eq!(cursor, 12);
    assert_eq!(relations, 0);
}

#[tokio::test]
async fn a_main_and_preview_pair_is_not_a_placeholder() {
    let harness = harness("media-main-preview", false);
    let (peer_key, peer_address) = peer();
    let id = [0xD1; 16];
    // The main object and its preview share one attachment id and differ by
    // variant, exactly as the sender builds them.
    let attachments = [
        media_attachment(0, "obj-main"),
        media_attachment(1, "obj-preview"),
    ];
    let bytes = seal_media_attachments(&harness, &peer_key, &peer_address, id, &attachments);

    let payload = harness
        .service
        .apply_inbound_classified(&bytes, 21)
        .expect("a main+preview pair is valid")
        .expect("inserted");
    assert_eq!(payload.server_seq, 21);
    assert_eq!(placeholder_of(&harness, &http::base64url_encode(&id)), None);
    let media: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("media rows");
    assert_eq!(media, 2, "both the main object and the preview are stored");

    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].kind, MessageKind::Media);
    assert_eq!(listed.messages[0].undecodable, None);
}

#[tokio::test]
async fn an_invalid_attachment_variant_becomes_an_invalid_media_placeholder() {
    let harness = harness("media-bad-variant", false);
    let (peer_key, peer_address) = peer();
    let id = [0xD2; 16];
    let attachments = [media_attachment(7, "obj-bad")];
    let bytes = seal_media_attachments(&harness, &peer_key, &peer_address, id, &attachments);

    harness
        .service
        .apply_inbound_classified(&bytes, 22)
        .expect("terminal frame is handled")
        .expect("inserted");
    assert_eq!(
        placeholder_of(&harness, &http::base64url_encode(&id)).as_deref(),
        Some("invalid_media"),
        "a variant outside 0/1 is never silently accepted"
    );
}

#[tokio::test]
async fn structurally_invalid_inner_becomes_a_malformed_placeholder() {
    let harness = harness("malformed-inner-placeholder", false);
    let (peer_key, peer_address) = peer();
    let id = [0xC3; 16];
    let bytes = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        id,
        envelope::KIND_TEXT,
        &[0xFF, 0x00],
    );

    harness
        .service
        .apply_inbound_classified(&bytes, 13)
        .expect("terminal frame is handled")
        .expect("inserted");
    assert_eq!(
        placeholder_of(&harness, &http::base64url_encode(&id)).as_deref(),
        Some("malformed")
    );
    let (cursor, _) = cursor_and_relations(&harness);
    assert_eq!(cursor, 13);
}

#[tokio::test]
async fn undecodable_bytes_are_terminal_malformed_without_a_row() {
    let harness = harness("malformed-envelope", false);
    let failure = harness.service.apply_inbound_classified(&[0xFF; 8], 14);
    assert!(matches!(
        failure,
        Err(InboundFailure::Terminal(TerminalReason::Malformed))
    ));
    assert_eq!(row_count(&harness), 0, "a frame without a peer has no row");
}

#[tokio::test]
async fn invalid_from_address_is_terminal_malformed() {
    let harness = harness("malformed-from", false);
    let (peer_key, _) = peer();
    let id = [0xC4; 16];
    let bytes = seal_with_inner(
        &harness,
        &peer_key,
        "not-a-keel-address",
        id,
        envelope::KIND_TEXT,
        &envelope::text_inner("hi"),
    );

    let failure = harness.service.apply_inbound_classified(&bytes, 15);
    assert!(matches!(
        failure,
        Err(InboundFailure::Terminal(TerminalReason::Malformed))
    ));
    assert_eq!(row_count(&harness), 0, "an unattributable frame has no row");
}

#[tokio::test]
async fn a_replayed_terminal_frame_is_idempotent() {
    let harness = harness("poison-replay", false);
    let (peer_key, peer_address) = peer();
    let id = [0xC5; 16];
    let bytes = seal_poison_inbound(&harness, &peer_key, &peer_address, id);

    assert!(
        harness
            .service
            .apply_inbound_classified(&bytes, 11)
            .expect("first apply")
            .is_some()
    );
    assert!(
        harness
            .service
            .apply_inbound_classified(&bytes, 11)
            .expect("replay")
            .is_none(),
        "the same frame never inserts twice"
    );
    assert_eq!(row_count(&harness), 1);
    assert_eq!(
        placeholder_of(&harness, &http::base64url_encode(&id)).as_deref(),
        Some("undecryptable")
    );
}

#[tokio::test]
async fn a_closed_database_is_transient() {
    let harness = harness("poison-closed", false);
    let (peer_key, peer_address) = peer();
    let bytes = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        [0xC6; 16],
        envelope::KIND_TEXT,
        &envelope::text_inner("hi"),
    );
    harness.service.db().close();

    assert!(matches!(
        harness.service.apply_inbound_classified(&bytes, 16),
        Err(InboundFailure::Transient)
    ));
}

#[tokio::test]
async fn a_paused_database_is_transient_before_any_placeholder() {
    let harness = harness("poison-paused", false);
    let (peer_key, peer_address) = peer();
    let id = [0xC7; 16];
    let bytes = seal_poison_inbound(&harness, &peer_key, &peer_address, id);
    harness.service.set_background_paused(true);

    assert_eq!(
        harness
            .service
            .apply_inbound_classified(&bytes, 24)
            .unwrap_err(),
        InboundFailure::Transient,
        "a paused database says nothing about the frame"
    );
    harness.service.set_background_paused(false);
    assert_eq!(
        placeholder_of(&harness, &http::base64url_encode(&id)),
        None,
        "a paused apply must not write a placeholder"
    );
}

#[tokio::test]
async fn message_send_rejects_unknown_kind() {
    let harness = harness("send-unknown-kind", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let mut request = send_request(&peer_address, "client-unknown", "hello");
    request.kind = MessageKind::Unknown { inner_kind: 99 };

    let error = harness.service.message_send(request).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(
        harness.mock.requests().len(),
        2,
        "login only: the send must not reach the network"
    );
}

#[tokio::test]
async fn inbound_messages_dedupe_increment_unread_and_advance_sync() {
    let harness = harness("inbound", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let id = [0x33u8; 16];
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        id,
        1_700_000_111_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("hi"),
    )
    .expect("seal");
    let bytes = envelope::encode(&sealed);

    let payload = harness
        .service
        .apply_inbound(&bytes, 7)
        .expect("apply")
        .expect("inserted");
    assert_eq!(payload.server_seq, 7);
    assert!(
        harness
            .service
            .apply_inbound(&bytes, 7)
            .expect("reapply")
            .is_none(),
        "same message id must be ignored"
    );

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert!(
        listed.messages.is_empty(),
        "an unaccepted request's inbound message is not readable in the chat"
    );

    // An inbound request is not a conversation until it is accepted.
    let conversations: ConversationListResponse =
        harness.service.conversation_list().expect("conversations");
    assert!(conversations.conversations.is_empty());

    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept locally");
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].direction, MessageDirection::In);
    assert_eq!(listed.messages[0].text.as_deref(), Some("hi"));
    assert_eq!(listed.messages[0].status, MessageStatus::Delivered);

    let conversations: ConversationListResponse =
        harness.service.conversation_list().expect("conversations");
    assert_eq!(conversations.conversations.len(), 1);
    assert_eq!(conversations.conversations[0].unread, 1);
    assert_eq!(
        conversations.conversations[0].last_preview.as_deref(),
        Some("hi")
    );

    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("mark read");
    let conversations = harness.service.conversation_list().expect("conversations");
    assert_eq!(conversations.conversations[0].unread, 0);

    let first = harness
        .service
        .sync_pull(SyncPullRequest {
            cursor: None,
            limit: None,
        })
        .expect("pull");
    assert!(first.resync);
    assert_eq!(first.changes.len(), 1);
    assert_eq!(first.changes[0].server_seq, 7);
    assert_eq!(first.next_cursor, "7");

    let second = harness
        .service
        .sync_pull(SyncPullRequest {
            cursor: Some(first.next_cursor),
            limit: None,
        })
        .expect("pull again");
    assert!(!second.resync);
    assert!(second.changes.is_empty());
    assert_eq!(second.next_cursor, "7");
}

#[tokio::test]
async fn an_outgoing_pending_request_is_listed_with_requested_relation() {
    let harness = harness("conv-outgoing", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(31));
    harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("send");

    let conversations = harness.service.conversation_list().expect("conversations");
    assert_eq!(conversations.conversations.len(), 1);
    assert_eq!(conversations.conversations[0].address, peer_address);
    // In this list `requested` can only mean "I started, waiting for them".
    assert_eq!(
        conversations.conversations[0].relation,
        keel_contracts::messaging::Relation::Requested
    );
}

#[tokio::test]
async fn an_accepted_peer_with_history_is_listed_once() {
    let harness = harness("conv-dedupe", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(32));
    harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("send");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    let conversations = harness.service.conversation_list().expect("conversations");
    assert_eq!(
        conversations.conversations.len(),
        1,
        "the messages arm and the accepted arm must collapse to one row"
    );
    assert_eq!(conversations.conversations[0].address, peer_address);
    assert_eq!(
        conversations.conversations[0].relation,
        keel_contracts::messaging::Relation::Accepted
    );
}

fn apply_inbound_text_from(
    harness: &Harness,
    peer_key: &KeyPair,
    address: &str,
    id: [u8; 16],
    text: &str,
    server_seq: u64,
) -> bool {
    let bytes = seal_with_inner(
        harness,
        peer_key,
        address,
        id,
        envelope::KIND_TEXT,
        &envelope::text_inner(text),
    );
    harness
        .service
        .apply_inbound(&bytes, server_seq)
        .expect("apply inbound")
        .is_some()
}

#[tokio::test]
async fn conversation_preferences_round_trip_and_pin_fold_are_mutually_exclusive() {
    let harness = harness("conv-prefs", false);
    let (peer_key, peer_address) = peer();
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x61; 16],
        "hello",
        5
    ));
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    let pinned = harness
        .service
        .conversation_pin_set(&peer_address, true)
        .expect("pin");
    assert_eq!(pinned.address, peer_address);
    assert!(pinned.pinned && !pinned.folded && !pinned.marked_unread);

    let marked = harness
        .service
        .conversation_marked_unread_set(&peer_address, true)
        .expect("mark unread");
    assert!(marked.pinned && !marked.folded && marked.marked_unread);

    let folded = harness
        .service
        .conversation_fold_set(&peer_address, true)
        .expect("fold");
    assert!(!folded.pinned && folded.folded && folded.marked_unread);

    let pinned_again = harness
        .service
        .conversation_pin_set(&peer_address, true)
        .expect("pin again");
    assert!(pinned_again.pinned && !pinned_again.folded && pinned_again.marked_unread);

    let list = harness.service.conversation_list().expect("list");
    assert_eq!(list.conversations.len(), 1);
    assert!(list.conversations[0].pinned);
    assert!(!list.conversations[0].folded);
    assert!(list.conversations[0].marked_unread);

    let unpinned = harness
        .service
        .conversation_pin_set(&peer_address, false)
        .expect("unpin");
    assert!(!unpinned.pinned && !unpinned.folded && unpinned.marked_unread);
    let folded_again = harness
        .service
        .conversation_fold_set(&peer_address, true)
        .expect("fold again");
    assert!(!folded_again.pinned && folded_again.folded);
    let unfolded = harness
        .service
        .conversation_fold_set(&peer_address, false)
        .expect("unfold");
    assert!(!unfolded.pinned && !unfolded.folded);

    let invalid = harness
        .service
        .conversation_pin_set("not-an-address", true)
        .expect_err("invalid address");
    assert_eq!(invalid.code, ErrorCode::InvalidInput);
}

#[tokio::test]
async fn conversation_mark_read_and_new_inbound_clear_manual_unread() {
    let harness = harness("conv-mark-read-prefs", false);
    let (peer_key, peer_address) = peer();
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x62; 16],
        "first",
        5
    ));
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    harness
        .service
        .conversation_pin_set(&peer_address, true)
        .expect("pin");
    harness
        .service
        .conversation_marked_unread_set(&peer_address, true)
        .expect("mark");

    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("mark read");
    let listed = harness.service.conversation_list().expect("list");
    assert!(!listed.conversations[0].marked_unread);
    assert!(listed.conversations[0].pinned);
    assert_eq!(listed.conversations[0].unread, 0);

    harness
        .service
        .conversation_marked_unread_set(&peer_address, true)
        .expect("mark again");
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x63; 16],
        "second",
        6
    ));
    let listed = harness.service.conversation_list().expect("list");
    assert!(!listed.conversations[0].marked_unread);
    assert!(
        listed.conversations[0].pinned,
        "pin survives new inbound activity"
    );
    assert_eq!(listed.conversations[0].unread, 1);
}

#[tokio::test]
async fn conversation_local_delete_clears_local_data_and_hides_until_new_inbound() {
    let harness = harness("conv-delete", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x64; 16],
        "old inbound",
        5
    ));
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    harness.mock.push_fn(accepted(7));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-del", "old outbound"))
        .await
        .expect("send");

    let db = Arc::clone(harness.service.db());
    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO peer_profiles (peer, nickname, avatar_id, updated_at) \
             VALUES (?1, 'Dana', 12, 1) \
             ON CONFLICT(peer) DO UPDATE SET nickname = excluded.nickname, \
             avatar_id = excluded.avatar_id, updated_at = excluded.updated_at",
            [&peer_address],
        )?;
        connection.execute(
            "INSERT INTO contact_notes (peer, note, updated_at) VALUES (?1, 'keep note', 1) \
             ON CONFLICT(peer) DO UPDATE SET note = excluded.note, \
             updated_at = excluded.updated_at",
            [&peer_address],
        )?;
        Ok(())
    })
    .expect("seed profile");
    let media_rel = "sent/upload-del.ct";
    insert_nl_media(
        &db,
        "media-del",
        &sent.id,
        &peer_address,
        rows::DIRECTION_OUT,
        Some(media_rel),
    );
    let media_path = harness._dir.path().join("media-objects").join(media_rel);
    std::fs::create_dir_all(media_path.parent().expect("parent")).expect("media dir");
    std::fs::write(&media_path, b"ciphertext").expect("write media");

    harness
        .service
        .conversation_pin_set(&peer_address, true)
        .expect("pin");
    harness
        .service
        .conversation_marked_unread_set(&peer_address, true)
        .expect("mark");
    let before_sync = harness
        .service
        .sync_pull(SyncPullRequest {
            cursor: Some("0".into()),
            limit: None,
        })
        .expect("sync before delete");
    assert_eq!(before_sync.changes.len(), 1);

    let deleted = harness
        .service
        .conversation_local_delete(&peer_address)
        .expect("delete");
    assert_eq!(deleted.address, peer_address);

    assert!(
        harness
            .service
            .conversation_list()
            .expect("list")
            .conversations
            .is_empty(),
        "hidden conversation leaves the list"
    );
    assert!(
        harness
            .service
            .message_list(MessageListRequest {
                address: peer_address.clone(),
                before_seq: None,
                limit: 10,
            })
            .expect("messages")
            .messages
            .is_empty(),
        "deleted messages are tombstoned"
    );
    assert!(!media_path.exists(), "ciphertext file is removed");
    let counts: (i64, i64, i64, i64) = db
        .with_connection(|connection| {
            let live_messages = connection.query_row(
                "SELECT count(*) FROM messages WHERE peer = ?1 AND deleted_at IS NULL",
                [&peer_address],
                |row| row.get(0),
            )?;
            let tombstones = connection.query_row(
                "SELECT count(*) FROM messages WHERE peer = ?1 AND deleted_at IS NOT NULL",
                [&peer_address],
                |row| row.get(0),
            )?;
            let media = connection.query_row(
                "SELECT count(*) FROM media_objects WHERE peer = ?1",
                [&peer_address],
                |row| row.get(0),
            )?;
            let ids = connection.query_row(
                "SELECT count(*) FROM client_id_map WHERE peer = ?1",
                [&peer_address],
                |row| row.get(0),
            )?;
            Ok((live_messages, tombstones, media, ids))
        })
        .expect("delete counts");
    assert_eq!(counts, (0, 2, 0, 0));

    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Accepted
    );
    let profile = harness
        .service
        .peer_profile_get(PeerProfileGetRequest {
            peer: peer_address.clone(),
        })
        .expect("profile");
    assert_eq!(profile.nickname.as_deref(), Some("Dana"));
    assert_eq!(profile.note.as_deref(), Some("keep note"));

    let prefs: (i64, i64, i64, Option<i64>, i64) = db
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT pinned, folded, marked_unread, hidden_at, deleted_through_server_seq \
                 FROM conversation_prefs WHERE peer = ?1",
                [&peer_address],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?)
        })
        .expect("prefs");
    assert_eq!((prefs.0, prefs.1, prefs.2), (0, 0, 0));
    assert!(prefs.3.is_some());
    assert_eq!(prefs.4, 5, "watermark covers old inbound server_seq");

    let after_sync = harness
        .service
        .sync_pull(SyncPullRequest {
            cursor: Some("0".into()),
            limit: None,
        })
        .expect("sync after delete");
    assert!(
        after_sync.changes.is_empty(),
        "old rows cannot return through sync_pull"
    );

    let old_replay = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        [0x64; 16],
        envelope::KIND_TEXT,
        &envelope::text_inner("old inbound"),
    );
    assert!(
        harness
            .service
            .apply_inbound(&old_replay, 5)
            .expect("old replay")
            .is_none()
    );
    assert!(
        !apply_inbound_text_from(
            &harness,
            &peer_key,
            &peer_address,
            [0x65; 16],
            "stale different id",
            5
        ),
        "watermark drops old frames even with a different id"
    );
    assert!(
        harness
            .service
            .conversation_list()
            .expect("list")
            .conversations
            .is_empty()
    );

    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x66; 16],
        "fresh",
        6
    ));
    let listed = harness.service.conversation_list().expect("list");
    assert_eq!(listed.conversations.len(), 1);
    let row = &listed.conversations[0];
    assert_eq!(row.address, peer_address);
    assert!(!row.pinned && !row.folded && !row.marked_unread);
    assert_eq!(row.unread, 1);
    assert_eq!(row.last_preview.as_deref(), Some("fresh"));
    let messages = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("messages");
    assert_eq!(messages.messages.len(), 1);
    assert_eq!(messages.messages[0].text.as_deref(), Some("fresh"));
}

#[tokio::test]
async fn conversation_local_delete_with_media_cleanup_returns_only_this_peers_media_ids() {
    let harness = harness("conv-delete-media-ids", false);
    let (peer1_key, peer1) = peer_with([0x71; 16]);
    let (peer2_key, peer2) = peer_with([0x72; 16]);
    assert!(apply_inbound_text_from(
        &harness, &peer1_key, &peer1, [0x71; 16], "one", 5
    ));
    assert!(apply_inbound_text_from(
        &harness, &peer2_key, &peer2, [0x72; 16], "two", 6
    ));
    harness
        .service
        .set_relation(&peer1, "accepted", None, None)
        .expect("accept one");
    harness
        .service
        .set_relation(&peer2, "accepted", None, None)
        .expect("accept two");

    let db = Arc::clone(harness.service.db());
    for (message_id, media_id, peer, relative) in [
        ("msg-p1-a", "media-p1-a", &peer1, "recv/media-p1-a.ct"),
        ("msg-p1-b", "media-p1-b", &peer1, "recv/media-p1-b.ct"),
        ("msg-p2", "media-p2", &peer2, "recv/media-p2.ct"),
    ] {
        insert_nl_media(
            &db,
            message_id,
            media_id,
            peer,
            rows::DIRECTION_IN,
            Some(relative),
        );
        let path = harness._dir.path().join("media-objects").join(relative);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("media dir");
        std::fs::write(&path, b"ciphertext").expect("write media");
    }
    // Rows with a null or empty media id are removed with the peer but never
    // returned to the shell for received-copy cleanup.
    db.with_connection(|connection| {
        for (upload_id, media_id) in [("upload-null", None), ("upload-empty", Some(""))] {
            connection.execute(
                "INSERT INTO media_objects \
                 (upload_id, media_id, message_id, peer, attachment_id, variant, kind, mime, \
                  plaintext_size, key_sealed, key_nonce, header, ciphertext_path, \
                  ciphertext_size, chunk_bytes, chunks, direction, created_at) \
                 VALUES (?1, ?2, 'msg-extra', ?3, 'att-extra', 'media', 'image', 'image/jpeg', \
                  1, X'00', X'00', X'00', NULL, 1, 1, 1, 1, 1)",
                rusqlite::params![upload_id, media_id, &peer1],
            )?;
        }
        Ok(())
    })
    .expect("seed non-id media rows");

    let (response, mut media_ids) = harness
        .service
        .conversation_local_delete_with_media_cleanup(&peer1)
        .expect("delete with media cleanup");
    assert_eq!(response.address, peer1);
    media_ids.sort();
    assert_eq!(
        media_ids,
        vec!["media-p1-a".to_owned(), "media-p1-b".to_owned()],
        "only this peer's non-empty media ids are returned"
    );
    let media_root = harness._dir.path().join("media-objects");
    assert!(!media_root.join("recv/media-p1-a.ct").exists());
    assert!(!media_root.join("recv/media-p1-b.ct").exists());
    assert!(
        media_root.join("recv/media-p2.ct").is_file(),
        "another peer's media file is untouched"
    );
    let counts: (i64, i64) = db
        .with_connection(|connection| {
            let peer1_rows = connection.query_row(
                "SELECT count(*) FROM media_objects WHERE peer = ?1",
                [&peer1],
                |row| row.get(0),
            )?;
            let peer2_rows = connection.query_row(
                "SELECT count(*) FROM media_objects WHERE peer = ?1",
                [&peer2],
                |row| row.get(0),
            )?;
            Ok((peer1_rows, peer2_rows))
        })
        .expect("media counts");
    assert_eq!(counts, (0, 1));
    let listed = harness.service.conversation_list().expect("list");
    assert_eq!(listed.conversations.len(), 1);
    assert_eq!(listed.conversations[0].address, peer2);

    // The legacy command keeps its address-only response and still delegates.
    let legacy = harness
        .service
        .conversation_local_delete(&peer2)
        .expect("legacy delete");
    assert_eq!(legacy.address, peer2);
    assert!(!media_root.join("recv/media-p2.ct").exists());
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn conversation_local_delete_logs_cleanup_failures_and_still_commits() {
    struct Restore(Option<keel_core::log::LogSink>);
    impl Drop for Restore {
        fn drop(&mut self) {
            match self.0.take() {
                Some(sink) => {
                    keel_core::log::set_sink(sink);
                }
                None => {
                    keel_core::log::clear_sink();
                }
            }
        }
    }

    let _serial = super::LOG_SINK_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let harness = harness("conv-delete-fail-log", false);
    let (peer_key, peer_address) = peer_with([0x73; 16]);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x73; 16],
        "old",
        5
    ));
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let db = Arc::clone(harness.service.db());
    insert_nl_media(
        &db,
        "msg-fail",
        "media-fail",
        &peer_address,
        rows::DIRECTION_IN,
        Some("recv/media-fail.ct"),
    );
    // Directories at the file paths make both unlink attempts fail even
    // though the paths resolve; deletion must still commit and return Ok.
    let media_path = harness._dir.path().join("media-objects/recv/media-fail.ct");
    std::fs::create_dir_all(&media_path).expect("blocked media dir");
    std::fs::write(media_path.join("keep"), b"x").expect("keep media dir non-empty");
    let temp_path = harness._dir.path().join("media-tmp/kernel/media-fail.view");
    std::fs::create_dir_all(&temp_path).expect("blocked temp dir");
    std::fs::write(temp_path.join("keep"), b"x").expect("keep temp dir non-empty");
    harness
        .service
        .media_handles
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert("media-fail".to_owned(), temp_path.clone());

    let observed = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let sink_observed = Arc::clone(&observed);
    let previous = keel_core::log::set_sink(Arc::new(move |line: &str| {
        if line.contains("\"m\":\"cleanup\"") {
            sink_observed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(line.to_owned());
        }
    }));
    let _restore = Restore(previous);

    let (response, media_ids) = harness
        .service
        .conversation_local_delete_with_media_cleanup(&peer_address)
        .expect("cleanup failure does not fail local delete");
    assert_eq!(response.address, peer_address);
    assert_eq!(media_ids, vec!["media-fail".to_owned()]);
    assert!(media_path.exists(), "failed media unlink stays for sweep");
    assert!(
        temp_path.exists(),
        "failed temp unlink stays for later cleanup"
    );

    let counts: (i64, i64, i64) = db
        .with_connection(|connection| {
            let live = connection.query_row(
                "SELECT count(*) FROM messages WHERE peer = ?1 AND deleted_at IS NULL",
                [&peer_address],
                |row| row.get(0),
            )?;
            let tombstones = connection.query_row(
                "SELECT count(*) FROM messages WHERE peer = ?1 AND deleted_at IS NOT NULL",
                [&peer_address],
                |row| row.get(0),
            )?;
            let media = connection.query_row(
                "SELECT count(*) FROM media_objects WHERE peer = ?1",
                [&peer_address],
                |row| row.get(0),
            )?;
            Ok((live, tombstones, media))
        })
        .expect("delete counts");
    assert_eq!(counts, (0, 1, 0), "DB transaction is committed");
    assert!(
        harness
            .service
            .conversation_list()
            .expect("list")
            .conversations
            .is_empty(),
        "conversation stays hidden after cleanup failure"
    );
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty(),
        "handle is detached even when its temp file cannot be deleted"
    );

    let lines = observed
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    assert!(
        lines
            .iter()
            .any(|line| { line == r#"{"m":"cleanup","stage":"media_delete_failed","count":1}"# }),
        "media failure logged: {lines:?}"
    );
    assert!(
        lines
            .iter()
            .any(|line| { line == r#"{"m":"cleanup","stage":"temp_delete_failed","count":1}"# }),
        "temp failure logged: {lines:?}"
    );
}

#[tokio::test]
async fn reset_inbound_cursor_clears_watermark_and_keeps_hidden_conversation_hidden() {
    let harness = harness("conv-reset-watermark", false);
    let (peer_key, peer_address) = peer_with([0x74; 16]);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x74; 16],
        "old",
        5
    ));
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x75; 16],
        "old two",
        6
    ));
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    harness
        .service
        .conversation_local_delete(&peer_address)
        .expect("delete");

    let db = Arc::clone(harness.service.db());
    let read_prefs = |db: &Arc<super::db::MessageDb>| -> (Option<i64>, i64) {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT hidden_at, deleted_through_server_seq \
                 FROM conversation_prefs WHERE peer = ?1",
                [&peer_address],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("prefs")
    };
    let before_reset = read_prefs(&db);
    assert!(before_reset.0.is_some());
    assert_eq!(before_reset.1, 6);

    harness
        .service
        .reset_inbound_cursor(0)
        .expect("reset inbound cursor");
    let after_reset = read_prefs(&db);
    assert_eq!(after_reset.1, 0, "watermark is cleared for the new epoch");
    assert_eq!(
        after_reset.0, before_reset.0,
        "hidden_at survives the cursor reset"
    );

    for (id, text, seq) in [([0x74; 16], "old", 5), ([0x75; 16], "old two", 6)] {
        let old_replay = seal_with_inner(
            &harness,
            &peer_key,
            &peer_address,
            id,
            envelope::KIND_TEXT,
            &envelope::text_inner(text),
        );
        assert!(
            harness
                .service
                .apply_inbound(&old_replay, seq)
                .expect("old replay")
                .is_none(),
            "tombstoned old frame with id {id:?} cannot resurrect after reset"
        );
    }
    let after_replay = read_prefs(&db);
    assert_eq!(
        after_replay, after_reset,
        "hidden state stays after the old frame replay"
    );
    assert!(
        harness
            .service
            .conversation_list()
            .expect("list")
            .conversations
            .is_empty(),
        "hidden conversation stays out of the list"
    );
    let counts: (i64, i64) = db
        .with_connection(|connection| {
            let live = connection.query_row(
                "SELECT count(*) FROM messages WHERE peer = ?1 AND deleted_at IS NULL",
                [&peer_address],
                |row| row.get(0),
            )?;
            let tombstones = connection.query_row(
                "SELECT count(*) FROM messages WHERE peer = ?1 AND deleted_at IS NOT NULL",
                [&peer_address],
                |row| row.get(0),
            )?;
            Ok((live, tombstones))
        })
        .expect("message counts");
    assert_eq!(counts, (0, 2));
}

#[tokio::test]
async fn conversation_local_delete_gate_failures_leave_state_untouched() {
    let harness = harness("conv-delete-gate-fail", false);
    let (peer_key, peer_address) = peer_with([0x76; 16]);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x76; 16],
        "keep",
        5
    ));
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let db = Arc::clone(harness.service.db());
    insert_nl_media(
        &db,
        "msg-gate",
        "media-gate",
        &peer_address,
        rows::DIRECTION_IN,
        Some("recv/media-gate.ct"),
    );
    let media_path = harness._dir.path().join("media-objects/recv/media-gate.ct");
    std::fs::create_dir_all(media_path.parent().expect("parent")).expect("media dir");
    std::fs::write(&media_path, b"ciphertext").expect("write media");

    let assert_untouched = || {
        let counts: (i64, i64, i64) = db
            .with_connection(|connection| {
                let live = connection.query_row(
                    "SELECT count(*) FROM messages WHERE peer = ?1 AND deleted_at IS NULL",
                    [&peer_address],
                    |row| row.get(0),
                )?;
                let media = connection.query_row(
                    "SELECT count(*) FROM media_objects WHERE peer = ?1",
                    [&peer_address],
                    |row| row.get(0),
                )?;
                let prefs = connection.query_row(
                    "SELECT count(*) FROM conversation_prefs WHERE peer = ?1",
                    [&peer_address],
                    |row| row.get(0),
                )?;
                Ok((live, media, prefs))
            })
            .expect("counts");
        assert_eq!(counts, (1, 1, 0), "failed gate leaves DB untouched");
        assert!(media_path.is_file(), "failed gate leaves media file");
        assert_eq!(
            harness
                .service
                .conversation_list()
                .expect("list")
                .conversations
                .len(),
            1,
            "failed gate leaves conversation visible"
        );
    };

    let lease = harness.gate.maintenance_lease().expect("lease");
    lease.bump_epoch();
    drop(lease);
    let epoch_error = harness
        .service
        .conversation_local_delete_with_media_cleanup(&peer_address)
        .unwrap_err();
    assert_eq!(epoch_error.code, ErrorCode::VaultLocked);
    assert_untouched();

    harness.gate.set_erase_latched();
    let latch_error = harness
        .service
        .conversation_local_delete_with_media_cleanup(&peer_address)
        .unwrap_err();
    assert_eq!(latch_error.code, ErrorCode::Internal);
    harness.gate.clear_erase_latched();
    assert_untouched();

    harness.vault.lock().expect("lock");
    let locked_error = harness
        .service
        .conversation_local_delete_with_media_cleanup(&peer_address)
        .unwrap_err();
    assert_eq!(locked_error.code, ErrorCode::VaultLocked);
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db"))
        .expect("raw db after lock");
    let counts: (i64, i64, i64) = raw
        .query_row(
            "SELECT                (SELECT count(*) FROM messages WHERE peer = ?1 AND deleted_at IS NULL),                (SELECT count(*) FROM media_objects WHERE peer = ?1),                (SELECT count(*) FROM conversation_prefs WHERE peer = ?1)",
            [&peer_address],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("raw counts after lock");
    assert_eq!(counts, (1, 1, 0), "locked vault leaves DB untouched");
    assert!(media_path.is_file(), "locked vault leaves media file");
}

#[tokio::test]
async fn conversation_local_delete_reappears_on_new_outbound() {
    let harness = harness("conv-delete-outbound", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x67; 16],
        "old",
        5
    ));
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    harness
        .service
        .conversation_fold_set(&peer_address, true)
        .expect("fold");
    harness
        .service
        .conversation_marked_unread_set(&peer_address, true)
        .expect("mark");
    harness
        .service
        .conversation_local_delete(&peer_address)
        .expect("delete");
    assert!(
        harness
            .service
            .conversation_list()
            .expect("list")
            .conversations
            .is_empty()
    );

    harness.mock.push_fn(accepted(8));
    harness
        .service
        .message_send(send_request(&peer_address, "client-reopen", "hello again"))
        .await
        .expect("send");
    let listed = harness.service.conversation_list().expect("list");
    assert_eq!(listed.conversations.len(), 1);
    let row = &listed.conversations[0];
    assert!(!row.pinned && !row.folded && !row.marked_unread);
    assert_eq!(row.unread, 0);
    let messages = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("messages");
    assert_eq!(messages.messages.len(), 1);
    assert_eq!(messages.messages[0].direction, MessageDirection::Out);
    assert_eq!(messages.messages[0].text.as_deref(), Some("hello again"));
}

#[test]
fn next_login_clears_marked_unread_and_preserves_pin_fold_hidden() {
    let harness = harness("conv-next-login-prefs", false);
    let (_, peer_pin) = peer();
    let (_, peer_fold) = peer_with([0x33; 16]);
    let (_, peer_hidden) = peer_with([0x44; 16]);
    harness
        .service
        .conversation_pin_set(&peer_pin, true)
        .expect("pin");
    harness
        .service
        .conversation_marked_unread_set(&peer_pin, true)
        .expect("mark pin");
    harness
        .service
        .conversation_fold_set(&peer_fold, true)
        .expect("fold");
    harness
        .service
        .conversation_marked_unread_set(&peer_fold, true)
        .expect("mark fold");
    harness
        .service
        .conversation_marked_unread_set(&peer_hidden, true)
        .expect("mark hidden");
    harness
        .service
        .conversation_local_delete(&peer_hidden)
        .expect("hide");

    harness
        .service
        .run_login_boundary_cleanup()
        .expect("next login cleanup");
    let rows: Vec<(String, i64, i64, i64, Option<i64>)> = harness
        .service
        .db()
        .with_connection(|connection| {
            let mut statement = connection.prepare(
                "SELECT peer, pinned, folded, marked_unread, hidden_at \
                 FROM conversation_prefs ORDER BY peer",
            )?;
            let iter = statement.query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in iter {
                out.push(row?);
            }
            Ok(out)
        })
        .expect("prefs rows");
    let row_for = |peer: &str| {
        rows.iter()
            .find(|row| row.0 == peer)
            .expect("conversation prefs row")
    };
    let pin = row_for(&peer_pin);
    assert_eq!((pin.1, pin.2, pin.3, pin.4), (1, 0, 0, None));
    let fold = row_for(&peer_fold);
    assert_eq!((fold.1, fold.2, fold.3, fold.4), (0, 1, 0, None));
    let hidden = row_for(&peer_hidden);
    assert_eq!((hidden.1, hidden.2, hidden.3), (0, 0, 0));
    assert!(hidden.4.is_some(), "hidden state survives NextLogin");
}

#[tokio::test]
async fn an_unaccepted_inbound_request_stays_out_of_the_conversation_list() {
    let harness = harness("conv-inbound-hidden", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        [0x55u8; 16],
        1_700_000_222_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("let me in"),
    )
    .expect("seal");
    harness
        .service
        .apply_inbound(&envelope::encode(&sealed), 11)
        .expect("apply");
    // The inbound row already marks the peer as requested locally.
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );
    assert!(
        harness
            .service
            .conversation_list()
            .expect("conversations")
            .conversations
            .is_empty(),
        "pending inbound requests belong to the request list only"
    );
}

#[tokio::test]
async fn an_accepted_peer_without_messages_is_listed_last() {
    let harness = harness("conv-accepted-empty", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let (_, quiet_peer) = peer_with([0x44; 16]);
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        [0x56u8; 16],
        1_700_000_333_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("older history"),
    )
    .expect("seal");
    harness
        .service
        .apply_inbound(&envelope::encode(&sealed), 12)
        .expect("apply");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept chatting peer");
    harness
        .service
        .set_relation(&quiet_peer, "accepted", None, None)
        .expect("accept quiet peer");

    let conversations = harness.service.conversation_list().expect("conversations");
    assert_eq!(conversations.conversations.len(), 2);
    assert_eq!(conversations.conversations[0].address, peer_address);
    let quiet = &conversations.conversations[1];
    assert_eq!(quiet.address, quiet_peer);
    assert_eq!(quiet.unread, 0);
    assert!(quiet.last_message_at.is_none());
    assert!(quiet.last_preview.is_none());
}

#[tokio::test]
async fn message_list_pages_newest_first_with_a_has_more_flag() {
    let harness = harness("paging", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    for (index, seq) in [11u64, 12, 13].into_iter().enumerate() {
        let id = [u8::try_from(index).expect("small") + 1; 16];
        let sealed = envelope::seal(
            &peer_key,
            &peer_address,
            &own,
            &own_public,
            id,
            1_700_000_000_000 + seq,
            envelope::KIND_TEXT,
            &envelope::text_inner(&format!("m{seq}")),
        )
        .expect("seal");
        harness
            .service
            .apply_inbound(&envelope::encode(&sealed), seq)
            .expect("apply");
    }
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    let page = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 2,
        })
        .expect("page");
    assert_eq!(page.messages.len(), 2);
    assert!(page.has_more);
    assert_eq!(page.messages[0].text.as_deref(), Some("m12"));
    assert_eq!(page.messages[1].text.as_deref(), Some("m13"));
}

#[tokio::test]
async fn message_list_before_seq_pages_backward_by_local_seq() {
    let harness = harness("paging-cursor", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    for (index, seq) in [21u64, 22, 23].into_iter().enumerate() {
        let id = [u8::try_from(index).expect("small") + 1; 16];
        let sealed = envelope::seal(
            &peer_key,
            &peer_address,
            &own,
            &own_public,
            id,
            1_700_000_000_000 + seq,
            envelope::KIND_TEXT,
            &envelope::text_inner(&format!("m{seq}")),
        )
        .expect("seal");
        harness
            .service
            .apply_inbound(&envelope::encode(&sealed), seq)
            .expect("apply");
    }
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    let first = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 2,
        })
        .expect("first page");
    assert_eq!(first.messages.len(), 2);
    assert!(first.has_more);
    // The UI pages with the cursor carried by the listed rows themselves.
    let cursor = first.messages[0].local_seq.expect("cursor on first row");
    assert!(
        first.messages[1].local_seq.expect("cursor on second row") > cursor,
        "pages are ascending by local seq"
    );

    let older = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: Some(cursor),
            limit: 2,
        })
        .expect("older page");
    assert_eq!(older.messages.len(), 1);
    assert!(!older.has_more);
    assert_eq!(older.messages[0].text.as_deref(), Some("m21"));
}

#[tokio::test]
async fn message_peer_get_returns_peer_and_current_relation_for_live_rows() {
    let harness = harness("peer-get-relations", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let id = [0x91u8; 16];
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        id,
        1_700_000_000_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("secret body"),
    )
    .expect("seal");
    harness
        .service
        .apply_inbound(&envelope::encode(&sealed), 1)
        .expect("apply")
        .expect("inserted");
    let message_id = rows::message_id_text(&id);

    for (relation_name, expected) in [
        ("none", Relation::None),
        ("requested", Relation::Requested),
        ("accepted", Relation::Accepted),
        ("rejected", Relation::Rejected),
        ("blocked", Relation::Blocked),
    ] {
        if relation_name == "blocked" {
            set_local_block_direct(&harness, &peer_address, 1, false);
        } else {
            harness
                .service
                .set_relation(&peer_address, relation_name, None, None)
                .expect("set relation");
        }
        let response = harness
            .service
            .message_peer_get(MessagePeerGetRequest {
                message_id: message_id.clone(),
            })
            .expect("peer get");
        assert_eq!(response.address.as_deref(), Some(peer_address.as_str()));
        assert_eq!(response.relation, Some(expected));
        let value = serde_json::to_value(&response).expect("serialize response");
        assert_eq!(
            value,
            json!({"address": peer_address, "relation": expected})
        );
        let object = value.as_object().expect("response object");
        assert_eq!(object.len(), 2);
        assert!(!value.to_string().contains("secret body"));
        assert!(!object.contains_key("text"));
        assert!(!object.contains_key("sentAt"));
        assert!(!object.contains_key("kind"));
    }
}

#[tokio::test]
async fn message_peer_get_omits_deleted_expired_missing_and_rejects_malformed_ids() {
    let harness = harness("peer-get-liveness", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let live = [0x92u8; 16];
    let deleted = [0x93u8; 16];
    let expired = [0x94u8; 16];
    for (index, (id, seq)) in [(live, 1u64), (deleted, 2), (expired, 3)]
        .into_iter()
        .enumerate()
    {
        let sealed = envelope::seal(
            &peer_key,
            &peer_address,
            &own,
            &own_public,
            id,
            1_700_000_000_000 + index as u64,
            envelope::KIND_TEXT,
            &envelope::text_inner("body"),
        )
        .expect("seal");
        harness
            .service
            .apply_inbound(&envelope::encode(&sealed), seq)
            .expect("apply")
            .expect("inserted");
    }
    let live_id = rows::message_id_text(&live);
    let deleted_id = rows::message_id_text(&deleted);
    let expired_id = rows::message_id_text(&expired);
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET deleted_at = 1 WHERE id = ?1",
                [&deleted_id],
            )?;
            Ok(())
        })
        .expect("tombstone");
    set_row_expire_at(&harness, &expired_id, 1);

    let response = harness
        .service
        .message_peer_get(MessagePeerGetRequest {
            message_id: live_id.clone(),
        })
        .expect("live row");
    assert_eq!(response.address.as_deref(), Some(peer_address.as_str()));

    for hidden in [deleted_id, expired_id, rows::message_id_text(&[0x95u8; 16])] {
        let response = harness
            .service
            .message_peer_get(MessagePeerGetRequest { message_id: hidden })
            .expect("hidden row");
        assert!(response.address.is_none());
        assert!(response.relation.is_none());
        assert_eq!(serde_json::to_value(&response).unwrap(), json!({}));
    }

    let valid = "QkJCQkJCQkJCQkJCQkJCQg";
    for malformed in [
        String::new(),
        "short".to_string(),
        valid[..21].to_string(),
        format!("{valid}A"),
        "QkJCQkJCQkJCQkJCQkJCQ!".to_string(),
    ] {
        let error = harness
            .service
            .message_peer_get(MessagePeerGetRequest {
                message_id: malformed,
            })
            .expect_err("malformed id must reject");
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }
}

#[tokio::test]
async fn message_peer_get_rejects_a_locked_vault() {
    let harness = harness("peer-get-locked", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let id = [0x96u8; 16];
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        id,
        1_700_000_000_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("body"),
    )
    .expect("seal");
    harness
        .service
        .apply_inbound(&envelope::encode(&sealed), 1)
        .expect("apply")
        .expect("inserted");
    let message_id = rows::message_id_text(&id);
    harness.vault.lock().expect("lock");

    let error = harness
        .service
        .message_peer_get(MessagePeerGetRequest { message_id })
        .expect_err("locked vault must reject");
    assert_eq!(error.code, ErrorCode::VaultLocked);
}

#[tokio::test]
async fn message_peer_get_returns_empty_when_the_account_database_does_not_match() {
    let first = harness("peer-get-account-a", false);
    let own = own_address(&first);
    let own_public = first.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let id = [0x97u8; 16];
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        id,
        1_700_000_000_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("body"),
    )
    .expect("seal");
    first
        .service
        .apply_inbound(&envelope::encode(&sealed), 1)
        .expect("apply")
        .expect("inserted");
    let message_id = rows::message_id_text(&id);

    let second = harness("peer-get-account-b", false);
    let response = second
        .service
        .message_peer_get(MessagePeerGetRequest { message_id })
        .expect("other account lookup");
    assert!(response.address.is_none());
    assert!(response.relation.is_none());
    assert_eq!(serde_json::to_value(&response).unwrap(), json!({}));
}

#[tokio::test]
async fn requests_and_blocks_update_the_relation_state() {
    let harness = harness("relations", true);
    login(&harness).await;
    let (_, peer_address) = peer();

    let request_id = http::base64url_encode(&[0x44u8; 16]);
    harness.mock.push(
        200,
        json!({"requests": [{"peer": peer_address, "receivedAt": 10u64, "id": request_id}]})
            .to_string()
            .into_bytes(),
    );
    let listed: RequestListResponse = harness.service.request_list().await.expect("requests");
    assert_eq!(listed.requests.len(), 1);
    assert!(listed.requests[0].preview.is_none());
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );

    harness
        .mock
        .push(200, json!({"acceptedAt": 20u64}).to_string().into_bytes());
    let summary = harness
        .service
        .request_accept(RequestAcceptRequest {
            peer: peer_address.clone(),
        })
        .await
        .expect("accept");
    assert_eq!(
        summary.relation,
        keel_contracts::messaging::Relation::Accepted
    );

    harness
        .mock
        .push(200, json!({"blockedAt": 30u64}).to_string().into_bytes());
    let rejected = harness
        .service
        .request_reject(RequestRejectRequest {
            peer: peer_address.clone(),
        })
        .await
        .expect("reject");
    assert_eq!(rejected.blocked_at, 30);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Blocked
    );

    harness
        .mock
        .push(200, json!({"blockedAt": 111u64}).to_string().into_bytes());
    let pre_snapshot = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness.mock.push(200, pre_snapshot.clone());
    harness
        .mock
        .push(200, json!({"relations": []}).to_string().into_bytes());
    harness.mock.push(200, pre_snapshot.clone());
    let blocked = harness
        .service
        .block_add(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("block");
    assert_eq!(blocked.blocked_at, 111);

    let local: BlockListResponse = harness
        .service
        .block_list(BlockListRequest {
            local_only: Some(true),
        })
        .await
        .expect("local block list");
    assert_eq!(local.blocks.len(), 1);
    assert_eq!(local.blocks[0].blocked_at, 111);

    harness.mock.push(200, pre_snapshot.clone());
    harness
        .mock
        .push(200, json!({"relations": []}).to_string().into_bytes());
    harness.mock.push(200, pre_snapshot);
    let blocks: BlockListResponse = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .expect("block list");
    assert_eq!(blocks.blocks.len(), 1);
    assert_eq!(blocks.blocks[0].blocked_at, 111);

    harness
        .mock
        .push(200, json!({"unblockedAt": 222u64}).to_string().into_bytes());
    let removed = harness
        .service
        .block_remove(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("unblock");
    assert_eq!(removed.unblocked_at, Some(222));
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::None
    );
}

#[tokio::test]
async fn receipts_upgrade_once_and_never_downgrade() {
    let harness = harness("receipts", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "receipts"))
        .await
        .expect("send");

    harness.mock.push(
        200,
        json!({"statuses": [{"id": sent.id, "status": "delivered"}]})
            .to_string()
            .into_bytes(),
    );
    let applied = harness
        .service
        .refresh_receipts(std::slice::from_ref(&sent.id))
        .await
        .expect("statuses");
    assert_eq!(applied.len(), 1);

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages[0].status, MessageStatus::Delivered);

    // A late terminal state must not rewrite a delivered row.
    harness.mock.push(
        200,
        json!({"statuses": [{"id": sent.id, "status": "expired"}]})
            .to_string()
            .into_bytes(),
    );
    let applied = harness
        .service
        .refresh_receipts(&[sent.id])
        .await
        .expect("statuses");
    assert!(applied.is_empty());
}

#[tokio::test]
async fn blocked_and_rejected_relations_hide_inbound_messages() {
    let harness = harness("inbound-blocked", false);
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        [0x5Bu8; 16],
        1_700_000_555_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("blocked text"),
    )
    .expect("seal");
    harness
        .service
        .apply_inbound(&envelope::encode(&sealed), 4)
        .expect("apply");

    for relation in ["blocked", "rejected"] {
        clear_local_block_direct(&harness, &peer_address);
        let expected = if relation == "blocked" {
            set_local_block_direct(&harness, &peer_address, 1, false);
            assert_eq!(
                harness
                    .service
                    .base_relation_of(&peer_address)
                    .expect("base"),
                Relation::Requested
            );
            Relation::Blocked
        } else {
            harness
                .service
                .set_relation(&peer_address, relation, None, None)
                .expect("relation");
            assert!(
                !harness
                    .service
                    .has_local_block(&peer_address)
                    .expect("local block"),
                "the rejected branch must not rely on a leftover local block"
            );
            assert_eq!(
                harness
                    .service
                    .base_relation_of(&peer_address)
                    .expect("base"),
                Relation::Rejected
            );
            Relation::Rejected
        };
        assert_eq!(
            harness
                .service
                .effective_relation_of(&peer_address)
                .expect("relation"),
            expected
        );
        let listed = harness
            .service
            .message_list(MessageListRequest {
                address: peer_address.clone(),
                before_seq: None,
                limit: 10,
            })
            .expect("list");
        assert!(
            listed.messages.is_empty(),
            "{relation} must hide inbound messages"
        );
    }

    clear_local_block_direct(&harness, &peer_address);
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
}

#[tokio::test]
async fn receipt_poll_persists_expiry_and_keeps_the_request_row() {
    let harness = harness("receipt-poll", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "expires"))
        .await
        .expect("send");

    // The idle poll finds the request TTL already elapsed server-side.
    harness.mock.push(
        200,
        json!({"statuses": [{"id": sent.id, "status": "expired"}]})
            .to_string()
            .into_bytes(),
    );
    assert!(harness.service.recover_missed_receipts().await);

    let expired_events = |events: &[MessagingEvent]| {
        events
            .iter()
            .filter(|event| {
                matches!(
                    event,
                    MessagingEvent::ReceiptUpdated(payload)
                        if payload.message_id == sent.id
                            && payload.status == DeliveryStatus::Expired
                )
            })
            .count()
    };
    assert_eq!(expired_events(&harness.events.events()), 1);

    // The row survives so the expired request stays visible; only the inbound
    // (never accepted) side is excluded from its signals.
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].unread, 0);
    assert_eq!(
        conversations[0].last_message_status,
        Some(MessageStatus::Expired)
    );
    assert_eq!(conversations[0].last_preview.as_deref(), Some("expires"));
    // Expiry settles the message, not the relationship.
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("message list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].status, MessageStatus::Expired);

    // The row is terminal now, so it is no longer polled or re-emitted.
    assert!(harness.service.recover_missed_receipts().await);
    assert_eq!(expired_events(&harness.events.events()), 1);
}

#[tokio::test]
async fn an_unaccepted_inbound_request_adds_no_unread_or_preview() {
    let harness = harness("request-gate", true);
    login(&harness).await;
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    harness
        .service
        .message_send(send_request(&peer_address, "client-1", "outbound"))
        .await
        .expect("send");

    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        [0x77u8; 16],
        1_700_000_444_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("their request"),
    )
    .expect("seal");
    harness
        .service
        .apply_inbound(&envelope::encode(&sealed), 9)
        .expect("apply");

    // The row exists only because we initiated; the pending inbound side is
    // neither unread nor previewed.
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].unread, 0);
    assert_eq!(
        conversations[0].relation,
        keel_contracts::messaging::Relation::Requested
    );
    assert_eq!(conversations[0].last_preview.as_deref(), Some("outbound"));
    // The newest inbound row must not become the row's status either.
    assert_eq!(
        conversations[0].last_message_status,
        Some(MessageStatus::Sent)
    );

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].direction, MessageDirection::Out);

    // The request page stays the one place the pending text surfaces.
    harness.mock.push(
        200,
        json!({"requests": [{
            "id": http::base64url_encode(&[0x44u8; 16]),
            "peer": peer_address,
            "receivedAt": 444u64,
        }]})
        .to_string()
        .into_bytes(),
    );
    let requests: RequestListResponse = harness.service.request_list().await.expect("requests");
    assert_eq!(requests.requests.len(), 1);
    assert_eq!(
        requests.requests[0].preview.as_deref(),
        Some("their request")
    );
}

#[tokio::test]
async fn an_accepted_conversation_keeps_an_expired_latest_message() {
    let harness = harness("expired-accepted", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "expires"))
        .await
        .expect("send");
    harness.mock.push(
        200,
        json!({"statuses": [{"id": sent.id, "status": "expired"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&sent.id))
        .await
        .expect("statuses");

    // Accepted conversations survive expiry; the row reports the terminal
    // state so the list can render it.
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(
        conversations[0].relation,
        keel_contracts::messaging::Relation::Accepted
    );
    assert_eq!(
        conversations[0].last_message_status,
        Some(MessageStatus::Expired)
    );
    assert_eq!(conversations[0].last_preview.as_deref(), Some("expires"));
}

#[tokio::test]
async fn receipt_poll_takes_the_oldest_pending_messages() {
    let harness = harness("receipt-window", true);
    login(&harness).await;
    harness
        .service
        .db
        .with_connection(|connection| {
            for seq in 1..=205i64 {
                connection.execute(
                    "INSERT INTO messages \
                     (id, direction, peer, kind, status, sent_at, created_at, local_seq) \
                     VALUES (?1, 2, 'peer', 1, 'sent', ?2, ?2, ?2)",
                    rusqlite::params![format!("m-{seq}"), seq],
                )?;
            }
            Ok(())
        })
        .expect("seed");

    // A backlog larger than the window settles from the oldest row: those are
    // the ones closest to their TTL.
    let ids = harness.service.pending_receipt_ids().expect("pending");
    assert_eq!(ids.len(), 200);
    assert_eq!(ids.first().map(String::as_str), Some("m-1"));
    assert_eq!(ids.last().map(String::as_str), Some("m-200"));
}

#[tokio::test]
async fn receipt_poll_stays_offline_after_lock_or_logout() {
    let harness = harness("receipt-gate", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    harness
        .service
        .message_send(send_request(&peer_address, "client-1", "pending"))
        .await
        .expect("send");
    let before = harness.mock.requests().len();

    harness.service.session_logout().expect("logout");
    assert!(!harness.service.recover_missed_receipts().await);
    assert_eq!(harness.mock.requests().len(), before);

    harness.vault.lock().expect("lock");
    assert!(!harness.service.recover_missed_receipts().await);
    assert_eq!(harness.mock.requests().len(), before);
}

#[tokio::test]
async fn lock_clears_only_the_kernel_media_subtree() {
    let harness = harness("lock-media-scope", true);
    login(&harness).await;
    let shell = harness
        .service
        .media_temp_dir
        .parent()
        .expect("media-tmp root")
        .join("shell");
    std::fs::create_dir_all(&shell).expect("shell dir");
    let kernel_file = harness.service.media_temp_dir.join("handle-a");
    let shell_file = shell.join("draft");
    std::fs::write(&kernel_file, b"decrypted").expect("write kernel");
    std::fs::write(&shell_file, b"draft").expect("write shell");

    harness.vault.lock().expect("lock");

    assert!(!kernel_file.exists());
    assert!(shell_file.exists(), "shell drafts must survive a lock");
}

#[tokio::test]
async fn session_invalidated_lock_clears_session_and_views_but_keeps_local_data() {
    let harness = harness("session-invalidated-lock", true);
    login(&harness).await;
    set_message_expiry(&harness, Some(0));
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(7));
    harness
        .service
        .message_send(send_request(&peer_address, "client-1", "keep me"))
        .await
        .expect("send");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO inbound_quarantine \
                 (id, server_seq, frame, reason, created_at) \
                 VALUES ('q', 1, X'00', 'bad', 1)",
                [],
            )?;
            Ok(())
        })
        .expect("seed quarantine");
    let media_dir = harness._dir.path().join("media-objects");
    std::fs::create_dir_all(&media_dir).expect("media dir");
    let ciphertext = media_dir.join("cipher.bin");
    std::fs::write(&ciphertext, b"ciphertext").expect("write ciphertext");
    let shell_draft = harness._dir.path().join("media-tmp/shell/drafts/draft.txt");
    std::fs::create_dir_all(shell_draft.parent().expect("draft parent")).expect("draft dir");
    std::fs::write(&shell_draft, b"draft").expect("write draft");
    let kernel_temp = harness.service.media_temp_dir.join("view-a");
    std::fs::write(&kernel_temp, b"plaintext").expect("write temp");
    harness
        .service
        .media_handles
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert("m1".to_owned(), kernel_temp.clone());
    harness
        .service
        .record_ws_status(keel_contracts::events::WsStatusPayload {
            state: keel_contracts::events::WsConnectionState::Connected,
            attempt: Some(1),
            retry_in_ms: None,
            close_code: None,
        });
    harness.vault.push_store().set_registered(true);
    assert!(harness.service.session_status().expect("status").logged_in);
    let events_before = harness.events.events().len();
    let epoch_before = harness.gate.epoch();
    let session_epoch_before = harness.service.session_epoch();

    let (status, was_unlocked) = harness
        .vault
        .lock_session_invalidated()
        .expect("session-invalidated lock");

    assert_eq!(status.state, keel_contracts::vault::VaultState::Locked);
    assert!(was_unlocked);
    assert!(!harness.vault.network_enabled());
    assert_eq!(harness.gate.epoch(), epoch_before + 1);
    assert!(harness.service.session_epoch() > session_epoch_before);
    assert!(!harness.service.db().is_open());
    assert!(
        harness
            .service
            .tokens()
            .load()
            .expect("token load")
            .is_none()
    );
    assert!(harness.service.ws_status().is_none());
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    );
    assert!(!kernel_temp.exists(), "kernel decrypted view is removed");
    let session = harness.service.session_status().expect("status after lock");
    assert!(!session.logged_in);
    assert!(session.access_expires_at.is_none());
    assert!(session.connection.is_none());
    assert_eq!(
        harness.events.events().len(),
        events_before,
        "the invalidation lock itself emits no event"
    );

    assert!(ciphertext.exists(), "media ciphertext is preserved");
    assert!(shell_draft.exists(), "shell drafts are preserved");
    assert!(
        harness.vault.push_store().registered(),
        "push state is preserved"
    );
    assert!(harness._dir.path().join("keystore.v1").exists());
    assert_eq!(
        harness
            .service
            .settings_store()
            .settings_get()
            .message_expiry_secs,
        Some(0),
        "settings are preserved"
    );
    let connection =
        rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("reopen db");
    let messages: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )
        .expect("count messages");
    assert_eq!(
        messages, 1,
        "session-invalidated lock must not run the NextLogin cleanup"
    );
    let quarantine: i64 = connection
        .query_row("SELECT COUNT(*) FROM inbound_quarantine", [], |row| {
            row.get(0)
        })
        .expect("count quarantine");
    assert_eq!(quarantine, 0, "quarantined frames are cleared best-effort");
}

#[tokio::test]
async fn an_undelivered_receipt_settles_a_row_already_marked_failed() {
    let harness = harness("receipt-failed-undelivered", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    let _sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "pending"))
        .await
        .expect("send");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );

    // A second send that fails at transport leaves its row `failed` while the
    // request is still pending; that is the state the terminal answer settles.
    harness.mock.push_error(TransportError::Offline);
    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-2", "second"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    let failed = listed.messages.last().expect("failed row");
    assert_eq!(failed.status, MessageStatus::Failed);
    let failed_id = failed.id.clone();

    harness.mock.push(
        200,
        json!({"statuses": [{"id": failed_id, "status": "undelivered"}]})
            .to_string()
            .into_bytes(),
    );
    let applied = harness
        .service
        .refresh_receipts(std::slice::from_ref(&failed_id))
        .await
        .expect("receipts");
    assert!(applied.is_empty(), "the row was already failed");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Rejected
    );
}

#[tokio::test]
async fn blocking_hides_the_conversation_and_unblocking_restores_it() {
    let harness = harness("blocked-hides", true);
    login(&harness).await;
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    harness
        .service
        .message_send(send_request(&peer_address, "client-1", "mine"))
        .await
        .expect("send");
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        [0x6Cu8; 16],
        1_700_000_666_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("theirs"),
    )
    .expect("seal");
    harness
        .service
        .apply_inbound(&envelope::encode(&sealed), 10)
        .expect("apply");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    // Sanity: the accepted conversation sees the inbound side.
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].unread, 1);
    assert_eq!(conversations[0].last_preview.as_deref(), Some("theirs"));

    harness
        .mock
        .push(200, json!({"blockedAt": 111u64}).to_string().into_bytes());
    harness
        .service
        .block_add(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("block");
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert!(
        conversations.is_empty(),
        "a blocked peer leaves the conversation list"
    );

    // History stays local; only the list view hides the peer.
    let (_, peer_key_canonical) = super::rows::peer_key(&peer_address).expect("peer key");
    let stored: i64 = harness
        .service
        .db
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COUNT(*) FROM messages WHERE peer = ?1",
                [peer_key_canonical.as_str()],
                |row| row.get(0),
            )?)
        })
        .expect("count");
    assert_eq!(stored, 2, "blocking keeps the local message history");

    harness
        .mock
        .push(200, json!({"unblockedAt": 222u64}).to_string().into_bytes());
    harness
        .service
        .block_remove(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("unblock");
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].address, peer_address);
    // The accepted base relation survived the block, so unblocking restores
    // inbound readability and the unread badge immediately.
    assert_eq!(conversations[0].unread, 1);
    assert_eq!(conversations[0].last_preview.as_deref(), Some("theirs"));
}

#[tokio::test]
async fn unblocking_restores_a_pure_inbound_accepted_conversation() {
    // Accepted history survives blocking, so unblocking restores a pure-inbound
    // conversation without re-requesting.
    let harness = harness("blocked-inbound", true);
    login(&harness).await;
    let own = own_address(&harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        [0x6Du8; 16],
        1_700_000_667_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("theirs"),
    )
    .expect("seal");
    harness
        .service
        .apply_inbound(&envelope::encode(&sealed), 10)
        .expect("apply");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].unread, 1);

    harness
        .mock
        .push(200, json!({"blockedAt": 111u64}).to_string().into_bytes());
    harness
        .service
        .block_add(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("block");
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert!(conversations.is_empty(), "a blocked peer leaves the list");

    harness
        .mock
        .push(200, json!({"unblockedAt": 222u64}).to_string().into_bytes());
    harness
        .service
        .block_remove(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("unblock");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Accepted
    );
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(
        conversations.len(),
        1,
        "unblocking restores the accepted pure-inbound conversation"
    );
    assert_eq!(conversations[0].unread, 1);
    assert_eq!(conversations[0].last_preview.as_deref(), Some("theirs"));

    // The inbound message itself is never erased locally.
    let (_, peer_key_canonical) = super::rows::peer_key(&peer_address).expect("peer key");
    let stored: i64 = harness
        .service
        .db
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COUNT(*) FROM messages WHERE peer = ?1",
                [peer_key_canonical.as_str()],
                |row| row.get(0),
            )?)
        })
        .expect("count");
    assert_eq!(stored, 1, "unblocking keeps the local message history");
}

#[tokio::test]
async fn a_peer_side_block_has_no_local_signal_and_keeps_the_conversation() {
    let harness = harness("blocked-by-peer", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    harness
        .service
        .message_send(send_request(&peer_address, "client-1", "mine"))
        .await
        .expect("send");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    // The server hides an actively blocked pair from /v1/relations and never
    // notifies the blocked side, so an empty page is all the client sees.
    harness
        .mock
        .push(200, json!({"relations": []}).to_string().into_bytes());
    let synced = harness
        .service
        .relations_sync(RelationsSyncRequest { cursor: None })
        .await
        .expect("sync");
    assert_eq!(synced.updated, 0);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Accepted
    );
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].address, peer_address);
}

#[tokio::test]
async fn delivered_promotes_a_pending_request_to_accepted() {
    let harness = harness("receipt-accept", true);
    login(&harness).await;

    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("send");
    // The send path itself must record the pending request.
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );

    harness.mock.push(
        200,
        json!({"statuses": [{"id": sent.id, "status": "delivered"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&sent.id))
        .await
        .expect("receipts");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Accepted
    );

    // Once accepted, an undelivered terminal state never demotes the relation.
    harness.mock.push_fn(accepted(6));
    let second = harness
        .service
        .message_send(send_request(&peer_address, "client-2", "still here"))
        .await
        .expect("send");
    harness.mock.push(
        200,
        json!({"statuses": [{"id": second.id, "status": "undelivered"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&second.id))
        .await
        .expect("receipts");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Accepted
    );
}

#[tokio::test]
async fn undelivered_settles_a_pending_request_as_rejected_and_a_retry_restores_it() {
    let harness = harness("receipt-reject", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("send");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );

    let relation_events = |events: &[MessagingEvent]| {
        events
            .iter()
            .filter(|event| matches!(event, MessagingEvent::RelationUpdated(_)))
            .count()
    };
    let before = relation_events(&harness.events.events());

    harness.mock.push(
        200,
        json!({"statuses": [{"id": sent.id, "status": "undelivered"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&sent.id))
        .await
        .expect("receipts");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Rejected
    );
    // The open chat refetches on this event, so the pending banner goes away.
    assert_eq!(
        relation_events(&harness.events.events()),
        before + 1,
        "settling a request must emit relation-updated"
    );

    // The row survives (we have outbound) with no pending/unread signal.
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(
        conversations[0].relation,
        keel_contracts::messaging::Relation::Rejected
    );
    assert_eq!(conversations[0].unread, 0);
}

#[tokio::test]
async fn a_retry_after_undelivered_restores_the_pending_request() {
    let harness = harness("receipt-reject-retry", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("send");
    harness.mock.push(
        200,
        json!({"statuses": [{"id": sent.id, "status": "undelivered"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&sent.id))
        .await
        .expect("receipts");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Rejected
    );

    // Retry is kept: a successful resend puts the request back to pending and
    // must notify the UI, so the chat stops showing the terminal state.
    let relation_events = |events: &[MessagingEvent]| {
        events
            .iter()
            .filter(|event| matches!(event, MessagingEvent::RelationUpdated(_)))
            .count()
    };
    let before = relation_events(&harness.events.events());
    harness.mock.push_fn(accepted(7));
    let retried = harness
        .service
        .message_retry(MessageRetryRequest { id: sent.id })
        .await
        .expect("retry");
    assert_eq!(retried.status, MessageStatus::Sent);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );
    assert_eq!(
        relation_events(&harness.events.events()),
        before + 1,
        "restoring a pending request must notify the UI"
    );
}

#[tokio::test]
async fn ack_sends_base64url_ids() {
    let harness = harness("ack", true);
    login(&harness).await;
    let id = http::base64url_encode(&[0x55u8; 16]);
    harness
        .mock
        .push(200, json!({"acked": [id]}).to_string().into_bytes());
    let response = harness
        .service
        .message_ack(MessageAckRequest {
            ids: vec![id.clone()],
        })
        .await
        .expect("ack");
    assert_eq!(response.acked, vec![id]);
}

#[tokio::test]
async fn session_changes_emit_session_updated_events() {
    let harness = harness("session-events", true);
    login(&harness).await;
    match harness.events.events().last() {
        Some(MessagingEvent::SessionUpdated(payload)) => {
            assert!(payload.logged_in);
            assert_eq!(payload.access_expires_at, Some(FAR_FUTURE));
        }
        other => panic!("expected session-updated after login, got {other:?}"),
    }

    harness.service.session_logout().expect("logout");
    match harness.events.events().last() {
        Some(MessagingEvent::SessionUpdated(payload)) => {
            assert!(!payload.logged_in);
            assert_eq!(payload.access_expires_at, None);
        }
        other => panic!("expected session-updated after logout, got {other:?}"),
    }
}

#[tokio::test]
async fn a_failed_refresh_emits_a_logged_out_session_event() {
    let harness = harness("session-events-fail", true);
    login(&harness).await;
    harness
        .mock
        .push(401, br#"{"error":{"code":"unauthorized"}}"#.to_vec());
    let error = harness.service.recover_auth().await.unwrap_err();
    assert_eq!(error.code, ErrorCode::AuthFailed);
    let events = harness.events.events();
    let status_at = events
        .iter()
        .position(|event| {
            matches!(
                event,
                MessagingEvent::WsStatus(payload)
                    if payload.state == keel_contracts::events::WsConnectionState::Stopped
                        && payload.close_code == Some(4401)
            )
        })
        .expect("a stopped 4401 status");
    let logout_at = events
        .iter()
        .position(
            |event| matches!(event, MessagingEvent::SessionUpdated(payload) if !payload.logged_in),
        )
        .expect("a logged-out session event");
    assert!(
        status_at < logout_at,
        "ws-status stopped(4401) must precede session-updated (status {status_at}, logout {logout_at})"
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(
                event,
                MessagingEvent::WsStatus(payload)
                    if payload.state == keel_contracts::events::WsConnectionState::Stopped
                        && payload.close_code == Some(4401)
            ))
            .count(),
        1,
        "stopped(4401) is published exactly once"
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| {
                matches!(event, MessagingEvent::SessionUpdated(payload) if !payload.logged_in)
            })
            .count(),
        1,
        "session-updated loggedIn:false is emitted exactly once"
    );
    assert!(!harness.service.session_status().expect("status").logged_in);
}

#[tokio::test]
async fn client_ids_are_scoped_to_the_peer() {
    let harness = harness("client-id-scope", true);
    login(&harness).await;
    let (_, first_peer) = peer();
    let (_, second_peer) = peer_with([0x33; 16]);
    harness.mock.push_fn(accepted(5));
    harness.mock.push_fn(accepted(6));

    let first = harness
        .service
        .message_send(send_request(&first_peer, "shared-id", "one"))
        .await
        .expect("first");
    let second = harness
        .service
        .message_send(send_request(&second_peer, "shared-id", "two"))
        .await
        .expect("second");

    assert_ne!(
        first.id, second.id,
        "the same clientId must not alias peers"
    );
    assert_eq!(harness.mock.requests().len(), 4, "both sends hit the API");
}

use keel_contracts::media::{
    MediaDownloadRequest, MediaExtraMeta, MediaKind, MediaPlaintextSource, MediaUploadRequest,
    MediaVariant,
};
use keel_contracts::messaging::MessageAttachment;

fn media_upload_request(peer: &str) -> MediaUploadRequest {
    MediaUploadRequest {
        task_id: "task-1".into(),
        upload_id: "upload-1".into(),
        message_id: "message-1".into(),
        attachment_id: "att-1".into(),
        to: peer.into(),
        variant: MediaVariant::Media,
        kind: MediaKind::Image,
        mime: "image/jpeg".into(),
        plaintext_size: 3,
        plaintext: MediaPlaintextSource::Bytes {
            bytes: vec![1, 2, 3],
        },
        extra_meta: Some(MediaExtraMeta {
            duration_ms: None,
            width: Some(1),
            height: Some(1),
        }),
    }
}

fn upload_accepted(request: &HttpRequest) -> HttpResponse {
    let ciphertext_size = request.body.as_ref().map_or(0, Vec::len) as u64;
    let sha = request
        .headers
        .iter()
        .find(|(name, _)| name == "X-Keel-Ciphertext-Sha256")
        .map(|(_, value)| value.clone())
        .unwrap_or_default();
    HttpResponse {
        status: 200,
        body: json!({
            "mediaId": "media-1",
            "acceptedAt": 100u64,
            "expiresAt": 200u64,
            "ciphertextSize": ciphertext_size,
            "ciphertextSha256": sha,
        })
        .to_string()
        .into_bytes(),
        retry_after_ms: None,
    }
}

#[tokio::test]
async fn media_upload_maps_server_membership_required() {
    let harness = harness("media-membership", true);
    login(&harness).await;
    let (_, peer) = peer();
    harness.mock.push_fn(|_| HttpResponse {
        status: 403,
        body: json!({ "error": { "code": "membership_required" } })
            .to_string()
            .into_bytes(),
        retry_after_ms: None,
    });
    let error = harness
        .service
        .media_upload(media_upload_request(&peer))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::MembershipRequired);
}

#[tokio::test]
async fn media_upload_then_send_and_list_round_trip() {
    let harness = harness("media-send", true);
    login(&harness).await;
    let (_, peer) = peer();

    harness.mock.push_fn(upload_accepted);
    let uploaded = harness
        .service
        .media_upload(media_upload_request(&peer))
        .await
        .expect("upload");
    assert_eq!(uploaded.media_id, "media-1");
    assert!(uploaded.ciphertext_size > 0);
    assert!(harness.events.events().iter().any(|event| matches!(
        event,
        MessagingEvent::MediaUploadProgress(payload)
            if payload.phase == keel_contracts::media::MediaTaskPhase::Completed
    )));

    harness
        .service
        .set_relation(&peer, "accepted", None, None)
        .expect("relation");
    harness.mock.push_fn(accepted(7));
    let sent = harness
        .service
        .message_send(MessageSendRequest {
            to: peer.clone(),
            client_id: "client-media".into(),
            kind: MessageKind::Media,
            text: Some("caption".into()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-1".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-1".into(),
                preview_media_id: None,
                filename: None,
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: None,
        })
        .await
        .expect("send");
    assert_eq!(sent.status, MessageStatus::Sent);

    let request = harness
        .mock
        .requests()
        .into_iter()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("message request");
    let body: Value = serde_json::from_slice(request.body.as_deref().expect("body")).expect("json");
    assert_eq!(body["mediaIds"], json!(["media-1"]));
    let wire =
        http::base64url_decode(body["envelope"].as_str().expect("envelope")).expect("base64url");
    let envelope = envelope::decode(&wire).expect("envelope decode");
    assert_eq!(envelope.header.kind, envelope::KIND_MEDIA);

    let list = harness
        .service
        .message_list(MessageListRequest {
            address: peer,
            before_seq: None,
            limit: 20,
        })
        .expect("list");
    assert_eq!(list.messages.len(), 1);
    let message = &list.messages[0];
    assert_eq!(message.kind, MessageKind::Media);
    assert_eq!(message.text.as_deref(), Some("caption"));
    let attachments = message.attachments.as_ref().expect("attachments");
    assert_eq!(attachments.len(), 1);
    assert_eq!(attachments[0].media_id, "media-1");
    assert_eq!(attachments[0].plaintext_size, 3);
}

#[tokio::test]
async fn media_send_rejects_duplicate_attachments_locally() {
    let harness = harness("media-dup", true);
    login(&harness).await;
    let (_, peer) = peer();

    harness.mock.push_fn(upload_accepted);
    harness
        .service
        .media_upload(media_upload_request(&peer))
        .await
        .expect("upload");
    harness
        .service
        .set_relation(&peer, "accepted", None, None)
        .expect("relation");

    let attachment = MessageAttachment {
        attachment_id: "att-1".into(),
        kind: MediaKind::Image,
        mime: "image/jpeg".into(),
        plaintext_size: 3,
        media_id: "media-1".into(),
        preview_media_id: None,
        filename: None,
        duration_ms: None,
        width: Some(1),
        height: Some(1),
    };
    let error = harness
        .service
        .message_send(MessageSendRequest {
            to: peer.clone(),
            client_id: "client-dup".into(),
            kind: MessageKind::Media,
            text: None,
            attachments: Some(vec![attachment.clone(), attachment]),
            reply_to: None,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(
        !harness
            .mock
            .requests()
            .iter()
            .any(|request| request.url.ends_with("/v1/messages")),
        "duplicates are rejected before any message request"
    );
}

#[tokio::test]
async fn media_download_decrypts_into_a_protected_handle() {
    let harness = harness("media-download", true);
    login(&harness).await;
    let (_, peer) = peer();

    harness.mock.push_fn(upload_accepted);
    harness
        .service
        .media_upload(media_upload_request(&peer))
        .await
        .expect("upload");
    let ciphertext = harness
        .mock
        .requests()
        .into_iter()
        .find(|request| request.url.ends_with("/v1/media"))
        .and_then(|request| request.body)
        .expect("upload body");

    harness.mock.push(
        200,
        json!({"url": "https://cdn.test/c", "expiresAt": FAR_FUTURE})
            .to_string()
            .into_bytes(),
    );
    harness.mock.push(200, ciphertext);

    let downloaded = harness
        .service
        .media_download(MediaDownloadRequest {
            task_id: "task-download".into(),
            media_id: "media-1".into(),
        })
        .await
        .expect("download");
    assert_eq!(downloaded.meta.mime, "image/jpeg");
    assert_eq!(downloaded.meta.plaintext_size, 3);
    let keel_contracts::media::MediaPayload::Handle { handle } = &downloaded.payload else {
        panic!("expected a handle");
    };
    let plaintext = std::fs::read(handle).expect("temp file");
    assert_eq!(plaintext, vec![1, 2, 3]);
    assert!(handle.contains("media-tmp"));
    assert!(harness.events.events().iter().any(|event| matches!(
        event,
        MessagingEvent::MediaDownloadProgress(payload)
            if payload.phase == keel_contracts::media::MediaTaskPhase::Completed
    )));
}

fn inbound_download_request(task_id: &str) -> MediaDownloadRequest {
    MediaDownloadRequest {
        task_id: task_id.into(),
        media_id: "media-in".into(),
    }
}

fn serve_inbound_download(harness: &Harness, ciphertext: Vec<u8>) {
    harness.mock.push(
        200,
        json!({"url": "https://cdn.test/c", "expiresAt": FAR_FUTURE})
            .to_string()
            .into_bytes(),
    );
    harness.mock.push(200, ciphertext);
}

#[tokio::test]
async fn persisted_download_survives_restart_without_network() {
    let harness = harness("media-persist", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    harness.service.apply_inbound(&bytes, 5).expect("inbound");
    serve_inbound_download(&harness, ciphertext.clone());

    let first = harness
        .service
        .media_download(inbound_download_request("task-a"))
        .await
        .expect("download");
    let keel_contracts::media::MediaPayload::Handle { handle } = &first.payload else {
        panic!("expected a handle");
    };
    assert_eq!(std::fs::read(handle).expect("plaintext"), vec![9u8; 5]);

    let persisted: Option<String> = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT ciphertext_path FROM media_objects WHERE media_id = 'media-in'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("query");
    let persisted = persisted.expect("the ciphertext must be persisted to a file");
    assert_eq!(persisted, "recv/media-in.ct");
    let stored = harness._dir.path().join("media-objects").join(&persisted);
    assert_eq!(
        std::fs::read(&stored).expect("stored ciphertext"),
        ciphertext,
        "the file keeps the exact downloaded ciphertext"
    );

    // Simulates lock + restart: a fresh service clears the temp view cache
    // and reopens the same library.
    let restarted = MessagingService::open_ready(
        Arc::clone(&harness.vault),
        harness._dir.path().join("messages.db"),
        "https://api.test",
        Arc::clone(&harness.mock) as Arc<dyn HttpTransport>,
        Arc::new(super::tokens::MemoryTokenStore::new())
            as Arc<dyn super::tokens::RefreshTokenStore>,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&harness.gate),
        ReadyOrigin::CommitOrImport,
        LoginBoundary::Resume,
        Arc::new(
            crate::SettingsStore::open(harness._dir.path().join("settings.json"), 60)
                .expect("settings"),
        ),
        Arc::clone(&harness.events) as Arc<dyn MessagingEventSink>,
    )
    .expect("restart");
    assert!(!std::path::Path::new(handle).exists());

    let before = harness.mock.requests().len();
    let second = restarted
        .media_download(inbound_download_request("task-b"))
        .await
        .expect("offline download");
    let keel_contracts::media::MediaPayload::Handle { handle } = &second.payload else {
        panic!("expected a handle");
    };
    assert_eq!(std::fs::read(handle).expect("plaintext"), vec![9u8; 5]);
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "the persisted copy needs no network"
    );
}

#[tokio::test]
async fn a_missing_ciphertext_file_is_refetched_and_rewritten() {
    let harness = harness("media-refetch", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    harness.service.apply_inbound(&bytes, 5).expect("inbound");
    serve_inbound_download(&harness, ciphertext.clone());
    harness
        .service
        .media_download(inbound_download_request("task-a"))
        .await
        .expect("first download");
    let stored = harness._dir.path().join("media-objects/recv/media-in.ct");
    assert!(stored.is_file());
    std::fs::remove_file(&stored).expect("lose the file");

    serve_inbound_download(&harness, ciphertext);
    harness
        .service
        .media_download(inbound_download_request("task-b"))
        .await
        .expect("refetch");
    assert!(
        stored.is_file(),
        "the re-fetched ciphertext is persisted again at the same path"
    );
}

#[tokio::test]
async fn sweep_removes_an_aged_orphan_and_reads_stay_healthy() {
    let harness = harness("media-sweep-read", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    harness.service.apply_inbound(&bytes, 5).expect("inbound");
    serve_inbound_download(&harness, ciphertext);
    harness
        .service
        .media_download(inbound_download_request("task-a"))
        .await
        .expect("download");
    let stored = harness._dir.path().join("media-objects/recv/media-in.ct");
    assert!(stored.is_file());

    let orphan = harness._dir.path().join("media-objects/sent/orphan.ct");
    std::fs::write(&orphan, b"orphan").expect("orphan");
    let old = std::time::SystemTime::now()
        - std::time::Duration::from_millis(super::media_files::ORPHAN_GRACE_MS + 1);
    std::fs::File::options()
        .write(true)
        .open(&orphan)
        .expect("open")
        .set_modified(old)
        .expect("backdate");
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("now")
        .as_millis() as u64;
    let db = Arc::clone(harness.service.db());
    let stats = super::sweep_media_objects_guarded(
        &db,
        &super::media_files::MediaFiles::new(db.path()),
        &harness.gate,
        now_ms,
    )
    .expect("sweep");

    assert_eq!(stats.deleted, 1, "the aged orphan goes");
    assert!(!orphan.exists());
    assert!(stored.is_file(), "a referenced file is never swept");

    // Reads stay healthy: the persisted object still opens offline.
    let before = harness.mock.requests().len();
    harness
        .service
        .media_download(inbound_download_request("task-b"))
        .await
        .expect("read after sweep");
    assert_eq!(harness.mock.requests().len(), before);
}

#[test]
fn a_closed_database_cancels_the_sweep_without_deleting_anything() {
    let dir = TestDir::new("media-sweep-closed");
    let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
    let db = super::db::MessageDb::open(dir.path().join("messages.db")).expect("db");
    let files = super::media_files::MediaFiles::new(db.path());
    files.ensure().expect("ensure");
    files.store("sent/orphan.ct", b"x").expect("store");
    let old = std::time::SystemTime::now()
        - std::time::Duration::from_millis(super::media_files::ORPHAN_GRACE_MS + 1);
    std::fs::File::options()
        .write(true)
        .open(dir.path().join("media-objects/sent/orphan.ct"))
        .expect("open")
        .set_modified(old)
        .expect("backdate");
    db.close();

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("now")
        .as_millis() as u64;
    assert!(
        super::sweep_media_objects_guarded(&db, &files, &gate, now_ms).is_none(),
        "no reference set means the whole round is cancelled"
    );
    assert!(
        files.exists("sent/orphan.ct"),
        "not a single file is deleted without references"
    );
}

#[tokio::test]
async fn download_fails_closed_when_persistence_fails() {
    let harness = harness("media-persist-fail", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    harness.service.apply_inbound(&bytes, 5).expect("inbound");
    serve_inbound_download(&harness, ciphertext);

    // Reads keep working while every write fails: the only failure left is
    // persisting the fetched ciphertext.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute_batch("PRAGMA query_only = ON")?;
            Ok(())
        })
        .expect("query_only");

    let error = harness
        .service
        .media_download(inbound_download_request("task-f"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Internal);
    assert!(
        !harness
            .mock
            .requests()
            .iter()
            .any(|request| request.url.ends_with("/v1/media/ack")),
        "a failed download never acks"
    );

    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute_batch("PRAGMA query_only = OFF")?;
            let persisted: Option<String> = connection.query_row(
                "SELECT ciphertext_path FROM media_objects WHERE media_id = 'media-in'",
                [],
                |row| row.get(0),
            )?;
            assert!(persisted.is_none(), "nothing was persisted");
            Ok(())
        })
        .expect("checks");
    assert!(
        !harness
            ._dir
            .path()
            .join("media-objects/recv/media-in.ct")
            .exists(),
        "a failed row update removes the file it just wrote"
    );
}

#[tokio::test]
async fn ack_requires_persistence_and_keeps_the_local_copy() {
    let harness = harness("media-ack", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    harness.service.apply_inbound(&bytes, 5).expect("inbound");

    // Ack before the receiver has a persistent copy is refused locally.
    let error = harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "media-in".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);

    serve_inbound_download(&harness, ciphertext);
    harness
        .service
        .media_download(inbound_download_request("task-c"))
        .await
        .expect("download");

    harness
        .mock
        .push(200, json!({"acked": ["media-in"]}).to_string().into_bytes());
    let acked = harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "media-in".into(),
        })
        .await
        .expect("ack");
    assert!(!acked.already_acked);
    assert!(acked.acked_at.is_some());

    let (ciphertext_now, acked_at): (Option<String>, Option<i64>) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT ciphertext_path, acked_at FROM media_objects WHERE media_id = 'media-in'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("query");
    let ciphertext_now = ciphertext_now.expect("ack keeps the persisted copy");
    assert!(
        harness
            ._dir
            .path()
            .join("media-objects")
            .join(&ciphertext_now)
            .is_file(),
        "the ciphertext file survives the ack"
    );
    let acked_at = acked_at.expect("acked_at");

    let before = harness.mock.requests().len();
    let repeated = harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "media-in".into(),
        })
        .await
        .expect("repeat ack");
    assert!(repeated.already_acked);
    assert_eq!(repeated.acked_at, Some(acked_at as u64));
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "a repeated ack is local"
    );

    // A lost local copy after ack cannot be re-fetched: the server object is
    // gone by contract.
    let lost = harness
        ._dir
        .path()
        .join("media-objects")
        .join(&ciphertext_now);
    let _ = std::fs::remove_file(&lost);
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE media_objects SET ciphertext_path = NULL, ciphertext_sha256 = NULL \
                 WHERE media_id = 'media-in'",
                [],
            )?;
            Ok(())
        })
        .expect("lose copy");
    let error = harness
        .service
        .media_download(inbound_download_request("task-d"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::MediaExpired);
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "an acked object never goes back to the server"
    );
}

#[tokio::test]
async fn media_upload_stores_the_ciphertext_in_a_file() {
    let harness = harness("media-upload-file", true);
    login(&harness).await;
    let (_, peer) = peer();
    harness.mock.push_fn(upload_accepted);

    harness
        .service
        .media_upload(media_upload_request(&peer))
        .await
        .expect("upload");
    let body = harness
        .mock
        .requests()
        .into_iter()
        .find(|request| request.url.ends_with("/v1/media"))
        .and_then(|request| request.body)
        .expect("upload body");

    let path: Option<String> = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT ciphertext_path FROM media_objects WHERE upload_id = 'upload-1'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("row");
    assert_eq!(path.as_deref(), Some("sent/upload-1.ct"));
    let stored = harness._dir.path().join("media-objects/sent/upload-1.ct");
    assert_eq!(
        std::fs::read(&stored).expect("stored ciphertext"),
        body,
        "the file holds exactly the ciphertext that was uploaded"
    );
}

#[tokio::test]
async fn referenced_media_paths_lists_only_stored_objects() {
    let harness = harness("media-referenced-paths", true);
    login(&harness).await;
    let (_, peer) = peer();
    harness.mock.push_fn(upload_accepted);

    assert!(
        harness
            .service
            .db()
            .referenced_media_paths()
            .expect("paths")
            .is_empty(),
        "a fresh database references no objects"
    );

    harness
        .service
        .media_upload(media_upload_request(&peer))
        .await
        .expect("upload");

    assert_eq!(
        harness
            .service
            .db()
            .referenced_media_paths()
            .expect("paths"),
        std::collections::HashSet::from(["sent/upload-1.ct".to_owned()])
    );
}

#[tokio::test]
async fn media_retry_reuses_the_stored_ciphertext_file() {
    let harness = harness("media-retry-file", true);
    login(&harness).await;
    let (_, peer) = peer();

    // First attempt fails on the wire after the row and the file landed.
    harness.mock.push_error(TransportError::Offline);
    harness
        .service
        .media_upload(media_upload_request(&peer))
        .await
        .unwrap_err();

    let stored = harness._dir.path().join("media-objects/sent/upload-1.ct");
    let before = std::fs::read(&stored).expect("stored file");
    let modified_before = std::fs::metadata(&stored)
        .expect("meta")
        .modified()
        .expect("mtime");

    // A retry carries different plaintext bytes; reuse must not re-encrypt.
    let mut retry = media_upload_request(&peer);
    retry.plaintext = MediaPlaintextSource::Bytes {
        bytes: vec![7, 7, 7],
    };
    harness.mock.push_fn(upload_accepted);
    harness.service.media_upload(retry).await.expect("retry");

    let bodies: Vec<Vec<u8>> = harness
        .mock
        .requests()
        .iter()
        .filter(|request| request.url.ends_with("/v1/media"))
        .filter_map(|request| request.body.clone())
        .collect();
    assert_eq!(bodies.len(), 2, "two upload attempts are logged");
    assert_eq!(
        bodies[1], before,
        "the retry ships the stored ciphertext, not a re-encryption"
    );
    assert_eq!(
        std::fs::read(&stored).expect("file after retry"),
        before,
        "the stored object is untouched"
    );
    // Supplementary signal only: the byte comparison above is the primary
    // assertion, so a coarse-timestamp filesystem cannot make this flaky.
    assert_eq!(
        std::fs::metadata(&stored)
            .expect("meta")
            .modified()
            .expect("mtime"),
        modified_before,
        "the retry does not rewrite the file"
    );
}

#[tokio::test]
async fn inbound_media_id_must_be_path_safe() {
    let harness = harness("media-bad-id", false);
    let (bytes, _) = inbound_media_object_for(&harness, "bad/id", 0x78);
    let payload = harness
        .service
        .apply_inbound_classified(&bytes, 21)
        .expect("terminal frame is handled")
        .expect("placeholder inserted");
    assert_eq!(payload.server_seq, 21);
    let id_text = http::base64url_encode(&[0x78; 16]);
    assert_eq!(
        placeholder_of(&harness, &id_text).as_deref(),
        Some("invalid_media"),
        "an id that cannot become a file name fails closed"
    );
    let media_rows: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("count");
    assert_eq!(media_rows, 0, "no media row is written for a bad id");
}

fn downloaded_handle(response: &keel_contracts::media::MediaDownloadResponse) -> &str {
    let keel_contracts::media::MediaPayload::Handle { handle } = &response.payload else {
        panic!("expected a handle");
    };
    handle
}
fn media_download_for(task_id: &str, media_id: &str) -> MediaDownloadRequest {
    MediaDownloadRequest {
        task_id: task_id.into(),
        media_id: media_id.into(),
    }
}

fn media_row(harness: &Harness, media_id: &str) -> (Option<String>, Option<i64>) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT ciphertext_path, acked_at FROM media_objects WHERE media_id = ?1",
                [media_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("media row")
}

fn stored_counts(harness: &Harness) -> (i64, i64) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok((
                connection.query_row("SELECT count(*) FROM messages", [], |row| row.get(0))?,
                connection.query_row("SELECT count(*) FROM relations", [], |row| row.get(0))?,
            ))
        })
        .expect("counts")
}

fn kernel_temp_dir(harness: &Harness) -> PathBuf {
    harness._dir.path().join("media-tmp").join("kernel")
}

#[tokio::test]
async fn logout_keeps_media_rows_and_only_clears_session() {
    let harness = harness("media-logout", true);
    login(&harness).await;
    let (acked_envelope, acked_ciphertext) =
        inbound_media_object_for(&harness, "media-acked", 0x71);
    let (saved_envelope, saved_ciphertext) =
        inbound_media_object_for(&harness, "media-saved", 0x72);
    let (meta_envelope, meta_ciphertext) = inbound_media_object_for(&harness, "media-meta", 0x73);
    for (envelope, seq) in [
        (&acked_envelope, 5),
        (&saved_envelope, 6),
        (&meta_envelope, 7),
    ] {
        harness
            .service
            .apply_inbound(envelope, seq)
            .expect("inbound");
    }

    // A was downloaded and acknowledged; B was downloaded only.
    serve_inbound_download(&harness, acked_ciphertext);
    harness
        .service
        .media_download(media_download_for("task-a", "media-acked"))
        .await
        .expect("download acked");
    harness.mock.push(
        200,
        json!({"acked": ["media-acked"]}).to_string().into_bytes(),
    );
    harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "media-acked".into(),
        })
        .await
        .expect("ack");
    serve_inbound_download(&harness, saved_ciphertext);
    harness
        .service
        .media_download(media_download_for("task-b", "media-saved"))
        .await
        .expect("download saved");

    let temp_dir = kernel_temp_dir(&harness);
    assert!(
        std::fs::read_dir(&temp_dir).expect("temp").count() > 0,
        "the decrypted view exists before logout"
    );
    let counts_before = stored_counts(&harness);

    harness.service.session_logout().expect("logout");

    let status = harness.service.session_status().expect("status");
    assert!(!status.logged_in, "logout ends the session");
    assert!(harness.service.tokens().load().expect("tokens").is_none());
    assert_eq!(
        std::fs::read_dir(&temp_dir).expect("temp").count(),
        0,
        "decrypted views are regenerable and go with the session"
    );

    let (row_acked_path, row_acked_at) = media_row(&harness, "media-acked");
    let row_acked_path = row_acked_path.expect("acked ciphertext stays");
    assert!(
        harness
            ._dir
            .path()
            .join("media-objects")
            .join(&row_acked_path)
            .is_file(),
        "the acked ciphertext file stays"
    );
    assert!(row_acked_at.is_some(), "the ack marker stays");
    let (row_saved_path, row_saved_acked) = media_row(&harness, "media-saved");
    assert!(row_saved_path.is_some(), "unacked ciphertext stays");
    assert!(row_saved_acked.is_none());
    let (row_meta_path, row_meta_acked) = media_row(&harness, "media-meta");
    assert!(row_meta_path.is_none(), "never-downloaded metadata stays");
    assert!(row_meta_acked.is_none());
    assert_eq!(
        stored_counts(&harness),
        counts_before,
        "messages and relations stay"
    );

    // Logging back in materializes acknowledged and saved copies locally,
    // without any HTTP; the never-downloaded object still needs the server.
    login(&harness).await;
    let before = harness.mock.requests().len();
    for media_id in ["media-acked", "media-saved"] {
        let downloaded = harness
            .service
            .media_download(media_download_for("task-relogin", media_id))
            .await
            .expect("local materialization");
        assert_eq!(
            std::fs::read(downloaded_handle(&downloaded)).expect("plaintext"),
            vec![9u8; 5]
        );
    }
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "local copies never touch the network"
    );
    serve_inbound_download(&harness, meta_ciphertext);
    let fetched = harness
        .service
        .media_download(media_download_for("task-meta", "media-meta"))
        .await
        .expect("server fetch after relogin");
    assert_eq!(
        std::fs::read(downloaded_handle(&fetched)).expect("plaintext"),
        vec![9u8; 5]
    );
}

#[tokio::test]
async fn end_session_keeps_media_rows() {
    let harness = harness("media-end", true);
    login(&harness).await;
    let (envelope, ciphertext) = inbound_media_object_for(&harness, "media-acked", 0x74);
    let (meta_envelope, _) = inbound_media_object_for(&harness, "media-meta", 0x75);
    harness
        .service
        .apply_inbound(&envelope, 5)
        .expect("inbound");
    harness
        .service
        .apply_inbound(&meta_envelope, 6)
        .expect("inbound");
    serve_inbound_download(&harness, ciphertext);
    harness
        .service
        .media_download(media_download_for("task-end", "media-acked"))
        .await
        .expect("download");

    let temp_dir = kernel_temp_dir(&harness);
    assert!(std::fs::read_dir(&temp_dir).expect("temp").count() > 0);
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO inbound_quarantine (id, server_seq, frame, reason, created_at) \
                 VALUES ('', 99, X'00', 'malformed', 1)",
                [],
            )?;
            Ok(())
        })
        .expect("seed quarantine");
    let quarantine_count = |harness: &Harness| -> i64 {
        harness
            .service
            .db()
            .with_connection(|connection| {
                Ok(
                    connection.query_row("SELECT count(*) FROM inbound_quarantine", [], |row| {
                        row.get(0)
                    })?,
                )
            })
            .expect("quarantine count")
    };
    assert_eq!(quarantine_count(&harness), 1);

    harness.service.end_session();

    assert!(!harness.service.session_status().expect("status").logged_in);
    assert!(harness.service.tokens().load().expect("tokens").is_none());
    assert_eq!(std::fs::read_dir(&temp_dir).expect("temp").count(), 0);
    assert_eq!(
        quarantine_count(&harness),
        0,
        "quarantine rows clear with the session"
    );
    assert!(media_row(&harness, "media-acked").0.is_some());
    assert!(
        media_row(&harness, "media-meta").0.is_none(),
        "undownloaded metadata row stays"
    );
}

#[tokio::test]
async fn truncated_ciphertext_is_not_persisted_and_can_be_retried() {
    let harness = harness("media-truncated", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    harness.service.apply_inbound(&bytes, 5).expect("inbound");

    let truncated = ciphertext[..ciphertext.len() - 5].to_vec();
    serve_inbound_download(&harness, truncated);
    let error = harness
        .service
        .media_download(inbound_download_request("task-t1"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Internal);
    let persisted: Option<String> = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT ciphertext_path FROM media_objects WHERE media_id = 'media-in'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("query");
    assert!(persisted.is_none(), "a bad body never lands in the library");

    serve_inbound_download(&harness, ciphertext);
    harness
        .service
        .media_download(inbound_download_request("task-t2"))
        .await
        .expect("retry");
    let persisted: Option<String> = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT ciphertext_path FROM media_objects WHERE media_id = 'media-in'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("query");
    assert!(persisted.is_some());
}

#[tokio::test]
async fn media_upload_rejects_format_size_and_unknown_media() {
    let harness = harness("media-invalid", true);
    login(&harness).await;
    let (_, peer) = peer();

    let mut gif = media_upload_request(&peer);
    gif.mime = "image/gif".into();
    let error = harness.service.media_upload(gif).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::MediaFormatUnsupported);

    let mut huge = media_upload_request(&peer);
    huge.plaintext_size = 10 * 1024 * 1024 + 1;
    let error = harness.service.media_upload(huge).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::MediaTooLarge);

    harness
        .service
        .set_relation(&peer, "accepted", None, None)
        .expect("relation");
    let error = harness
        .service
        .message_send(MessageSendRequest {
            to: peer.clone(),
            client_id: "client-media".into(),
            kind: MessageKind::Media,
            text: None,
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-1".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "missing".into(),
                preview_media_id: None,
                filename: None,
                duration_ms: None,
                width: None,
                height: None,
            }]),
            reply_to: None,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);

    let ack = harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "unknown".into(),
        })
        .await
        .expect("ack");
    assert!(ack.already_acked);

    let cancel = harness
        .service
        .media_cancel(keel_contracts::media::MediaCancelRequest {
            task_id: "unknown".into(),
        })
        .expect("cancel");
    assert!(!cancel.cancelled);
}

fn quarantine_rows(harness: &Harness) -> Vec<(i64, String)> {
    harness
        .service
        .db()
        .with_connection(|connection| {
            let mut statement = connection
                .prepare("SELECT server_seq, reason FROM inbound_quarantine ORDER BY server_seq")?;
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .expect("quarantine rows")
}

#[tokio::test]
async fn quarantined_frames_advance_the_cursor_and_dedupe_by_seq() {
    let harness = harness("quarantine-dedupe", false);

    assert!(
        harness
            .service
            .record_quarantined_frame(5, b"bad-frame", TerminalReason::Malformed)
            .expect("record"),
        "the first copy inserts"
    );
    assert_eq!(cursor_and_relations(&harness).0, 5);
    assert_eq!(
        quarantine_rows(&harness),
        vec![(5, "malformed".to_string())]
    );

    // Roll the cursor back as a reconnect after a crash would; replaying the
    // same sequence must neither duplicate the row nor lose the cursor again.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE sync_state SET last_applied_seq = 0 WHERE scope = 'inbound'",
                [],
            )?;
            Ok(())
        })
        .expect("reset cursor");

    assert!(
        !harness
            .service
            .record_quarantined_frame(5, b"bad-frame-different", TerminalReason::Undecryptable)
            .expect("replay"),
        "a replay of the same sequence is ignored"
    );
    assert_eq!(cursor_and_relations(&harness).0, 5);
    assert_eq!(
        quarantine_rows(&harness),
        vec![(5, "malformed".to_string())],
        "the original frame and reason are kept"
    );
}

#[tokio::test]
async fn quarantine_entries_expire_after_seven_days() {
    let harness = harness("quarantine-expiry", false);
    harness
        .service
        .record_quarantined_frame(5, b"old-frame", TerminalReason::Malformed)
        .expect("record old");
    harness
        .service
        .record_quarantined_frame(6, b"fresh-frame", TerminalReason::Malformed)
        .expect("record fresh");
    // Age the first entry past the window without touching the second.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE inbound_quarantine SET created_at = 0 WHERE server_seq = 5",
                [],
            )?;
            Ok(())
        })
        .expect("age row");

    assert_eq!(
        harness.service.purge_expired_quarantine().expect("purge"),
        1
    );
    assert_eq!(
        quarantine_rows(&harness),
        vec![(6, "malformed".to_string())],
        "only the fresh entry survives"
    );
    assert_eq!(
        cursor_and_relations(&harness).0,
        6,
        "purging never rewinds the cursor"
    );
}

#[tokio::test]
async fn logout_clears_quarantined_frames() {
    let harness = harness("quarantine-logout", true);
    harness
        .service
        .record_quarantined_frame(5, b"bad-frame", TerminalReason::Malformed)
        .expect("record");
    assert_eq!(quarantine_rows(&harness).len(), 1);

    let response = harness.service.session_logout().expect("logout");
    assert!(response.logged_out);
    assert!(
        quarantine_rows(&harness).is_empty(),
        "logout drops every quarantined frame"
    );
}

#[tokio::test]
async fn a_placeholder_ignores_the_unauthenticated_header_time() {
    let harness = harness("placeholder-sent-at", false);
    let (peer_key, peer_address) = peer();
    let id = [0xC4; 16];
    let id_text = http::base64url_encode(&id);
    let bytes = seal_poison_inbound(&harness, &peer_key, &peer_address, id);
    let before = harness.service.clock().now_ms();

    harness
        .service
        .apply_inbound_classified(&bytes, 21)
        .expect("terminal frame is handled");

    let after = harness.service.clock().now_ms();
    let (sent_at, created_at) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT sent_at, created_at FROM messages WHERE id = ?1",
                rusqlite::params![id_text],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )?)
        })
        .expect("times");
    // The sealed header says 1_700_000_777_000 (2023); an undecryptable
    // placeholder must not take its ordering from unauthenticated bytes.
    assert!(sent_at >= i64::try_from(before).unwrap_or(i64::MAX));
    assert!(sent_at <= i64::try_from(after).unwrap_or(i64::MAX));
    assert_eq!(sent_at, created_at);
}

#[tokio::test]
async fn a_locked_vault_is_transient_before_any_placeholder() {
    let harness = harness("locked-transient", false);
    let (peer_key, peer_address) = peer();
    let bytes = seal_poison_inbound(&harness, &peer_key, &peer_address, [0xC5; 16]);

    harness.vault.lock().expect("lock");
    assert_eq!(
        harness
            .service
            .apply_inbound_classified(&bytes, 22)
            .unwrap_err(),
        InboundFailure::Transient,
        "a locked vault says nothing about the frame"
    );
}

#[tokio::test]
async fn a_write_locked_database_is_transient_and_writes_no_placeholder() {
    let harness = harness("db-busy", false);
    let (peer_key, peer_address) = peer();
    let id = [0xC6; 16];
    let bytes = seal_poison_inbound(&harness, &peer_key, &peer_address, id);

    // Hold a write transaction on the same file from a second connection: the
    // placeholder write then fails with SQLITE_BUSY, which is never terminal.
    let other = rusqlite::Connection::open(harness.service.db().path()).expect("second connection");
    other.execute_batch("BEGIN IMMEDIATE").expect("write lock");

    let failure = harness
        .service
        .apply_inbound_classified(&bytes, 23)
        .unwrap_err();
    assert_eq!(failure, InboundFailure::Transient);

    other.execute_batch("ROLLBACK").expect("release");
    assert_eq!(
        placeholder_of(&harness, &http::base64url_encode(&id)),
        None,
        "a transient failure must not leave a placeholder"
    );
}

fn reset_inbound_cursor(harness: &Harness, value: u64) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE sync_state SET last_applied_seq = ?1 WHERE scope = 'inbound'",
                rusqlite::params![i64::try_from(value).unwrap_or(i64::MAX)],
            )?;
            Ok(())
        })
        .expect("reset cursor");
}

fn seal_control_inbound(harness: &Harness, peer: &KeyPair, address: &str, id: [u8; 16]) -> Vec<u8> {
    let own = own_address(harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let sealed = envelope::seal(
        peer,
        address,
        &own,
        &own_public,
        id,
        1_700_000_777_000,
        envelope::KIND_CONTROL,
        &envelope::ack_inner(&[[0x01; 16]]),
    )
    .expect("seal control");
    envelope::encode(&sealed)
}

#[tokio::test]
async fn control_frames_persist_the_cursor_without_a_row() {
    let harness = harness("control-cursor", false);
    let (peer_key, peer_address) = peer();
    let bytes = seal_control_inbound(&harness, &peer_key, &peer_address, [0xD1; 16]);

    assert!(
        harness
            .service
            .apply_inbound_classified(&bytes, 9)
            .expect("control frame is consumed")
            .is_none(),
        "control frames never produce a message payload"
    );
    assert_eq!(cursor_and_relations(&harness).0, 9);
    assert_eq!(row_count(&harness), 0, "no message row is written");

    // An external rollback must be repaired by the next replay.
    reset_inbound_cursor(&harness, 0);
    assert!(
        harness
            .service
            .apply_inbound_classified(&bytes, 9)
            .expect("replayed control frame")
            .is_none()
    );
    assert_eq!(cursor_and_relations(&harness).0, 9);
}

#[tokio::test]
async fn a_duplicate_frame_backfills_a_rolled_back_cursor() {
    let harness = harness("duplicate-backfill", false);
    let (peer_key, peer_address) = peer();
    let id = [0xD2; 16];
    let bytes = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        id,
        envelope::KIND_TEXT,
        &envelope::text_inner("hello"),
    );

    assert!(
        harness
            .service
            .apply_inbound_classified(&bytes, 7)
            .expect("apply")
            .is_some()
    );
    reset_inbound_cursor(&harness, 0);

    assert!(
        harness
            .service
            .apply_inbound_classified(&bytes, 7)
            .expect("duplicate apply")
            .is_none(),
        "the duplicate does not insert a second row"
    );
    assert_eq!(
        cursor_and_relations(&harness).0,
        7,
        "a consumed duplicate backfills the cursor"
    );
    assert_eq!(row_count(&harness), 1);
}

#[tokio::test]
async fn a_replayed_placeholder_backfills_a_rolled_back_cursor() {
    let harness = harness("placeholder-backfill", false);
    let (peer_key, peer_address) = peer();
    let id = [0xD3; 16];
    let bytes = seal_poison_inbound(&harness, &peer_key, &peer_address, id);
    let id_text = http::base64url_encode(&id);

    assert!(
        harness
            .service
            .apply_inbound_classified(&bytes, 11)
            .expect("apply")
            .is_some()
    );
    assert_eq!(
        placeholder_of(&harness, &id_text).as_deref(),
        Some("undecryptable")
    );
    reset_inbound_cursor(&harness, 0);

    assert!(
        harness
            .service
            .apply_inbound_classified(&bytes, 11)
            .expect("replayed placeholder")
            .is_none(),
        "the replayed placeholder is not inserted twice"
    );
    assert_eq!(
        cursor_and_relations(&harness).0,
        11,
        "a consumed placeholder backfills the cursor"
    );
    assert_eq!(row_count(&harness), 1);
}

// ---- report_submit -------------------------------------------------------

fn report_body(requests: &[HttpRequest]) -> Value {
    let request = requests.last().expect("request");
    serde_json::from_slice(request.body.as_deref().expect("body")).expect("json")
}

fn keys_of(value: &Value) -> std::collections::BTreeSet<String> {
    value.as_object().expect("object").keys().cloned().collect()
}

fn report_request(
    peer: &str,
    category: keel_contracts::report::ReportCategory,
) -> keel_contracts::report::ReportSubmitRequest {
    keel_contracts::report::ReportSubmitRequest {
        peer: peer.to_string(),
        category,
    }
}

#[tokio::test]
async fn report_peer_sends_only_peer_and_category() {
    let harness = harness("report-peer", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let rows_before = row_count(&harness);
    harness.mock.push(
        200,
        json!({"reportId": "r-3", "receivedAt": 1_700_000_000_300u64})
            .to_string()
            .into_bytes(),
    );
    let response = harness
        .service
        .report_submit(report_request(
            &peer_address,
            keel_contracts::report::ReportCategory::Spam,
        ))
        .await
        .expect("report");
    assert_eq!(response.report_id, "r-3");
    assert_eq!(response.received_at, 1_700_000_000_300);

    let requests = harness.mock.requests();
    assert_eq!(requests.len(), 3, "login plus exactly one report request");
    let request = &requests[2];
    assert_eq!(request.method, super::transport::HttpMethod::Post);
    assert!(request.url.ends_with("/v1/report"));
    let body = report_body(&requests);
    assert_eq!(
        keys_of(&body),
        ["category", "peer"]
            .iter()
            .map(|key| (*key).to_owned())
            .collect()
    );
    assert_eq!(body["category"], json!("spam"));
    assert_eq!(body["peer"], json!(peer_address));
    for legacy in [
        "target",
        "includePlaintext",
        "plaintext",
        "messageId",
        "sentAt",
        "envelope",
    ] {
        assert!(
            body.get(legacy).is_none(),
            "legacy key {legacy} must not be sent"
        );
    }
    assert_eq!(row_count(&harness), rows_before);
}

#[tokio::test]
async fn report_repeated_submission_is_not_deduped_by_kernel() {
    let harness = harness("report-repeat", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let rows_before = row_count(&harness);
    harness.mock.push(
        200,
        json!({"reportId": "r-first", "receivedAt": 1_700_000_000_400u64})
            .to_string()
            .into_bytes(),
    );
    harness.mock.push(
        200,
        json!({"reportId": "r-second", "receivedAt": 1_700_000_000_401u64})
            .to_string()
            .into_bytes(),
    );
    let first = harness
        .service
        .report_submit(report_request(
            &peer_address,
            keel_contracts::report::ReportCategory::Harassment,
        ))
        .await
        .expect("first report");
    let second = harness
        .service
        .report_submit(report_request(
            &peer_address,
            keel_contracts::report::ReportCategory::Harassment,
        ))
        .await
        .expect("second report");
    assert_eq!(first.report_id, "r-first");
    assert_eq!(second.report_id, "r-second");

    let requests = harness.mock.requests();
    assert_eq!(requests.len(), 4, "login plus two report requests");
    let first_body = report_body(&requests[..3]);
    let second_body = report_body(&requests);
    assert_eq!(first_body, second_body);
    assert_eq!(
        keys_of(&first_body),
        ["category", "peer"]
            .iter()
            .map(|key| (*key).to_owned())
            .collect()
    );
    assert_eq!(first_body["category"], json!("harassment"));
    assert_eq!(first_body["peer"], json!(peer_address));
    assert_eq!(row_count(&harness), rows_before);
}

#[tokio::test]
async fn report_invalid_peer_is_rejected_without_a_request() {
    let harness = harness("report-invalid-peer", true);
    login(&harness).await;
    let before = harness.mock.requests().len();
    for peer in ["", "not-a-valid-address", "0"] {
        let error = harness
            .service
            .report_submit(report_request(
                peer,
                keel_contracts::report::ReportCategory::Spam,
            ))
            .await
            .unwrap_err();
        assert_eq!(
            error.code,
            ErrorCode::InvalidInput,
            "{peer:?} must be rejected"
        );
    }
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "invalid peer never reaches the network"
    );
}

#[tokio::test]
async fn report_self_is_rejected_without_a_request() {
    let harness = harness("report-self", true);
    login(&harness).await;
    let own = own_address(&harness);
    let before = harness.mock.requests().len();
    let error = harness
        .service
        .report_submit(report_request(
            &own,
            keel_contracts::report::ReportCategory::Spam,
        ))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "self-report never reaches the network"
    );
}

#[tokio::test]
async fn report_network_failure_leaves_no_local_state() {
    let harness = harness("report-offline", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .mock
        .push_error(super::error::TransportError::Offline);
    let rows_before = row_count(&harness);
    let error = harness
        .service
        .report_submit(report_request(
            &peer_address,
            keel_contracts::report::ReportCategory::Other,
        ))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert_eq!(row_count(&harness), rows_before);
}

#[tokio::test]
async fn report_requires_network_gate_before_request() {
    let harness = harness("report-gate", false);
    let (_, peer_address) = peer();
    let error = harness
        .service
        .report_submit(report_request(
            &peer_address,
            keel_contracts::report::ReportCategory::Spam,
        ))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert!(
        harness.mock.requests().is_empty(),
        "offline gate sends no report request"
    );
    assert_eq!(row_count(&harness), 0);
}

#[tokio::test]
async fn report_rate_limit_leaves_no_local_state() {
    let harness = harness("report-rate-limit", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let rows_before = row_count(&harness);
    harness.mock.push_error(TransportError::server(
        429,
        Some("rate_limited"),
        Some(1500),
    ));
    let error = harness
        .service
        .report_submit(report_request(
            &peer_address,
            keel_contracts::report::ReportCategory::Spam,
        ))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::RateLimited);
    assert_eq!(error.retry_after_ms, Some(1500));
    assert_eq!(row_count(&harness), rows_before);
}

#[tokio::test]
async fn relations_sync_merges_without_downgrading() {
    let harness = harness("relations-sync-merge", true);
    login(&harness).await;
    let (_, blocked_peer) = peer_with([0x31; 16]);
    let (_, accepted_peer) = peer_with([0x32; 16]);
    let (_, requested_peer) = peer_with([0x33; 16]);
    let (_, new_accepted_peer) = peer_with([0x34; 16]);
    let (_, new_rejected_peer) = peer_with([0x35; 16]);
    let (_, new_requested_peer) = peer_with([0x36; 16]);
    harness
        .service
        .set_relation(&accepted_peer, "accepted", None, None)
        .expect("accept");
    harness
        .service
        .set_relation(&requested_peer, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &blocked_peer, 1, true);

    harness.mock.push(
        200,
        json!({
            "relations": [
                { "peer": blocked_peer, "state": "accepted", "updatedAt": 1 },
                { "peer": accepted_peer, "state": "rejected", "updatedAt": 2 },
                { "peer": requested_peer, "state": "requestedIn", "updatedAt": 3 },
                { "peer": new_accepted_peer, "state": "accepted", "updatedAt": 4 },
                { "peer": new_rejected_peer, "state": "rejected", "updatedAt": 5 },
                { "peer": new_requested_peer, "state": "requestedOut", "updatedAt": 6 },
            ]
        })
        .to_string()
        .into_bytes(),
    );

    let response = harness
        .service
        .relations_sync(RelationsSyncRequest { cursor: None })
        .await
        .expect("sync");
    assert_eq!(
        response.updated, 4,
        "base accepted merges under a local block"
    );
    assert!(response.next.is_none());

    let relation = |peer: &str| {
        harness
            .service
            .effective_relation_of(peer)
            .expect("relation")
    };
    assert_eq!(
        relation(&blocked_peer),
        Relation::Blocked,
        "local_blocks overlays the base relation"
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&blocked_peer)
            .expect("base relation"),
        Relation::Accepted,
        "the accepted base relation is preserved under the local block"
    );
    assert!(
        harness.service.has_marker(&blocked_peer).expect("marker"),
        "ordinary relations_sync merges base relations without resolving markers"
    );
    assert_eq!(
        relation(&accepted_peer),
        Relation::Accepted,
        "rejected never downgrades accepted"
    );
    assert_eq!(
        relation(&requested_peer),
        Relation::Requested,
        "a pending request stays requested"
    );
    assert_eq!(relation(&new_accepted_peer), Relation::Accepted);
    assert_eq!(relation(&new_rejected_peer), Relation::Rejected);
    assert_eq!(relation(&new_requested_peer), Relation::Requested);
}

#[tokio::test]
async fn relations_sync_passes_the_cursor_and_next_through() {
    let harness = harness("relations-sync-pages", true);
    login(&harness).await;
    let (_, first_peer) = peer_with([0x41; 16]);
    let (_, second_peer) = peer_with([0x42; 16]);

    harness.mock.push(
        200,
        json!({
            "relations": [{ "peer": first_peer, "state": "accepted", "updatedAt": 1 }],
            "next": first_peer,
        })
        .to_string()
        .into_bytes(),
    );
    let first = harness
        .service
        .relations_sync(RelationsSyncRequest { cursor: None })
        .await
        .expect("first page");
    assert_eq!(first.updated, 1);
    assert_eq!(first.next.as_deref(), Some(first_peer.as_str()));
    let url = harness.mock.requests().last().expect("request").url.clone();
    assert!(url.ends_with("/v1/relations"), "unexpected url: {url}");

    harness.mock.push(
        200,
        json!({
            "relations": [{ "peer": second_peer, "state": "requestedIn", "updatedAt": 2 }],
        })
        .to_string()
        .into_bytes(),
    );
    let second = harness
        .service
        .relations_sync(RelationsSyncRequest {
            cursor: Some(first_peer.clone()),
        })
        .await
        .expect("second page");
    assert_eq!(second.updated, 1);
    assert!(second.next.is_none(), "no next ends the walk");
    let url = harness.mock.requests().last().expect("request").url.clone();
    assert!(
        url.ends_with(&format!("/v1/relations?cursor={first_peer}")),
        "the cursor goes back verbatim: {url}"
    );
}

#[tokio::test]
async fn relations_sync_failures_leave_local_state_untouched() {
    let harness = harness("relations-sync-fail", true);
    login(&harness).await;
    let (_, peer_a) = peer_with([0x51; 16]);
    let (_, blocked_peer) = peer_with([0x52; 16]);
    set_local_block_direct(&harness, &blocked_peer, 1, false);

    harness.mock.push_error(TransportError::Offline);
    let error = harness
        .service
        .relations_sync(RelationsSyncRequest { cursor: None })
        .await
        .expect_err("offline");
    assert_eq!(error.code, ErrorCode::Network);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_a)
            .expect("relation"),
        Relation::None
    );

    // A page holding an invalid address aborts before any row is written.
    harness.mock.push(
        200,
        json!({
            "relations": [
                { "peer": peer_a, "state": "accepted", "updatedAt": 1 },
                { "peer": "not-an-address", "state": "accepted", "updatedAt": 2 },
            ]
        })
        .to_string()
        .into_bytes(),
    );
    let error = harness
        .service
        .relations_sync(RelationsSyncRequest { cursor: None })
        .await
        .expect_err("invalid peer");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_a)
            .expect("relation"),
        Relation::None,
        "the valid row in the failed page is not applied"
    );
    assert_eq!(
        harness
            .service
            .effective_relation_of(&blocked_peer)
            .expect("relation"),
        Relation::Blocked
    );
}

// ---- profile in outgoing/incoming frames (phase 2b) ------------------

fn set_own_profile(harness: &Harness, nickname: Option<&str>, avatar_id: Option<u32>) {
    harness
        .service
        .profile_set(ProfileSetRequest {
            nickname: Some(nickname.map(str::to_owned)),
            avatar_id: Some(avatar_id),
        })
        .expect("set profile");
}

fn open_text_inner(harness: &Harness, request: &HttpRequest) -> envelope::ParsedInner {
    let (peer_key, _) = peer();
    let envelope = wire_envelope(request);
    let sender_public = harness.vault.comm_public_key().expect("own key");
    let (_, inner) = envelope::open(&peer_key, &sender_public, &envelope).expect("open");
    envelope::parse_inner_with_meta(&inner).expect("inner")
}

#[tokio::test]
async fn text_send_carries_nickname_and_avatar() {
    let harness = harness("send-profile-text", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    set_own_profile(&harness, Some("Alice"), Some(7));
    harness.mock.push_fn(accepted(5));

    harness
        .service
        .message_send(send_request(&peer_address, "c1", "hello"))
        .await
        .expect("send");

    let parsed = open_text_inner(&harness, harness.mock.requests().last().expect("request"));
    assert_eq!(parsed.payload, envelope::InnerPayload::Text("hello".into()));
    let profile = parsed.profile.expect("profile");
    assert_eq!(profile.nickname.as_deref(), Some("Alice"));
    assert_eq!(profile.avatar_id, Some(7));
}

#[tokio::test]
async fn media_send_carries_nickname_and_avatar() {
    let harness = harness("send-profile-media", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    set_own_profile(&harness, Some("Alice"), Some(7));

    harness.mock.push_fn(upload_accepted);
    harness
        .service
        .media_upload(media_upload_request(&peer_address))
        .await
        .expect("upload");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("relation");
    harness.mock.push_fn(accepted(7));
    harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address.clone(),
            client_id: "client-media".into(),
            kind: MessageKind::Media,
            text: Some("caption".into()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-1".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-1".into(),
                preview_media_id: None,
                filename: None,
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: None,
        })
        .await
        .expect("send");

    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("message request");
    let envelope = wire_envelope(&request);
    assert_eq!(envelope.header.kind, envelope::KIND_MEDIA);
    let sender_public = harness.vault.comm_public_key().expect("own key");
    let (_, inner) = envelope::open(&peer_key, &sender_public, &envelope).expect("open");
    let parsed = envelope::parse_inner_with_meta(&inner).expect("inner");
    assert!(matches!(parsed.payload, envelope::InnerPayload::Media(_)));
    let profile = parsed.profile.expect("profile");
    assert_eq!(profile.nickname.as_deref(), Some("Alice"));
    assert_eq!(profile.avatar_id, Some(7));
}

#[tokio::test]
async fn blank_nickname_and_out_of_pool_avatar_are_not_attached() {
    let harness = harness("send-profile-blank", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    // Bypass profile_set validation to stage a blank nickname and an
    // out-of-pool avatar in the stored row.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO profile (id, nickname, avatar_id, updated_at) VALUES (1, ?1, ?2, 1)",
                rusqlite::params!["   ", 999i64],
            )?;
            Ok(())
        })
        .expect("seed profile");
    harness.mock.push_fn(accepted(5));
    harness
        .service
        .message_send(send_request(&peer_address, "c1", "hello"))
        .await
        .expect("send");

    let parsed = open_text_inner(&harness, harness.mock.requests().last().expect("request"));
    assert_eq!(
        parsed.profile,
        Some(envelope::ProfileFields::default()),
        "blank nickname and out-of-pool avatar are omitted"
    );
}

#[test]
fn first_request_cap_boundary_is_3838() {
    assert!(super::messages::first_request_fits(3838));
    assert!(!super::messages::first_request_fits(3839));
    // A tiny message and an over-cap one, for direction.
    assert!(super::messages::first_request_fits(0));
    assert!(!super::messages::first_request_fits(
        MAX_TEXT_BYTES_FOR_TEST
    ));
}

const MAX_TEXT_BYTES_FOR_TEST: usize = 15 * 1024;

#[tokio::test]
async fn an_over_long_first_request_is_rejected_before_enqueue() {
    let harness = harness("first-request-limit", true);
    let (_, peer_address) = peer();
    let long = "x".repeat(4000);
    let error = harness
        .service
        .message_send(send_request(&peer_address, "c1", &long))
        .await
        .expect_err("over-long first request");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(
        error.message.as_deref(),
        Some("消息过长，请缩短后重发（首条请求上限 4 KiB）")
    );
    // Rejected before enqueue and before any network call.
    let count: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COUNT(*) FROM messages WHERE peer = ?1",
                [&peer_address],
                |row| row.get(0),
            )?)
        })
        .expect("count");
    assert_eq!(count, 0);
    assert_eq!(harness.mock.requests().len(), 0);
}

#[tokio::test]
async fn accepted_conversation_is_not_capped_at_4_kib() {
    let harness = harness("accepted-long", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("relation");
    harness.mock.push_fn(accepted(5));
    let long = "x".repeat(4000);
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "c1", &long))
        .await
        .expect("send");
    assert_eq!(sent.status, MessageStatus::Sent);
}

#[tokio::test]
async fn a_later_send_skips_the_first_request_cap() {
    let harness = harness("second-send", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    // The first small send leaves a local outbound row and a requested
    // relation, so the second send is no longer a first request.
    harness.mock.push_fn(accepted(5));
    harness
        .service
        .message_send(send_request(&peer_address, "c1", "hi"))
        .await
        .expect("first");
    harness.mock.push_fn(accepted(6));
    let long = "x".repeat(4000);
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "c2", &long))
        .await
        .expect("second");
    assert_eq!(sent.status, MessageStatus::Sent);
}

fn inbound_text_with_profile(
    harness: &Harness,
    id: [u8; 16],
    ts: u64,
    text: &str,
    profile: Option<&envelope::ProfileFields>,
) -> Vec<u8> {
    let own = own_address(harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let inner = envelope::text_inner_with_profile(text, profile);
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        id,
        ts,
        envelope::KIND_TEXT,
        &inner,
    )
    .expect("seal");
    envelope::encode(&sealed)
}

#[tokio::test]
async fn inbound_profile_uses_strict_sent_at_order() {
    let harness = harness("inbound-profile-order", true);
    let (_, peer_address) = peer();
    let newer = envelope::ProfileFields {
        nickname: Some("New".into()),
        avatar_id: Some(9),
    };
    let older = envelope::ProfileFields {
        nickname: Some("Old".into()),
        avatar_id: Some(3),
    };
    // Apply the newer frame first, then an older one: the stale frame must
    // not clobber the newer value.
    let bytes = inbound_text_with_profile(&harness, [0xA1; 16], 200, "new", Some(&newer));
    harness.service.apply_inbound(&bytes, 5).expect("new");
    let bytes = inbound_text_with_profile(&harness, [0xA2; 16], 100, "old", Some(&older));
    harness.service.apply_inbound(&bytes, 6).expect("old");
    let got = harness
        .service
        .peer_profile_get(PeerProfileGetRequest {
            peer: peer_address.clone(),
        })
        .expect("get");
    assert_eq!(got.nickname.as_deref(), Some("New"));
    assert_eq!(got.avatar_id, Some(9));

    // A strictly newer frame does overwrite.
    let newest = envelope::ProfileFields {
        nickname: Some("Newer".into()),
        avatar_id: Some(11),
    };
    let bytes = inbound_text_with_profile(&harness, [0xA3; 16], 300, "newer", Some(&newest));
    harness.service.apply_inbound(&bytes, 7).expect("newer");
    let got = harness
        .service
        .peer_profile_get(PeerProfileGetRequest { peer: peer_address })
        .expect("get");
    assert_eq!(got.nickname.as_deref(), Some("Newer"));
    assert_eq!(got.avatar_id, Some(11));
}

#[tokio::test]
async fn inbound_out_of_pool_avatar_is_ignored() {
    let harness = harness("inbound-avatar-range", true);
    let (_, peer_address) = peer();
    let profile = envelope::ProfileFields {
        nickname: Some("Zed".into()),
        avatar_id: Some(AVATAR_POOL_SIZE_FOR_TEST),
    };
    let bytes = inbound_text_with_profile(&harness, [0xB1; 16], 100, "hi", Some(&profile));
    harness.service.apply_inbound(&bytes, 5).expect("apply");
    let got = harness
        .service
        .peer_profile_get(PeerProfileGetRequest { peer: peer_address })
        .expect("get");
    assert_eq!(got.nickname.as_deref(), Some("Zed"));
    assert_eq!(got.avatar_id, None);
    assert_eq!(got.avatar_source, AvatarSource::Derived);
}

const AVATAR_POOL_SIZE_FOR_TEST: u32 = 144;

#[tokio::test]
async fn inbound_invalid_nickname_drops_only_that_field() {
    let harness = harness("inbound-bad-nick", true);
    let (_, peer_address) = peer();
    let profile = envelope::ProfileFields {
        nickname: Some("bad\nnick".into()),
        avatar_id: Some(5),
    };
    let id = [0xC1u8; 16];
    let bytes = inbound_text_with_profile(&harness, id, 100, "body", Some(&profile));
    harness.service.apply_inbound(&bytes, 5).expect("apply");
    let got = harness
        .service
        .peer_profile_get(PeerProfileGetRequest { peer: peer_address })
        .expect("get");
    assert_eq!(got.nickname, None, "the invalid nickname is dropped");
    assert_eq!(got.avatar_id, Some(5), "the avatar still lands");
    // The message itself is still stored.
    let count: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COUNT(*) FROM messages WHERE id = ?1",
                [http::base64url_encode(&id)],
                |row| row.get(0),
            )?)
        })
        .expect("count");
    assert_eq!(count, 1);
}

#[tokio::test]
async fn request_list_reports_peer_nickname_from_peer_profiles() {
    let harness = harness("request-nick", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO peer_profiles (peer, nickname, avatar_id, updated_at) \
                     VALUES (?1, ?2, ?3, 1)",
                rusqlite::params![&peer_address, "Rita", 8i64],
            )?;
            Ok(())
        })
        .expect("seed peer profile");
    let request_id = http::base64url_encode(&[0x44u8; 16]);
    harness.mock.push(
        200,
        json!({"requests": [{"peer": peer_address, "receivedAt": 10u64, "id": request_id}]})
            .to_string()
            .into_bytes(),
    );
    let listed = harness.service.request_list().await.expect("requests");
    assert_eq!(listed.requests.len(), 1);
    assert_eq!(listed.requests[0].peer_nickname.as_deref(), Some("Rita"));
    assert_eq!(
        listed.requests[0].peer_avatar_id, 8,
        "request_list fills the effective avatar id from the peer profile snapshot"
    );
}

#[tokio::test]
async fn request_list_derives_peer_avatar_without_a_profile() {
    let harness = harness("request-avatar-derived", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let request_id = http::base64url_encode(&[0x45u8; 16]);
    harness.mock.push(
        200,
        json!({"requests": [{"peer": peer_address, "receivedAt": 10u64, "id": request_id}]})
            .to_string()
            .into_bytes(),
    );
    let listed = harness.service.request_list().await.expect("requests");
    assert_eq!(listed.requests.len(), 1);
    assert_eq!(
        listed.requests[0].peer_avatar_id,
        effective_avatar(None, &peer_address).0,
        "request_list falls back to the derived avatar id"
    );
}

fn seed_peer_profile_row(
    harness: &Harness,
    peer: &str,
    nickname: Option<&str>,
    avatar: i64,
    updated_at: i64,
) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO peer_profiles (peer, nickname, avatar_id, updated_at) \
                     VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![peer, nickname, avatar, updated_at],
            )?;
            Ok(())
        })
        .expect("seed peer profile");
}

fn peer_profile_updated_at(harness: &Harness, peer: &str) -> i64 {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT updated_at FROM peer_profiles WHERE peer = ?1",
                [peer],
                |row| row.get(0),
            )?)
        })
        .expect("updated_at")
}

#[tokio::test]
async fn outgoing_nickname_is_trimmed_in_the_inner() {
    let harness = harness("send-profile-trim", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    // Bypass `profile_set` so the stored row keeps the padding; the send
    // path re-validates and trims before writing the inner `n`.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO profile (id, nickname, avatar_id, updated_at) \
                     VALUES (1, ?1, NULL, 1)",
                rusqlite::params!["  Alice  "],
            )?;
            Ok(())
        })
        .expect("seed profile");
    harness.mock.push_fn(accepted(5));

    harness
        .service
        .message_send(send_request(&peer_address, "c1", "hello"))
        .await
        .expect("send");

    let parsed = open_text_inner(&harness, harness.mock.requests().last().expect("request"));
    let profile = parsed.profile.expect("profile");
    assert_eq!(profile.nickname.as_deref(), Some("Alice"));
}

#[tokio::test]
async fn inbound_absent_profile_clears_stored_values() {
    let harness = harness("inbound-snapshot-clear", true);
    let (_, peer_address) = peer();
    seed_peer_profile_row(&harness, &peer_address, Some("Mona"), 5, 1);

    // A strictly newer text frame without `n`/`a` is a snapshot of "no
    // profile": both stored values are cleared and `updated_at` advances.
    let bytes = inbound_text_with_profile(&harness, [0xE1; 16], 200, "hi", None);
    harness.service.apply_inbound(&bytes, 5).expect("apply");

    let got = harness
        .service
        .peer_profile_get(PeerProfileGetRequest {
            peer: peer_address.clone(),
        })
        .expect("get");
    assert_eq!(got.nickname, None);
    assert_eq!(got.avatar_id, None);
    assert_eq!(got.avatar_source, AvatarSource::Derived);
    assert_eq!(peer_profile_updated_at(&harness, &peer_address), 200);
}

#[tokio::test]
async fn inbound_out_of_pool_avatar_clears_the_stored_avatar() {
    let harness = harness("inbound-avatar-clear", true);
    let (_, peer_address) = peer();
    seed_peer_profile_row(&harness, &peer_address, Some("Ned"), 5, 1);

    // An out-of-pool `a` is "unset": the stored avatar is cleared and the
    // kernel falls back to the derived id, while the message still lands.
    let profile = envelope::ProfileFields {
        nickname: Some("Ned".into()),
        avatar_id: Some(AVATAR_POOL_SIZE_FOR_TEST),
    };
    let id = [0xE2u8; 16];
    let bytes = inbound_text_with_profile(&harness, id, 200, "hi", Some(&profile));
    harness.service.apply_inbound(&bytes, 5).expect("apply");

    let got = harness
        .service
        .peer_profile_get(PeerProfileGetRequest { peer: peer_address })
        .expect("get");
    assert_eq!(got.nickname.as_deref(), Some("Ned"));
    assert_eq!(got.avatar_id, None);
    assert_eq!(got.avatar_source, AvatarSource::Derived);
    let stored: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COUNT(*) FROM messages WHERE id = ?1",
                [http::base64url_encode(&id)],
                |row| row.get(0),
            )?)
        })
        .expect("count");
    assert_eq!(stored, 1, "the message itself is stored normally");
}

#[tokio::test]
async fn media_never_reaches_the_first_request_cap() {
    let harness = harness("media-first-cap", true);
    let (_, peer_address) = peer();

    // Media is only sendable in an accepted conversation, so a media request
    // to a non-accepted peer is refused as plain INVALID_INPUT — the 4 KiB
    // first-request judgment (which would only run for an unaccepted first
    // send) never sees it, at any size.
    let error = harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address,
            client_id: "c-media".into(),
            kind: MessageKind::Media,
            text: Some("c".repeat(3_900)),
            attachments: Some(vec![]),
            reply_to: None,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(
        error.message, None,
        "the 4 KiB cap copy never applies to media"
    );

    // A media inner of that size is well past the first-request budget, yet
    // accepted conversations (the only place media is allowed) are uncapped.
    let caption = "c".repeat(3_900);
    let inner = envelope::media_inner(
        envelope::INNER_IMAGE,
        Some(&caption),
        &[media_attachment(0, "obj-large")],
    );
    assert!(inner.len() > 3838);
    assert!(
        !super::messages::first_request_fits(inner.len()),
        "a 4 KiB gate would reject this media inner"
    );
}

// ---------------------------------------------------------------------------
// Disappearing messages (B1-1): expiry snapshots, anchors, tombstones, cleanup.
// ---------------------------------------------------------------------------

fn set_message_expiry(harness: &Harness, secs: Option<u64>) {
    let mut patch = SettingsPatch {
        auto_decrypt_messages: None,
        auto_lock_minutes: None,
        message_expiry_secs: None,
        cache_cleanup_interval: None,
    };
    patch.message_expiry_secs = Some(secs);
    harness
        .service
        .settings_store()
        .settings_update(SettingsUpdateRequest { patch })
        .expect("set message expiry");
}

#[allow(clippy::type_complexity)]
fn expiry_row(
    harness: &Harness,
    id: &str,
) -> (
    Option<i64>,
    Option<i64>,
    Option<i64>,
    Option<i64>,
    i64,
    i64,
    Option<Vec<u8>>,
    Option<Vec<u8>>,
) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT exp_secs, read_at, expire_at, deleted_at, exp_checked, unread, \
                 envelope, local_blob FROM messages WHERE id = ?1",
                [id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                },
            )?)
        })
        .expect("expiry row")
}

fn inbound_text_with_exp(
    harness: &Harness,
    peer_key: &KeyPair,
    peer_address: &str,
    id: [u8; 16],
    ts: u64,
    text: &str,
    exp: Option<u64>,
) -> Vec<u8> {
    let own = own_address(harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let inner = envelope::text_inner_with_exp(text, None, exp);
    let sealed = envelope::seal(
        peer_key,
        peer_address,
        &own,
        &own_public,
        id,
        ts,
        envelope::KIND_TEXT,
        &inner,
    )
    .expect("seal");
    envelope::encode(&sealed)
}

fn set_row_expire_at(harness: &Harness, id: &str, expire_at: i64) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = ?2 WHERE id = ?1",
                rusqlite::params![id, expire_at],
            )?;
            Ok(())
        })
        .expect("set expire_at");
}

fn upload_accepted_for(
    media_id: &'static str,
) -> impl Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static {
    move |request| {
        let ciphertext_size = request.body.as_ref().map_or(0, Vec::len) as u64;
        let sha = request
            .headers
            .iter()
            .find(|(name, _)| name == "X-Keel-Ciphertext-Sha256")
            .map(|(_, value)| value.clone())
            .unwrap_or_default();
        HttpResponse {
            status: 200,
            body: json!({
                "mediaId": media_id,
                "acceptedAt": 100u64,
                "expiresAt": 200u64,
                "ciphertextSize": ciphertext_size,
                "ciphertextSha256": sha,
            })
            .to_string()
            .into_bytes(),
            retry_after_ms: None,
        }
    }
}

#[tokio::test]
async fn send_snapshot_writes_expiry_columns_and_inner_exp_without_retroactive_change() {
    let harness = harness("expiry-send-snapshot", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    set_message_expiry(&harness, Some(86_400));
    harness.mock.push_fn(accepted(5));
    let first = harness
        .service
        .message_send(send_request(&peer_address, "c1", "day"))
        .await
        .expect("send 24h");
    let sent_at = first.sent_at.expect("sent_at");
    let expected_expire = sent_at + 86_400_000;
    let row = expiry_row(&harness, &first.id);
    assert_eq!(row.0, Some(86_400));
    assert_eq!(row.1, None);
    assert_eq!(row.2, Some(expected_expire as i64));
    assert_eq!(row.3, None);
    assert_eq!(row.4, 1);
    assert_eq!(row.5, 0);
    let wire = harness.mock.requests().last().expect("wire").clone();
    assert_eq!(open_text_inner(&harness, &wire).exp, Some(86_400));

    // Changing the setting later never rewrites the existing row.
    set_message_expiry(&harness, Some(604_800));
    assert_eq!(expiry_row(&harness, &first.id), row);

    harness.mock.push_fn(accepted(6));
    let second = harness
        .service
        .message_send(send_request(&peer_address, "c2", "week"))
        .await
        .expect("send 7d");
    let second_row = expiry_row(&harness, &second.id);
    assert_eq!(second_row.0, Some(604_800));
    assert_eq!(
        second_row.2,
        Some((second.sent_at.expect("sent") + 604_800_000) as i64)
    );
    let wire = harness.mock.requests().last().expect("wire").clone();
    assert_eq!(open_text_inner(&harness, &wire).exp, Some(604_800));

    set_message_expiry(&harness, None);
    harness.mock.push_fn(accepted(7));
    let third = harness
        .service
        .message_send(send_request(&peer_address, "c3", "off"))
        .await
        .expect("send off");
    let third_row = expiry_row(&harness, &third.id);
    assert_eq!(third_row.0, None);
    assert_eq!(third_row.2, None);
    let wire = harness.mock.requests().last().expect("wire").clone();
    assert_eq!(open_text_inner(&harness, &wire).exp, None);
}

#[tokio::test]
async fn retry_keeps_the_original_expiry_snapshot_and_sent_at() {
    let harness = harness("expiry-retry-snapshot", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    set_message_expiry(&harness, Some(86_400));
    harness.mock.push_error(unanswered_timeout());
    let error = harness
        .service
        .message_send(send_request(&peer_address, "c1", "retry-me"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    let id = message_id_for(&harness, &peer_address);
    let before = expiry_row(&harness, &id);
    let sent_at = before.2.expect("expire_at") - 86_400_000;
    assert_eq!(before.0, Some(86_400));

    set_message_expiry(&harness, Some(604_800));
    harness.mock.push_fn(accepted(8));
    let retried = harness
        .service
        .message_retry(MessageRetryRequest { id: id.clone() })
        .await
        .expect("retry");
    let wire = harness.mock.requests().last().expect("wire").clone();
    assert_eq!(open_text_inner(&harness, &wire).exp, Some(86_400));
    let after = expiry_row(&harness, &id);
    assert_eq!(after.0, Some(86_400));
    assert_eq!(after.2, Some(sent_at + 86_400_000));
    assert_eq!(retried.status, MessageStatus::Sent);
}

#[tokio::test]
async fn outbound_media_rebinds_main_and_preview_and_expiry_cleans_all_artifacts() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-out-media",
        true,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    login(&harness).await;
    let (_, peer_address) = peer();
    let mut main = media_upload_request(&peer_address);
    main.task_id = "task-main".into();
    main.upload_id = "upload-main".into();
    main.message_id = "placeholder-main".into();
    main.attachment_id = "att-main".into();
    main.variant = MediaVariant::Media;
    harness.mock.push_fn(upload_accepted_for("media-main"));
    harness
        .service
        .media_upload(main)
        .await
        .expect("upload main");

    let mut preview = media_upload_request(&peer_address);
    preview.task_id = "task-preview".into();
    preview.upload_id = "upload-preview".into();
    preview.message_id = "placeholder-preview".into();
    preview.attachment_id = "att-main".into();
    preview.variant = MediaVariant::Preview;
    harness.mock.push_fn(upload_accepted_for("media-preview"));
    harness
        .service
        .media_upload(preview)
        .await
        .expect("upload preview");

    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    set_message_expiry(&harness, Some(86_400));
    harness.mock.push_fn(accepted(7));
    let sent = harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address.clone(),
            client_id: "client-media".into(),
            kind: MessageKind::Media,
            text: Some("caption".into()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-main".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-main".into(),
                preview_media_id: Some("media-preview".into()),
                filename: None,
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: None,
        })
        .await
        .expect("send media");
    let bound: Vec<(String, String)> = harness
        .service
        .db()
        .with_connection(|connection| {
            let mut statement = connection
                .prepare("SELECT media_id, message_id FROM media_objects ORDER BY media_id")?;
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .expect("media rows");
    assert_eq!(
        bound,
        vec![
            ("media-main".to_owned(), sent.id.clone()),
            ("media-preview".to_owned(), sent.id.clone()),
        ],
        "both main and preview objects bind to the sent message"
    );

    // Materialize a kernel temp view for the main object.
    let downloaded = harness
        .service
        .media_download(MediaDownloadRequest {
            task_id: "task-view".into(),
            media_id: "media-main".into(),
        })
        .await
        .expect("download outbound");
    let handle_path = match &downloaded.payload {
        keel_contracts::media::MediaPayload::Handle { handle } => PathBuf::from(handle),
        _ => panic!("expected handle"),
    };
    assert!(handle_path.is_file());
    let main_file = harness
        ._dir
        .path()
        .join("media-objects/sent/upload-main.ct");
    let preview_file = harness
        ._dir
        .path()
        .join("media-objects/sent/upload-preview.ct");
    assert!(main_file.is_file() && preview_file.is_file());

    clock.set(1_700_000_000_000 + 86_400_000);
    assert!(harness.service.expiry_cleanup_batch_for_test());
    let row = expiry_row(&harness, &sent.id);
    assert!(row.3.is_some(), "tombstoned");
    assert!(
        row.6.is_none() && row.7.is_none(),
        "content columns cleared"
    );
    assert_eq!(row.5, 0);
    let media_count: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("media count");
    assert_eq!(media_count, 0);
    assert!(!main_file.exists() && !preview_file.exists());
    assert!(!handle_path.exists(), "kernel temp view removed");
    assert!(
        harness
            .service
            .message_list(MessageListRequest {
                address: peer_address,
                before_seq: None,
                limit: 10,
            })
            .expect("list")
            .messages
            .is_empty()
    );
    let expired_events: Vec<_> = harness
        .events
        .events()
        .into_iter()
        .filter_map(|event| match event {
            MessagingEvent::MessagesExpired(payload) => Some(payload),
            _ => None,
        })
        .collect();
    assert_eq!(expired_events.len(), 1);
    assert_eq!(expired_events[0].message_ids, vec![sent.id]);
    let mut media_ids = expired_events[0].media_ids.clone();
    media_ids.sort();
    assert_eq!(media_ids, vec!["media-main", "media-preview"]);
}

#[tokio::test]
async fn invalid_outbound_media_ownership_rolls_back_the_send() {
    let harness = harness("expiry-out-rebind-rollback", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    let mut main = media_upload_request(&peer_address);
    main.task_id = "task-main".into();
    main.upload_id = "upload-main".into();
    main.message_id = "placeholder-main".into();
    main.attachment_id = "att-main".into();
    harness.mock.push_fn(upload_accepted_for("media-main"));
    harness
        .service
        .media_upload(main)
        .await
        .expect("upload main");
    let mut preview = media_upload_request(&peer_address);
    preview.task_id = "task-preview".into();
    preview.upload_id = "upload-preview".into();
    preview.message_id = "placeholder-preview".into();
    preview.attachment_id = "att-main".into();
    preview.variant = MediaVariant::Preview;
    harness.mock.push_fn(upload_accepted_for("media-preview"));
    harness
        .service
        .media_upload(preview)
        .await
        .expect("upload preview");
    // Corrupt the preview row's direction: the send-time rebind must notice
    // and roll the whole transaction back.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE media_objects SET direction = 1 WHERE media_id = 'media-preview'",
                [],
            )?;
            Ok(())
        })
        .expect("corrupt preview direction");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let requests_before = harness.mock.requests().len();
    let error = harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address,
            client_id: "client-bad-media".into(),
            kind: MessageKind::Media,
            text: None,
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-main".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-main".into(),
                preview_media_id: Some("media-preview".into()),
                filename: None,
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: None,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Internal);
    assert_eq!(harness.mock.requests().len(), requests_before);
    harness
        .service
        .db()
        .with_connection(|connection| {
            let messages: i64 = connection.query_row(
                "SELECT count(*) FROM messages WHERE client_id = 'client-bad-media'",
                [],
                |row| row.get(0),
            )?;
            let maps: i64 = connection.query_row(
                "SELECT count(*) FROM client_id_map WHERE client_id = 'client-bad-media'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!((messages, maps), (0, 0));
            let bound: Option<String> = connection.query_row(
                "SELECT message_id FROM media_objects WHERE media_id = 'media-main'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(bound.as_deref(), Some("placeholder-main"));
            Ok(())
        })
        .expect("rolled back");
}

#[tokio::test]
async fn inbound_exp_anchors_on_first_mark_read_only() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-anchor",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (peer_key, peer_address) = peer();
    let bytes = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xE1; 16],
        1_000,
        "burn after reading",
        Some(86_400),
    );
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    let row = expiry_row(&harness, &applied.message_id);
    assert_eq!(row.0, Some(86_400));
    assert_eq!(row.1, None);
    assert_eq!(row.2, None);
    assert_eq!(row.4, 1);
    assert_eq!(row.5, 1);
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    // Reading the list must not anchor or write.
    assert_eq!(
        harness
            .service
            .message_list(MessageListRequest {
                address: peer_address.clone(),
                before_seq: None,
                limit: 10,
            })
            .expect("list")
            .messages
            .len(),
        1
    );
    assert_eq!(expiry_row(&harness, &applied.message_id), row);

    clock.advance(5_000);
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("mark read");
    let anchored = expiry_row(&harness, &applied.message_id);
    assert_eq!(anchored.1, Some(1_700_000_005_000));
    assert_eq!(
        anchored.2,
        Some(1_700_000_005_000 + 86_400_000),
        "first read anchors now + exp"
    );
    assert_eq!(anchored.5, 0);
    clock.advance(10_000);
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("repeat mark read");
    let repeated = expiry_row(&harness, &applied.message_id);
    assert_eq!(
        (repeated.1, repeated.2),
        (anchored.1, anchored.2),
        "repeat mark_read never re-anchors"
    );

    let no_exp = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xE2; 16],
        1_100,
        "plain",
        None,
    );
    let second = harness
        .service
        .apply_inbound(&no_exp, 6)
        .expect("apply")
        .expect("inserted");
    let row = expiry_row(&harness, &second.message_id);
    assert_eq!(row.0, None);
    assert_eq!(row.4, 1);
    assert_eq!(row.5, 1);
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("mark read");
    let row = expiry_row(&harness, &second.message_id);
    assert_eq!(row.2, None);
    assert_eq!(row.5, 0);
}

#[tokio::test]
async fn lazy_backparse_once_covers_old_rows_failures_and_worker_without_anchor() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-backparse",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (peer_key, peer_address) = peer();
    let bytes = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xE3; 16],
        1_000,
        "old expired",
        Some(86_400),
    );
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    // Simulate a pre-upgrade already-read row: unread=0, exp_checked=0.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET exp_checked = 0, exp_secs = NULL, read_at = NULL, \
                 expire_at = NULL, unread = 0 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("downgrade row");
    harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list must not write");
    assert_eq!(expiry_row(&harness, &applied.message_id).4, 0);
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("mark read");
    let anchored = expiry_row(&harness, &applied.message_id);
    assert_eq!(anchored.0, Some(86_400));
    assert_eq!(anchored.1, Some(1_700_000_000_000));
    assert_eq!(anchored.2, Some(1_700_000_000_000 + 86_400_000));
    assert_eq!(anchored.4, 1);

    // Decrypt failure marks checked=1 without blocking valid rows.
    let corrupt_id = "corrupt-backparse";
    harness
        .service
        .db()
        .with_connection(|connection| {
            let seq: i64 = connection.query_row(
                "SELECT COALESCE(MAX(local_seq), 0) + 1 FROM messages",
                [],
                |row| row.get(0),
            )?;
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq, \
                  envelope, unread, exp_checked) \
                 VALUES (?1, 1, ?2, 1, 'delivered', 10, 10, ?3, X'00', 1, 0)",
                rusqlite::params![corrupt_id, &peer_address, seq],
            )?;
            Ok(())
        })
        .expect("corrupt row");
    let valid_no_exp = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xE4; 16],
        1_000,
        "no expiry old",
        None,
    );
    let valid = harness
        .service
        .apply_inbound(&valid_no_exp, 6)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET exp_checked = 0, exp_secs = NULL, unread = 1 WHERE id = ?1",
                [&valid.message_id],
            )?;
            Ok(())
        })
        .expect("downgrade no-exp row");
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("mark read with failure");
    let corrupt = expiry_row(&harness, corrupt_id);
    assert_eq!(corrupt.0, None);
    assert_eq!(corrupt.4, 1);
    let plain = expiry_row(&harness, &valid.message_id);
    assert_eq!(plain.0, None);
    assert_eq!(plain.2, None);
    assert_eq!(plain.4, 1);
    assert_eq!(plain.5, 0);

    // Worker explicit backparse writes exp_secs/exp_checked but never anchors
    // an unread row.
    let worker_row = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xE5; 16],
        1_000,
        "worker backparse",
        Some(604_800),
    );
    let worker = harness
        .service
        .apply_inbound(&worker_row, 7)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET exp_checked = 0, exp_secs = NULL, read_at = NULL, \
                 expire_at = NULL, unread = 1 WHERE id = ?1",
                [&worker.message_id],
            )?;
            Ok(())
        })
        .expect("downgrade worker row");
    harness.service.expiry_backparse_once_for_test();
    let backparsed = expiry_row(&harness, &worker.message_id);
    assert_eq!(backparsed.0, Some(604_800));
    assert_eq!(backparsed.1, None);
    assert_eq!(backparsed.2, None);
    assert_eq!(backparsed.4, 1);
    assert_eq!(backparsed.5, 1, "worker backparse does not mark read");

    // A guarded write failure rolls back exp_checked for a retry.
    let retry_row = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xE6; 16],
        1_000,
        "rollback backparse",
        Some(86_400),
    );
    let retry = harness
        .service
        .apply_inbound(&retry_row, 8)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET exp_checked = 0, exp_secs = NULL, read_at = NULL, \
                 expire_at = NULL, unread = 1 WHERE id = ?1",
                [&retry.message_id],
            )?;
            connection.execute_batch("PRAGMA query_only = ON")?;
            Ok(())
        })
        .expect("query_only");
    let error = harness
        .service
        .conversation_mark_read(&peer_address)
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Internal);
    let still = expiry_row(&harness, &retry.message_id);
    assert_eq!(still.0, None);
    assert_eq!(still.4, 0);
    assert_eq!(still.5, 1);
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute_batch("PRAGMA query_only = OFF")?;
            Ok(())
        })
        .expect("writable");
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("retry mark read");
    let after = expiry_row(&harness, &retry.message_id);
    assert_eq!(after.0, Some(86_400));
    assert_eq!(after.2, Some(1_700_000_000_000 + 86_400_000));
    assert_eq!(after.4, 1);
}

#[tokio::test]
async fn mark_read_backparse_caps_batches_per_call_and_finishes_on_next_calls() {
    let harness = harness("expiry-backparse-cap", false);
    let (_, peer_address) = peer();
    let total = 1002i64;
    harness
        .service
        .db()
        .with_connection(|connection| {
            let transaction = connection.transaction()?;
            for index in 0..total {
                transaction.execute(
                    "INSERT INTO messages \
                     (id, direction, peer, kind, status, sent_at, created_at, local_seq, \
                      envelope, unread, exp_checked) \
                     VALUES (?1, 1, ?2, 1, 'delivered', 100, 100, ?3, X'00', 1, 0)",
                    rusqlite::params![format!("cap-{index}"), &peer_address, index + 1],
                )?;
            }
            transaction.commit()?;
            Ok(())
        })
        .expect("seed cap rows");
    let checked_counts = |harness: &Harness| -> (i64, i64) {
        harness
            .service
            .db()
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT COALESCE(SUM(CASE WHEN exp_checked = 1 THEN 1 ELSE 0 END), 0), \
                     COALESCE(SUM(CASE WHEN exp_checked = 0 THEN 1 ELSE 0 END), 0) \
                     FROM messages",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .expect("checked counts")
    };
    super::reset_backparse_decrypt_count();
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("first mark read");
    assert_eq!(
        super::backparse_decrypt_count(),
        1000,
        "at most five 200-row batches decrypt per call"
    );
    assert_eq!(checked_counts(&harness), (1000, 2));

    super::reset_backparse_decrypt_count();
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("second mark read");
    assert_eq!(super::backparse_decrypt_count(), 2);
    assert_eq!(checked_counts(&harness), (1002, 0));

    super::reset_backparse_decrypt_count();
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("third mark read");
    assert_eq!(
        super::backparse_decrypt_count(),
        0,
        "fully checked rows trigger no decrypt"
    );
    let unread: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COALESCE(SUM(unread), 0) FROM messages",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("unread");
    assert_eq!(unread, 0);
}

#[tokio::test]
async fn mark_read_backparse_m7_decrypts_no_exp_or_corrupt_rows_once() {
    let harness = harness("expiry-backparse-m7", false);
    let (peer_key, peer_address) = peer();
    let no_exp = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xE7; 16],
        1_000,
        "no expiry once",
        None,
    );
    let applied = harness
        .service
        .apply_inbound(&no_exp, 5)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET exp_checked = 0, exp_secs = NULL, read_at = NULL, \
                 expire_at = NULL, unread = 1 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("downgrade no-exp row");
    super::reset_backparse_decrypt_count();
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("first mark read");
    assert_eq!(super::backparse_decrypt_count(), 1);
    let first = expiry_row(&harness, &applied.message_id);
    assert_eq!(first.0, None);
    assert_eq!(first.2, None);
    assert_eq!(first.4, 1);
    assert_eq!(first.5, 0);
    super::reset_backparse_decrypt_count();
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("second mark read");
    assert_eq!(
        super::backparse_decrypt_count(),
        0,
        "no-exp row is not decrypted again"
    );

    harness
        .service
        .db()
        .with_connection(|connection| {
            let seq: i64 = connection.query_row(
                "SELECT COALESCE(MAX(local_seq), 0) + 1 FROM messages",
                [],
                |row| row.get(0),
            )?;
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq, \
                  envelope, unread, exp_checked) \
                 VALUES ('m7-corrupt', 1, ?1, 1, 'delivered', 10, 10, ?2, X'00', 1, 0)",
                rusqlite::params![&peer_address, seq],
            )?;
            Ok(())
        })
        .expect("corrupt row");
    super::reset_backparse_decrypt_count();
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("corrupt mark read");
    assert_eq!(super::backparse_decrypt_count(), 1);
    assert_eq!(expiry_row(&harness, "m7-corrupt").4, 1);
    super::reset_backparse_decrypt_count();
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("repeat corrupt mark read");
    assert_eq!(
        super::backparse_decrypt_count(),
        0,
        "failed parse stays checked and is not retried"
    );
}

fn insert_test_message_row(
    harness: &Harness,
    id: &str,
    peer: &str,
    direction: i64,
    local_seq: i64,
    expire_at: Option<i64>,
    with_content: bool,
) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, client_id, direction, peer, kind, status, sent_at, created_at, local_seq, \
                  envelope, local_blob, nonce, unread, exp_secs, expire_at, exp_checked) \
                 VALUES (?1, ?1, ?2, ?3, 1, 'delivered', 100, 100, ?4, ?5, ?6, ?7, 1, 86400, ?8, 1)",
                rusqlite::params![
                    id,
                    direction,
                    peer,
                    local_seq,
                    with_content.then_some(vec![1u8, 2, 3]),
                    with_content.then_some(vec![4u8, 5, 6]),
                    with_content.then_some(vec![7u8; 24]),
                    expire_at
                ],
            )?;
            Ok(())
        })
        .expect("insert test message");
}

fn insert_test_media_row(harness: &Harness, message_id: &str, media_id: &str) {
    insert_test_media_row_with_direction(harness, message_id, media_id, rows::DIRECTION_IN);
}

fn insert_test_media_row_with_direction(
    harness: &Harness,
    message_id: &str,
    media_id: &str,
    direction: i64,
) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO media_objects \
                 (upload_id, media_id, message_id, peer, attachment_id, variant, kind, mime, \
                  plaintext_size, key_sealed, key_nonce, header, ciphertext_size, chunk_bytes, \
                  chunks, direction, created_at) \
                 VALUES (?1, ?1, ?2, 'peer', 'att', 'media', 'image', 'image/jpeg', 1, \
                  X'00', X'00', X'00', 1, 1, 1, ?3, 1)",
                rusqlite::params![media_id, message_id, direction],
            )?;
            Ok(())
        })
        .expect("insert test media");
}

fn msg_count(harness: &Harness) -> i64 {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM messages", [], |row| row.get(0))?)
        })
        .expect("message count")
}

fn deleted_count(harness: &Harness) -> i64 {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("deleted count")
}

fn expired_events(harness: &Harness) -> Vec<keel_contracts::events::MessagesExpiredPayload> {
    harness
        .events
        .events()
        .into_iter()
        .filter_map(|event| match event {
            MessagingEvent::MessagesExpired(payload) => Some(payload),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn expired_rows_hide_from_reads_and_sync_but_membership_survives() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-read-filters",
        true,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let bytes = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xF0; 16],
        1_000,
        "will expire",
        Some(86_400),
    );
    let inbound = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    set_message_expiry(&harness, Some(86_400));
    harness.mock.push_fn(accepted(9));
    let outbound = harness
        .service
        .message_send(send_request(&peer_address, "c-out", "mine"))
        .await
        .expect("send");
    assert!(
        harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .contains(&outbound.id)
    );
    // Expire only the inbound row (uncleaned): every read path hides it.
    let now = 1_700_000_000_000i64;
    set_row_expire_at(&harness, &inbound.message_id, now - 1);
    assert!(
        harness
            .service
            .message_list(MessageListRequest {
                address: peer_address.clone(),
                before_seq: None,
                limit: 10,
            })
            .expect("list")
            .messages
            .iter()
            .all(|message| message.id != inbound.message_id)
    );
    assert!(harness.service.latest_inbound_text(&peer_address).is_none());
    let pulled = harness
        .service
        .sync_pull(SyncPullRequest {
            cursor: Some("0".into()),
            limit: Some(100),
        })
        .expect("sync");
    assert!(
        pulled
            .changes
            .iter()
            .all(|change| change.id != inbound.message_id),
        "expired rows are excluded from sync_pull"
    );
    let summaries = harness
        .service
        .conversation_list()
        .expect("conversations")
        .conversations;
    let summary = summaries
        .iter()
        .find(|summary| summary.address == peer_address)
        .expect("membership survives");
    assert!(
        summary
            .last_preview
            .as_ref()
            .is_none_or(|text| text != "will expire")
    );

    // Tombstone the outbound row: membership stays, list/retry/poll exclude it,
    // and duplicate clientId returns the original identity without a resend.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET deleted_at = ?2, envelope = NULL, local_blob = NULL, \
                 nonce = NULL, unread = 0 WHERE id = ?1",
                rusqlite::params![&outbound.id, now],
            )?;
            Ok(())
        })
        .expect("tombstone outbound");
    assert!(
        !harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .contains(&outbound.id)
    );
    let requests_before = harness.mock.requests().len();
    let retry_error = harness
        .service
        .message_retry(MessageRetryRequest {
            id: outbound.id.clone(),
        })
        .await
        .unwrap_err();
    assert_eq!(retry_error.code, ErrorCode::NotFound);
    let duplicate = harness
        .service
        .message_send(send_request(&peer_address, "c-out", "mine"))
        .await
        .expect("duplicate client id");
    assert_eq!(duplicate.id, outbound.id);
    assert_eq!(duplicate.status, outbound.status);
    assert_eq!(
        harness.mock.requests().len(),
        requests_before,
        "tombstoned retry/duplicate never touches the network"
    );
    let after = harness
        .service
        .conversation_list()
        .expect("conversations")
        .conversations;
    let summary = after
        .iter()
        .find(|summary| summary.address == peer_address)
        .expect("accepted membership survives all tombstones");
    assert_eq!(summary.unread, 0);
    assert!(summary.last_preview.is_none());
    assert!(summary.last_message_status.is_none());
}

#[tokio::test]
async fn tombstone_replay_skips_profile_update_and_receipts_are_noop() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-tombstone-replay",
        true,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    // Pending first request, then tombstone before late receipts arrive.
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "c-request", "hello"))
        .await
        .expect("send request");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Requested
    );
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET deleted_at = ?2, local_blob = NULL, nonce = NULL WHERE id = ?1",
                rusqlite::params![&sent.id, 1_700_000_000_000i64],
            )?;
            Ok(())
        })
        .expect("tombstone request");
    let event_count_before = harness.events.events().len();
    assert!(
        !harness
            .service
            .apply_receipt(&sent.id, DeliveryStatus::Delivered)
            .expect("receipt")
    );
    assert!(
        !harness
            .service
            .apply_receipt(&sent.id, DeliveryStatus::Undelivered)
            .expect("receipt")
    );
    assert_eq!(row_status(&harness, &sent.id), "sent");
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Requested,
        "late receipts never settle a tombstoned request"
    );
    assert_eq!(
        harness.events.events().len(),
        event_count_before,
        "no receipt/relation event for a tombstoned row"
    );

    // Inbound replay of a tombstoned row: skip decrypt/profile update, advance
    // cursor, and do not recreate content.
    let profile = envelope::ProfileFields {
        nickname: Some("OldNick".into()),
        avatar_id: Some(3),
    };
    let frame = inbound_text_with_profile(
        &harness,
        [0xF1; 16],
        1_700_000_777_000,
        "replayed",
        Some(&profile),
    );
    let applied = harness
        .service
        .apply_inbound(&frame, 20)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE peer_profiles SET nickname = 'Keep', avatar_id = NULL, updated_at = 0 \
                 WHERE peer = ?1",
                [&peer_address],
            )?;
            connection.execute(
                "UPDATE messages SET deleted_at = ?2, envelope = NULL, local_blob = NULL, \
                 nonce = NULL, unread = 0 WHERE id = ?1",
                rusqlite::params![&applied.message_id, 1_700_000_000_000i64],
            )?;
            connection.execute(
                "UPDATE sync_state SET last_applied_seq = 0 WHERE scope = ?1",
                [rows::SCOPE_INBOUND],
            )?;
            Ok(())
        })
        .expect("prepare replay");
    assert!(
        harness
            .service
            .apply_inbound_classified(&frame, 21)
            .expect("tombstone replay consumed")
            .is_none()
    );
    let (nickname, cursor): (Option<String>, i64) = harness
        .service
        .db()
        .with_connection(|connection| {
            let nickname = connection.query_row(
                "SELECT nickname FROM peer_profiles WHERE peer = ?1",
                [&peer_address],
                |row| row.get(0),
            )?;
            let cursor = connection.query_row(
                "SELECT last_applied_seq FROM sync_state WHERE scope = ?1",
                [rows::SCOPE_INBOUND],
                |row| row.get(0),
            )?;
            Ok((nickname, cursor))
        })
        .expect("replay checks");
    assert_eq!(nickname.as_deref(), Some("Keep"));
    assert_eq!(cursor, 21);
    let (deleted_at, envelope): (Option<i64>, Option<Vec<u8>>) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT deleted_at, envelope FROM messages WHERE id = ?1",
                [&applied.message_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("row");
    assert!(deleted_at.is_some() && envelope.is_none());

    // Expired-but-uncleaned replay follows the same precheck path.
    let stale_frame = inbound_text_with_profile(
        &harness,
        [0xF2; 16],
        1_700_000_777_000,
        "expired replay",
        Some(&profile),
    );
    let stale = harness
        .service
        .apply_inbound(&stale_frame, 30)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE peer_profiles SET nickname = 'Keep2', updated_at = 0 WHERE peer = ?1",
                [&peer_address],
            )?;
            connection.execute(
                "UPDATE messages SET expire_at = 1 WHERE id = ?1",
                [&stale.message_id],
            )?;
            connection.execute(
                "UPDATE sync_state SET last_applied_seq = 0 WHERE scope = ?1",
                [rows::SCOPE_INBOUND],
            )?;
            Ok(())
        })
        .expect("prepare stale");
    assert!(
        harness
            .service
            .apply_inbound_classified(&stale_frame, 31)
            .expect("expired replay consumed")
            .is_none()
    );
    let (nickname, cursor): (Option<String>, i64) = harness
        .service
        .db()
        .with_connection(|connection| {
            let nickname = connection.query_row(
                "SELECT nickname FROM peer_profiles WHERE peer = ?1",
                [&peer_address],
                |row| row.get(0),
            )?;
            let cursor = connection.query_row(
                "SELECT last_applied_seq FROM sync_state WHERE scope = ?1",
                [rows::SCOPE_INBOUND],
                |row| row.get(0),
            )?;
            Ok((nickname, cursor))
        })
        .expect("stale checks");
    assert_eq!(nickname.as_deref(), Some("Keep2"));
    assert_eq!(cursor, 31);
    assert_eq!(msg_count(&harness), 3, "no duplicate rows were created");
    let _ = peer_key;
}

#[tokio::test]
async fn late_media_ack_after_expiry_is_already_acked_without_resurrection() {
    let harness = harness("expiry-late-media-ack", false);
    let (bytes, _ciphertext) = inbound_media_object(&harness);
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = 1, exp_secs = 86400 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("expire");
    assert!(harness.service.expiry_cleanup_batch_for_test());
    assert_eq!(msg_count(&harness), 1, "tombstone row stays");
    assert_eq!(deleted_count(&harness), 1);
    let media_count: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("media count");
    assert_eq!(media_count, 0);
    let requests_before = harness.mock.requests().len();
    let acked = harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "media-in".into(),
        })
        .await
        .expect("late ack");
    assert!(acked.already_acked);
    assert_eq!(acked.acked_at, None);
    assert_eq!(harness.mock.requests().len(), requests_before);
    let media_count: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("media count");
    assert_eq!(media_count, 0, "late ack never recreates media rows");
}

#[tokio::test]
async fn media_ack_expired_uncleaned_or_tombstoned_row_is_already_acked_without_network() {
    let harness = harness("expiry-uncleaned-media-ack", false);
    let (bytes, _ciphertext) = inbound_media_object(&harness);
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = 1, exp_secs = 86400 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("expire");
    let before = harness.mock.requests().len();
    let ack_row = |harness: &Harness| -> Option<i64> {
        harness
            .service
            .db()
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT acked_at FROM media_objects WHERE media_id = 'media-in'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("ack row")
    };
    let expired_ack = harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "media-in".into(),
        })
        .await
        .expect("expired-uncleaned ack");
    assert!(expired_ack.already_acked);
    assert_eq!(expired_ack.acked_at, None);
    assert_eq!(harness.mock.requests().len(), before);
    assert_eq!(
        ack_row(&harness),
        None,
        "early already_acked never writes acked_at"
    );

    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = NULL, deleted_at = 1 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("tombstone");
    let tomb_ack = harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "media-in".into(),
        })
        .await
        .expect("tombstoned ack");
    assert!(tomb_ack.already_acked);
    assert_eq!(tomb_ack.acked_at, None);
    assert_eq!(harness.mock.requests().len(), before);
    assert_eq!(ack_row(&harness), None);
}

#[tokio::test]
async fn background_pause_stops_expiry_batches_until_resumed() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-pause",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    insert_test_message_row(
        &harness,
        "due-paused",
        &peer_address,
        1,
        1,
        Some(1_699_999_999_999),
        true,
    );

    harness.service.set_background_paused(true);
    assert!(harness.service.db().is_paused());
    assert!(matches!(
        harness.service.db().with_connection(|_| Ok(())),
        Err(super::db::DbError::Paused)
    ));
    assert!(
        !harness.service.expiry_cleanup_batch_for_test(),
        "a paused worker must not start a cleanup batch"
    );
    super::reset_backparse_decrypt_count();
    harness.service.expiry_backparse_once_for_test();
    assert_eq!(
        super::backparse_decrypt_count(),
        0,
        "a paused worker must not touch the database"
    );

    harness.service.set_background_paused(false);
    assert!(!harness.service.db().is_paused());
    assert!(
        harness.service.expiry_cleanup_batch_for_test(),
        "resuming lets the cleanup batch run again"
    );
    assert_eq!(deleted_count(&harness), 1);

    // A pause that only closes the DB gate (e.g. racing the worker's pause
    // flag) still short-circuits cleanup instead of touching SQLite.
    harness
        .service
        .db()
        .set_paused(harness.service.gate(), true);
    assert!(!harness.service.expiry_cleanup_batch_for_test());
    harness
        .service
        .db()
        .set_paused(harness.service.gate(), false);
}

#[tokio::test]
async fn background_pause_fails_db_entries_and_lazy_backparse_closed() {
    let harness = harness("pause-db-entries", false);
    let (_, peer_address) = peer();
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq, \
                  envelope, unread, exp_checked) \
                 VALUES ('paused-backparse', 1, ?1, 1, 'delivered', 100, 100, 1, X'00', 1, 0)",
                rusqlite::params![&peer_address],
            )?;
            Ok(())
        })
        .expect("seed paused row");

    harness.service.set_background_paused(true);
    assert!(harness.service.db().is_paused());
    assert!(matches!(
        harness.service.db().with_connection(|_| Ok(())),
        Err(super::db::DbError::Paused)
    ));
    assert!(matches!(
        harness.service.conversation_list(),
        Err(error) if error.code == ErrorCode::Internal
    ));
    super::reset_backparse_decrypt_count();
    let mark = harness.service.conversation_mark_read(&peer_address);
    assert_eq!(
        mark.expect_err("paused mark_read must fail closed").code,
        ErrorCode::Internal
    );
    assert_eq!(
        super::backparse_decrypt_count(),
        0,
        "paused lazy backparse must decrypt nothing"
    );

    harness.service.set_background_paused(false);
    let row: (i64, i64) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT unread, exp_checked FROM messages WHERE id = 'paused-backparse'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read after resume");
    assert_eq!(row, (1, 0), "paused entries must leave the row untouched");
}

#[tokio::test]
async fn background_pause_does_not_block_lock_hook() {
    let harness = harness("pause-lock-hook", false);
    harness.service.set_background_paused(true);
    assert!(harness.service.db().is_paused());

    let vault = Arc::clone(&harness.vault);
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = std::thread::spawn(move || {
        let _ = tx.send(vault.lock_session_invalidated());
    });
    let result = rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("lock hook must not deadlock while the database is paused");
    handle.join().expect("join lock hook thread");
    assert!(result.is_ok(), "lock hook failed: {result:?}");
    assert!(!harness.service.db().is_open());
    harness.service.set_background_paused(false);
}

#[tokio::test]
async fn cleanup_batch_is_capped_at_200_and_emits_only_when_rows_were_deleted() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-batch-cap",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    for index in 0..205i64 {
        let expire_at = if index == 204 {
            1_700_000_000_000
        } else {
            1_699_999_999_999
        };
        insert_test_message_row(
            &harness,
            &format!("due-{index}"),
            &peer_address,
            1,
            index + 1,
            Some(expire_at),
            true,
        );
    }
    insert_test_message_row(
        &harness,
        "future",
        &peer_address,
        1,
        300,
        Some(1_700_000_000_001),
        true,
    );
    assert!(harness.service.expiry_cleanup_batch_for_test());
    assert_eq!(deleted_count(&harness), 200);
    let events = expired_events(&harness);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids.len(), 200);
    assert!(events[0].media_ids.is_empty());
    let one = expiry_row(&harness, "due-0");
    assert!(one.3.is_some());
    assert!(one.6.is_none() && one.7.is_none());
    assert_eq!(one.5, 0);

    assert!(harness.service.expiry_cleanup_batch_for_test());
    assert_eq!(deleted_count(&harness), 205);
    let events = expired_events(&harness);
    assert_eq!(events.len(), 2);
    assert_eq!(events[1].message_ids.len(), 5);
    assert!(!harness.service.expiry_cleanup_batch_for_test());
    assert_eq!(expired_events(&harness).len(), 2);
    let future = expiry_row(&harness, "future");
    assert!(future.3.is_none());
    assert_eq!(msg_count(&harness), 206);
}

#[tokio::test]
async fn cleanup_rolls_back_on_db_failure_and_stops_on_epoch_change() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-cleanup-rollback",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    insert_test_message_row(
        &harness,
        "rollback-row",
        &peer_address,
        1,
        1,
        Some(1_699_999_999_999),
        true,
    );
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute_batch("PRAGMA query_only = ON")?;
            Ok(())
        })
        .expect("query_only");
    assert!(!harness.service.expiry_cleanup_batch_for_test());
    assert_eq!(deleted_count(&harness), 0);
    assert!(expired_events(&harness).is_empty());
    let row = expiry_row(&harness, "rollback-row");
    assert!(row.3.is_none() && row.6.is_some() && row.7.is_some());
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute_batch("PRAGMA query_only = OFF")?;
            Ok(())
        })
        .expect("writable");

    let lease = harness.gate.maintenance_lease().expect("lease");
    lease.bump_epoch();
    drop(lease);
    assert!(!harness.service.expiry_cleanup_batch_for_test());
    assert_eq!(deleted_count(&harness), 0);
    assert!(expired_events(&harness).is_empty());
    assert!(expiry_row(&harness, "rollback-row").3.is_none());
}

#[tokio::test]
async fn cleanup_splits_more_than_600_media_ids_without_truncation() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-media-split",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    for index in 0..150i64 {
        let id = format!("split-{index}");
        insert_test_message_row(
            &harness,
            &id,
            &peer_address,
            1,
            index + 1,
            Some(1_699_999_999_999),
            true,
        );
        for media in 0..5 {
            insert_test_media_row(&harness, &id, &format!("split-media-{index}-{media}"));
        }
    }
    assert!(harness.service.expiry_cleanup_batch_for_test());
    let events = expired_events(&harness);
    assert_eq!(events.len(), 2, "750 media ids split into 600 + 150");
    let mut all_messages = std::collections::HashSet::new();
    let mut all_media = std::collections::HashSet::new();
    for event in &events {
        assert!(!event.message_ids.is_empty());
        assert!(!event.media_ids.is_empty());
        assert!(event.media_ids.len() <= 600);
        all_messages.extend(event.message_ids.iter().cloned());
        all_media.extend(event.media_ids.iter().cloned());
    }
    assert_eq!(all_messages.len(), 150);
    assert_eq!(all_media.len(), 750);
    let media_count: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("media count");
    assert_eq!(media_count, 0);
    assert_eq!(deleted_count(&harness), 150);
}

#[tokio::test]
async fn startup_cleanup_two_phase_removes_ciphertext_and_temp_view() {
    let harness = harness("expiry-startup-cleanup", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    serve_inbound_download(&harness, ciphertext);
    let downloaded = harness
        .service
        .media_download(inbound_download_request("task-expiry-startup"))
        .await
        .expect("download");
    let handle_path = match &downloaded.payload {
        keel_contracts::media::MediaPayload::Handle { handle } => PathBuf::from(handle),
        _ => panic!("expected handle"),
    };
    assert!(handle_path.is_file());
    let stored_path = harness._dir.path().join("media-objects/recv/media-in.ct");
    assert!(stored_path.is_file());
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = 1, exp_secs = 86400 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("expire");
    assert!(harness.service.startup_cleanup_once_for_test());
    assert_eq!(deleted_count(&harness), 1);
    assert!(!handle_path.exists());
    assert!(!stored_path.exists());
    let media_count: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row("SELECT count(*) FROM media_objects", [], |row| row.get(0))?)
        })
        .expect("media count");
    assert_eq!(media_count, 0);
    let events = expired_events(&harness);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids, vec![applied.message_id]);
    assert_eq!(events[0].media_ids, vec!["media-in".to_owned()]);
}

#[tokio::test]
async fn cleanup_clock_rollback_defers_until_wall_clock_catches_up() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "expiry-clock-rollback",
        true,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    login(&harness).await;
    let (_, peer_address) = peer();
    set_message_expiry(&harness, Some(86_400));
    harness.mock.push_fn(accepted(5));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "c-clock", "tick"))
        .await
        .expect("send");
    let expire_at = sent.sent_at.expect("sent") + 86_400_000;
    // Roll back before the anchor: nothing is deleted and expire_at stays.
    clock.set(expire_at - 10_000);
    assert!(!harness.service.expiry_cleanup_batch_for_test());
    assert_eq!(expiry_row(&harness, &sent.id).2, Some(expire_at as i64));
    // Forward jump to the boundary deletes immediately.
    clock.set(expire_at);
    assert!(harness.service.expiry_cleanup_batch_for_test());
    assert_eq!(expiry_row(&harness, &sent.id).3, Some(expire_at as i64));
    assert!(
        harness
            .service
            .message_list(MessageListRequest {
                address: peer_address,
                before_seq: None,
                limit: 10,
            })
            .expect("list")
            .messages
            .is_empty()
    );
}

#[tokio::test]
async fn cleanup_before_materialize_leaves_no_temp_or_handle() {
    let harness = harness("expiry-cleanup-before-materialize", true);
    login(&harness).await;
    let (bytes, _ciphertext) = inbound_media_object(&harness);
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = 1, exp_secs = 86400 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("expire");
    assert!(harness.service.expiry_cleanup_batch_for_test());
    let error = harness
        .service
        .media_download(inbound_download_request("task-after-cleanup"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::NotFound);
    let temp_dir = harness._dir.path().join("media-tmp/kernel");
    assert_eq!(
        std::fs::read_dir(&temp_dir).expect("temp dir").count(),
        0,
        "no plaintext temp or handle may materialize for a tombstoned row"
    );
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    );
}

#[tokio::test]
async fn lock_hook_media_ops_contention_fails_closed_without_blocking() {
    let harness = harness("expiry-lockhook-contention", false);
    // Stop the background expiry worker before holding media_ops: otherwise it
    // can acquire the gate read side and block on media_ops, leaving the lock
    // hook waiting for the write lease until the test deadlocks with itself.
    harness.service.expiry_cancel.cancel();
    let worker_stopped = harness.gate.maintenance_lease().expect("lease");
    drop(worker_stopped);
    let temp_dir = harness._dir.path().join("media-tmp/kernel");
    std::fs::create_dir_all(&temp_dir).expect("temp dir");
    let temp_file = temp_dir.join("leftover.bin");
    std::fs::write(&temp_file, b"secret").expect("temp file");
    let media_guard = super::lock_media_ops(&harness.service.media_ops);
    let started = std::time::Instant::now();
    harness.vault.lock().expect("lock");
    let elapsed = started.elapsed();
    drop(media_guard);
    assert!(elapsed < std::time::Duration::from_secs(1));
    assert!(!harness.service.db().is_open(), "db still closes");
    assert!(!temp_file.exists(), "kernel temp is still cleared");
}

#[cfg(debug_assertions)]
#[test]
fn lock_hook_contention_diagnostic_is_logged_after_lease_release() {
    struct Restore(Option<keel_core::log::LogSink>);
    impl Drop for Restore {
        fn drop(&mut self) {
            match self.0.take() {
                Some(sink) => {
                    keel_core::log::set_sink(sink);
                }
                None => {
                    keel_core::log::clear_sink();
                }
            }
        }
    }

    let _serial = super::LOG_SINK_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let harness = harness("expiry-lockhook-log-outside-lock", false);
    harness.service.expiry_cancel.cancel();
    drop(harness.gate.maintenance_lease().expect("worker stopped"));
    let observed = Arc::new(std::sync::Mutex::new(Vec::<(bool, String)>::new()));
    let sink_observed = Arc::clone(&observed);
    let gate = Arc::clone(&harness.gate);
    let previous = keel_core::log::set_sink(Arc::new(move |line: &str| {
        if line.contains("\"error\":\"media_ops_contended\"") {
            let lease = gate.maintenance_lease();
            let lease_free = lease.is_ok();
            drop(lease);
            sink_observed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push((lease_free, line.to_owned()));
        }
    }));
    let _restore = Restore(previous);
    let media_guard = super::lock_media_ops(&harness.service.media_ops);
    harness.vault.lock().expect("lock");
    drop(media_guard);
    let observed = observed
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    assert_eq!(observed.len(), 1, "one contention diagnostic emitted");
    assert_eq!(
        observed[0].1, r#"{"m":"lock.hook","error":"media_ops_contended"}"#,
        "the diagnostic text is unchanged"
    );
    assert!(
        observed[0].0,
        "the sink must run after the lock hook releases its write lease"
    );
}

#[tokio::test]
async fn lock_hook_waits_for_media_guard_then_completes_within_deadline() {
    let harness = harness("expiry-lockhook-deadline", false);
    let gate_guard = harness.gate.read().expect("read guard");
    let media_guard = super::lock_media_ops(&harness.service.media_ops);
    let vault = Arc::clone(&harness.vault);
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let result = vault.lock().is_ok();
        let _ = done_tx.send(result);
    });
    std::thread::sleep(std::time::Duration::from_millis(50));
    assert!(
        done_rx.try_recv().is_err(),
        "lock hook must wait for the outer reader/media guard"
    );
    drop(media_guard);
    drop(gate_guard);
    let done = done_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("lock hook completed within deadline");
    assert!(done);
    worker.join().expect("join lock thread");
}

#[tokio::test]
async fn startup_cleanup_and_lock_hook_complete_concurrently_within_deadline() {
    let harness = harness("expiry-startup-lock-race", false);
    let (_, peer_address) = peer();
    insert_test_message_row(&harness, "race-row", &peer_address, 1, 1, Some(1), true);
    let vault = Arc::clone(&harness.vault);
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let lock_thread = std::thread::spawn(move || {
        let ok = vault.lock().is_ok();
        let _ = done_tx.send(ok);
    });
    let _ = harness.service.startup_cleanup_once_for_test();
    let done = done_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("lock hook completed within deadline");
    assert!(done);
    lock_thread.join().expect("join lock thread");
}

#[test]
fn worker_cleanup_holding_read_and_media_ops_completes_with_lock_hook_without_deadlock() {
    let harness = harness("expiry-real-worker-lock", false);
    let (bytes, _ciphertext) = inbound_media_object(&harness);
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    let stored = harness
        .service
        .load_media_by_id("media-in")
        .expect("load")
        .expect("stored");
    let temp_path = harness
        .service
        .materialize_temp_media_for_test(&stored, b"live view")
        .expect("materialize");
    assert!(std::path::Path::new(&temp_path).is_file());
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = 1, exp_secs = 86400 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("expire");
    let temp_dir = harness._dir.path().join("media-tmp/kernel");
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let cleaned = std::thread::scope(|scope| {
        let service = &harness.service;
        let cleanup = scope.spawn(move || {
            super::arm_cleanup_test_hook(move || {
                entered_tx.send(()).expect("hook entered");
                release_rx
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .expect("hook released");
            });
            service.expiry_cleanup_batch_for_test()
        });
        entered_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("cleanup reached hook holding read guard + media_ops");
        let vault = Arc::clone(&harness.vault);
        let (lock_tx, lock_rx) = std::sync::mpsc::channel::<bool>();
        let lock_thread = std::thread::spawn(move || {
            let locked = vault.lock().is_ok();
            let _ = lock_tx.send(locked);
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            lock_rx.try_recv().is_err(),
            "lock hook must wait for the worker's read guard + media_ops"
        );
        release_tx.send(()).expect("release cleanup");
        let cleaned = cleanup.join().expect("join cleanup");
        assert!(cleaned);
        let locked = lock_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("lock hook completed within deadline");
        assert!(locked);
        lock_thread.join().expect("join lock hook");
        cleaned
    });
    assert!(cleaned);
    assert!(!harness.service.db().is_open(), "lock hook still closes db");
    assert!(
        !std::path::Path::new(&temp_path).exists(),
        "cleanup removed the temp view"
    );
    assert_eq!(
        std::fs::read_dir(&temp_dir).expect("temp dir").count(),
        0,
        "no kernel temp residue"
    );
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty(),
        "no handle residue"
    );
    let connection =
        rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let (deleted_at, media_count): (Option<i64>, i64) = connection
        .query_row(
            "SELECT (SELECT deleted_at FROM messages WHERE id = ?1), \
             (SELECT count(*) FROM media_objects WHERE media_id = 'media-in')",
            [&applied.message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("raw row");
    assert!(deleted_at.is_some());
    assert_eq!(media_count, 0);
}

#[test]
fn materialize_holding_locks_completes_with_startup_cleanup_without_deadlock_or_residue() {
    let harness = harness("expiry-real-materialize-startup", false);
    harness.service.expiry_cancel.cancel();
    drop(harness.gate.maintenance_lease().expect("worker stopped"));
    let (bytes, _ciphertext) = inbound_media_object(&harness);
    let live = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    let stored = harness
        .service
        .load_media_by_id("media-in")
        .expect("load")
        .expect("stored");
    let (_, peer_address) = peer();
    insert_test_message_row(
        &harness,
        "startup-expired",
        &peer_address,
        rows::DIRECTION_IN,
        1,
        Some(1),
        true,
    );
    let temp_dir = harness._dir.path().join("media-tmp/kernel");
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let path = std::thread::scope(|scope| {
        let service = &harness.service;
        let materialize = scope.spawn(move || {
            super::media::arm_materialize_test_hook(move || {
                entered_tx.send(()).expect("hook entered");
                release_rx
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .expect("hook released");
            });
            service.materialize_temp_media_for_test(&stored, b"live")
        });
        entered_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("materialize reached hook holding read guard + media_ops");
        let (done_tx, done_rx) = std::sync::mpsc::channel::<bool>();
        let cleanup = scope.spawn(move || {
            let cleaned = service.startup_cleanup_once_for_test();
            let _ = done_tx.send(cleaned);
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            done_rx.try_recv().is_err(),
            "startup cleanup must wait for the materialize read guard"
        );
        release_tx.send(()).expect("release materialize");
        let path = materialize
            .join()
            .expect("join materialize")
            .expect("materialize succeeds");
        let cleaned = done_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("startup cleanup completed within deadline");
        assert!(cleaned);
        cleanup.join().expect("join startup cleanup");
        path
    });
    assert!(
        expiry_row(&harness, "startup-expired").3.is_some(),
        "startup cleanup tombstoned the expired row"
    );
    assert!(
        expiry_row(&harness, &live.message_id).3.is_none(),
        "live row stays untouched"
    );
    assert!(
        std::path::Path::new(&path).is_file(),
        "live temp view remains registered"
    );
    assert_eq!(std::fs::read_dir(&temp_dir).expect("temp dir").count(), 1);
    let handles = harness
        .service
        .media_handles
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    assert_eq!(handles.get("media-in"), Some(&PathBuf::from(&path)));
}

#[test]
fn materialize_holding_locks_completes_with_lock_hook_without_deadlock_or_residue() {
    let harness = harness("expiry-real-materialize-lock", false);
    harness.service.expiry_cancel.cancel();
    drop(harness.gate.maintenance_lease().expect("worker stopped"));
    let (bytes, _ciphertext) = inbound_media_object(&harness);
    harness.service.apply_inbound(&bytes, 5).expect("apply");
    let stored = harness
        .service
        .load_media_by_id("media-in")
        .expect("load")
        .expect("stored");
    let temp_dir = harness._dir.path().join("media-tmp/kernel");
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let path = std::thread::scope(|scope| {
        let service = &harness.service;
        let materialize = scope.spawn(move || {
            super::media::arm_materialize_test_hook(move || {
                entered_tx.send(()).expect("hook entered");
                release_rx
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .expect("hook released");
            });
            service.materialize_temp_media_for_test(&stored, b"live")
        });
        entered_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("materialize reached hook holding read guard + media_ops");
        let vault = Arc::clone(&harness.vault);
        let (lock_tx, lock_rx) = std::sync::mpsc::channel::<bool>();
        let lock_thread = std::thread::spawn(move || {
            let locked = vault.lock().is_ok();
            let _ = lock_tx.send(locked);
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            lock_rx.try_recv().is_err(),
            "lock hook must wait for the materialize read guard + media_ops"
        );
        release_tx.send(()).expect("release materialize");
        let path = materialize
            .join()
            .expect("join materialize")
            .expect("materialize succeeds");
        let locked = lock_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("lock hook completed within deadline");
        assert!(locked);
        lock_thread.join().expect("join lock hook");
        path
    });
    assert!(!std::path::Path::new(&path).exists());
    assert_eq!(
        std::fs::read_dir(&temp_dir).expect("temp dir").count(),
        0,
        "no kernel temp residue after lock hook"
    );
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty(),
        "no handle residue after lock hook"
    );
    assert!(!harness.service.db().is_open());
}

#[tokio::test]
async fn locked_vault_mark_read_fails_closed_without_anchoring() {
    let harness = harness("expiry-mark-read-locked", false);
    let (peer_key, peer_address) = peer();
    let frame = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xF4; 16],
        1_000,
        "locked",
        Some(86_400),
    );
    let applied = harness
        .service
        .apply_inbound(&frame, 5)
        .expect("apply")
        .expect("inserted");
    harness.vault.lock().expect("lock");
    let error = harness
        .service
        .conversation_mark_read(&peer_address)
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::VaultLocked);
    let connection =
        rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let (read_at, expire_at, unread): (Option<i64>, Option<i64>, i64) = connection
        .query_row(
            "SELECT read_at, expire_at, unread FROM messages WHERE id = ?1",
            [&applied.message_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("row");
    assert_eq!((read_at, expire_at, unread), (None, None, 1));
}

#[tokio::test]
async fn mark_read_epoch_change_fails_closed_without_anchoring() {
    let harness = harness("expiry-mark-read-epoch", false);
    let (peer_key, peer_address) = peer();
    let frame = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xF5; 16],
        1_000,
        "epoch",
        Some(86_400),
    );
    let applied = harness
        .service
        .apply_inbound(&frame, 5)
        .expect("apply")
        .expect("inserted");
    let lease = harness.gate.maintenance_lease().expect("lease");
    lease.bump_epoch();
    drop(lease);
    let error = harness
        .service
        .conversation_mark_read(&peer_address)
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::VaultLocked);
    let row = expiry_row(&harness, &applied.message_id);
    assert_eq!(row.1, None);
    assert_eq!(row.2, None);
    assert_eq!(row.5, 1);
}

#[test]
fn shell_adopt_confirmation_accepts_alive_and_unsent_outbound_placeholder() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "adopt-confirm-alive",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    let now = 1_700_000_000_000i64;
    insert_test_message_row(
        &harness,
        "msg-alive",
        &peer_address,
        rows::DIRECTION_IN,
        1,
        Some(now + 60_000),
        true,
    );
    insert_test_media_row(&harness, "msg-alive", "media-alive");
    insert_test_media_row_with_direction(
        &harness,
        "placeholder-msg",
        "media-pending",
        rows::DIRECTION_OUT,
    );
    let epoch = harness.service.storage_epoch();
    assert!(
        harness
            .service
            .confirm_media_alive_for_shell("media-alive", epoch)
            .is_ok()
    );
    assert!(
        harness
            .service
            .confirm_media_alive_for_shell("media-pending", epoch)
            .is_ok(),
        "unsent outbound placeholder without a message row stays adoptable"
    );
    let empty = harness
        .service
        .confirm_media_alive_for_shell("", epoch)
        .unwrap_err();
    assert_eq!(empty.code, ErrorCode::NotFound);
    let missing = harness
        .service
        .confirm_media_alive_for_shell("media-absent", epoch)
        .unwrap_err();
    assert_eq!(missing.code, ErrorCode::NotFound);
}

#[test]
fn shell_adopt_confirmation_rejects_tombstone_and_expired_uncleaned_rows() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "adopt-confirm-dead",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    let now = 1_700_000_000_000i64;
    insert_test_message_row(
        &harness,
        "msg-tomb",
        &peer_address,
        rows::DIRECTION_IN,
        1,
        Some(now + 60_000),
        true,
    );
    insert_test_media_row(&harness, "msg-tomb", "media-tomb");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET deleted_at = ?2 WHERE id = ?1",
                rusqlite::params!["msg-tomb", now],
            )?;
            Ok(())
        })
        .expect("tombstone");
    insert_test_message_row(
        &harness,
        "msg-expired",
        &peer_address,
        rows::DIRECTION_IN,
        2,
        Some(now - 1),
        true,
    );
    insert_test_media_row(&harness, "msg-expired", "media-expired");
    let epoch = harness.service.storage_epoch();
    for media_id in ["media-tomb", "media-expired"] {
        let error = harness
            .service
            .confirm_media_alive_for_shell(media_id, epoch)
            .unwrap_err();
        assert_eq!(
            error.code,
            ErrorCode::NotFound,
            "{media_id} must fail closed while tombstoned/expired-uncleaned"
        );
    }
}

#[test]
fn shell_adopt_confirmation_epoch_lease_latch_and_closed_db_fail_closed() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "adopt-confirm-gates",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    let now = 1_700_000_000_000i64;
    insert_test_message_row(
        &harness,
        "msg-alive",
        &peer_address,
        rows::DIRECTION_IN,
        1,
        Some(now + 60_000),
        true,
    );
    insert_test_media_row(&harness, "msg-alive", "media-alive");
    let epoch = harness.service.storage_epoch();

    let lease = harness.gate.maintenance_lease().expect("lease");
    lease.bump_epoch();
    drop(lease);
    let epoch_error = harness
        .service
        .confirm_media_alive_for_shell("media-alive", epoch)
        .unwrap_err();
    assert_eq!(epoch_error.code, ErrorCode::VaultLocked);

    let lease = harness.gate.maintenance_lease().expect("lease");
    let lease_epoch = lease.epoch();
    let lease_error = harness
        .service
        .confirm_media_alive_for_shell("media-alive", lease_epoch)
        .unwrap_err();
    assert_eq!(lease_error.code, ErrorCode::Internal);
    drop(lease);

    let lease = harness.gate.maintenance_lease().expect("lease");
    let latch_epoch = lease.epoch();
    lease.set_erase_latched();
    drop(lease);
    let latch_error = harness
        .service
        .confirm_media_alive_for_shell("media-alive", latch_epoch)
        .unwrap_err();
    assert_eq!(latch_error.code, ErrorCode::Internal);
    harness.gate.clear_erase_latched();

    harness.vault.lock().expect("lock");
    let closed_error = harness
        .service
        .confirm_media_alive_for_shell("media-alive", harness.gate.epoch())
        .unwrap_err();
    assert_eq!(closed_error.code, ErrorCode::Internal);
}

#[test]
fn shell_adopt_confirmation_reenters_same_thread_read_guard_without_deadlock() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "adopt-confirm-reentrant",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    let now = 1_700_000_000_000i64;
    insert_test_message_row(
        &harness,
        "msg-alive",
        &peer_address,
        rows::DIRECTION_IN,
        1,
        Some(now + 60_000),
        true,
    );
    insert_test_media_row(&harness, "msg-alive", "media-alive");
    let held = harness.gate.read().expect("outer read guard");
    let epoch = held.epoch();
    assert!(
        harness
            .service
            .confirm_media_alive_for_shell("media-alive", epoch)
            .is_ok(),
        "same-thread nested read acquisition must reenter without deadlock"
    );
    drop(held);
    assert!(
        harness
            .service
            .confirm_media_alive_for_shell("media-alive", epoch)
            .is_ok()
    );
}

#[test]
fn shell_adopt_confirmation_serializes_with_cleanup_media_ops_lock() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "adopt-confirm-media-lock",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    let now = 1_700_000_000_000i64;
    insert_test_message_row(
        &harness,
        "msg-alive",
        &peer_address,
        rows::DIRECTION_IN,
        1,
        Some(now + 60_000),
        true,
    );
    insert_test_media_row(&harness, "msg-alive", "media-alive");
    let epoch = harness.service.storage_epoch();
    let mut media_guard = Some(super::lock_media_ops(&harness.service.media_ops));
    std::thread::scope(|scope| {
        let service = &harness.service;
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        scope.spawn(move || {
            let result = service
                .confirm_media_alive_for_shell("media-alive", epoch)
                .map_err(|error| error.code);
            let _ = done_tx.send(result);
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            done_rx.try_recv().is_err(),
            "confirmation must serialize behind the worker cleanup media lock"
        );
        drop(media_guard.take());
        let result = done_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("confirmation completed within deadline after media lock release");
        assert_eq!(result, Ok(()));
    });
}

#[test]
fn shell_adopt_confirmation_has_no_temp_handle_event_or_db_side_effects() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "adopt-confirm-side-effects",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer_address) = peer();
    let now = 1_700_000_000_000i64;
    insert_test_message_row(
        &harness,
        "msg-alive",
        &peer_address,
        rows::DIRECTION_IN,
        1,
        Some(now + 60_000),
        true,
    );
    insert_test_media_row(&harness, "msg-alive", "media-alive");
    let epoch = harness.service.storage_epoch();
    let message_before: (Option<i64>, Option<i64>, Option<i64>, i64) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT deleted_at, expire_at, read_at, unread FROM messages WHERE id = 'msg-alive'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?)
        })
        .expect("message snapshot");
    let media_before: (String, i64, Option<String>, Option<i64>) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT message_id, direction, ciphertext_path, acked_at \
                 FROM media_objects WHERE media_id = 'media-alive'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?)
        })
        .expect("media snapshot");
    let events_before = harness.events.events().len();
    let temp_dir = harness._dir.path().join("media-tmp/kernel");
    let temp_before = std::fs::read_dir(&temp_dir)
        .map(|entries| entries.count())
        .unwrap_or(0);
    assert!(
        harness
            .service
            .confirm_media_alive_for_shell("media-alive", epoch)
            .is_ok()
    );
    assert_eq!(harness.events.events().len(), events_before);
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    );
    assert_eq!(
        std::fs::read_dir(&temp_dir)
            .map(|entries| entries.count())
            .unwrap_or(0),
        temp_before
    );
    let message_after: (Option<i64>, Option<i64>, Option<i64>, i64) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT deleted_at, expire_at, read_at, unread FROM messages WHERE id = 'msg-alive'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?)
        })
        .expect("message snapshot after");
    let media_after: (String, i64, Option<String>, Option<i64>) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT message_id, direction, ciphertext_path, acked_at \
                 FROM media_objects WHERE media_id = 'media-alive'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?)
        })
        .expect("media snapshot after");
    assert_eq!(message_after, message_before);
    assert_eq!(media_after, media_before);
}

#[test]
fn startup_cleanup_phase_a_reports_errors_instead_of_silently_proceeding() {
    let harness = harness("expiry-phase-a-error", false);
    harness.service.db().close();
    let lease = harness.gate.maintenance_lease().expect("lease");
    let result = harness.service.run_startup_phase_a();
    drop(lease);
    assert!(result.is_err());
}

#[tokio::test]
async fn startup_cleanup_phase_b_verify_failure_removes_detached_temp_view() {
    let harness = harness("expiry-startup-b-failure", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    serve_inbound_download(&harness, ciphertext);
    let downloaded = harness
        .service
        .media_download(inbound_download_request("task-startup-b"))
        .await
        .expect("download");
    let handle_path = match &downloaded.payload {
        keel_contracts::media::MediaPayload::Handle { handle } => PathBuf::from(handle),
        _ => panic!("expected handle"),
    };
    assert!(handle_path.is_file());
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = 1, exp_secs = 86400 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("expire");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let batch = harness
        .service
        .run_startup_phase_a()
        .expect("phase a")
        .expect("batch");
    drop(lease);
    assert!(
        handle_path.is_file(),
        "phase A detaches the handle in memory and leaves file deletion to phase B"
    );
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    );
    assert_eq!(deleted_count(&harness), 1);
    harness.service.db().close();
    harness.service.finish_startup_batch(batch);
    assert!(
        !handle_path.exists(),
        "phase B verification failure must remove the detached plaintext temp view"
    );
    assert!(expired_events(&harness).is_empty());
}

#[tokio::test]
async fn startup_cleanup_phase_b_entry_epoch_change_removes_detached_temp_view() {
    let harness = harness("expiry-startup-b-entry-epoch", true);
    login(&harness).await;
    let (bytes, ciphertext) = inbound_media_object(&harness);
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    serve_inbound_download(&harness, ciphertext);
    let downloaded = harness
        .service
        .media_download(inbound_download_request("task-startup-b-epoch"))
        .await
        .expect("download");
    let handle_path = match &downloaded.payload {
        keel_contracts::media::MediaPayload::Handle { handle } => PathBuf::from(handle),
        _ => panic!("expected handle"),
    };
    assert!(handle_path.is_file());
    let stored_path = harness._dir.path().join("media-objects/recv/media-in.ct");
    assert!(stored_path.is_file());
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = 1, exp_secs = 86400 WHERE id = ?1",
                [&applied.message_id],
            )?;
            Ok(())
        })
        .expect("expire");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let batch = harness
        .service
        .run_startup_phase_a()
        .expect("phase a")
        .expect("batch");
    lease.bump_epoch();
    drop(lease);
    assert!(
        handle_path.is_file(),
        "phase A detaches the handle in memory and leaves deletion to phase B"
    );
    harness.service.finish_startup_batch(batch);
    assert!(
        !handle_path.exists(),
        "phase B entry epoch change must remove the detached plaintext temp view"
    );
    assert!(
        stored_path.is_file(),
        "phase B entry early exit skips ciphertext cleanup"
    );
    assert!(expired_events(&harness).is_empty());
}

// ---------------------------------------------------------------------------
// NL-1: NextLogin cleanup, C-17 filenames, expiry snapshot (0 / 3 days).
// ---------------------------------------------------------------------------

struct HookedCollector {
    events: std::sync::Mutex<Vec<MessagingEvent>>,
    hook: Box<dyn Fn(&MessagingEvent) + Send + Sync>,
}

impl HookedCollector {
    fn new(hook: impl Fn(&MessagingEvent) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            events: std::sync::Mutex::new(Vec::new()),
            hook: Box::new(hook),
        })
    }

    fn events(&self) -> Vec<MessagingEvent> {
        self.events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

impl MessagingEventSink for HookedCollector {
    fn emit(&self, event: MessagingEvent) {
        (self.hook)(&event);
        self.events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(event);
    }
}

fn expired_events_in(
    events: &[MessagingEvent],
) -> Vec<keel_contracts::events::MessagesExpiredPayload> {
    events
        .iter()
        .filter_map(|event| match event {
            MessagingEvent::MessagesExpired(payload) => Some(payload.clone()),
            _ => None,
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn insert_nl_message(
    db: &Arc<super::db::MessageDb>,
    id: &str,
    peer: &str,
    direction: i64,
    kind: i64,
    status: &str,
    local_seq: i64,
    unread: i64,
    placeholder: Option<&str>,
    failure_kind: Option<&str>,
    content: bool,
) {
    let sent_at = 1_000 + local_seq;
    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO messages \
             (id, client_id, direction, peer, kind, status, failure_kind, inbound_placeholder, \
              sent_at, created_at, local_seq, envelope, local_blob, nonce, unread, exp_checked) \
             VALUES (?1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?10, ?11, ?12, ?13, 1)",
            rusqlite::params![
                id,
                direction,
                peer,
                kind,
                status,
                failure_kind,
                placeholder,
                sent_at,
                local_seq,
                content.then_some(vec![1u8, 2, 3]),
                content.then_some(vec![4u8, 5, 6]),
                content.then_some(vec![7u8; 24]),
                unread
            ],
        )?;
        Ok(())
    })
    .expect("insert NL message");
}

fn insert_nl_media(
    db: &Arc<super::db::MessageDb>,
    message_id: &str,
    media_id: &str,
    peer: &str,
    direction: i64,
    ciphertext_path: Option<&str>,
) {
    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO media_objects \
             (upload_id, media_id, message_id, peer, attachment_id, variant, kind, mime, \
              plaintext_size, key_sealed, key_nonce, header, ciphertext_path, ciphertext_size, \
              chunk_bytes, chunks, direction, created_at) \
             VALUES (?1, ?2, ?3, ?4, 'att-nl', 'media', 'image', 'image/jpeg', 5, \
              X'00', X'00', X'00', ?5, 1, 1, 1, ?6, 1)",
            rusqlite::params![
                media_id,
                media_id,
                message_id,
                peer,
                ciphertext_path,
                direction
            ],
        )?;
        Ok(())
    })
    .expect("insert NL media");
}

fn insert_nl_media_with_id(
    db: &Arc<super::db::MessageDb>,
    upload_id: &str,
    message_id: &str,
    media_id: &str,
    peer: &str,
    direction: i64,
    ciphertext_path: Option<&str>,
) {
    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO media_objects \
             (upload_id, media_id, message_id, peer, attachment_id, variant, kind, mime, \
              plaintext_size, key_sealed, key_nonce, header, ciphertext_path, ciphertext_size, \
              chunk_bytes, chunks, direction, created_at) \
             VALUES (?1, ?2, ?3, ?4, 'att-nl', 'media', 'image', 'image/jpeg', 5, \
              X'00', X'00', X'00', ?5, 1, 1, 1, ?6, 1)",
            rusqlite::params![
                upload_id,
                media_id,
                message_id,
                peer,
                ciphertext_path,
                direction
            ],
        )?;
        Ok(())
    })
    .expect("insert NL media");
}

fn open_boundary_service(
    harness: &Harness,
    boundary: LoginBoundary,
    clock: Arc<dyn super::clock::Clock>,
    events: Arc<dyn MessagingEventSink>,
    settings: Option<Arc<crate::SettingsStore>>,
) -> Result<MessagingService, keel_contracts::error::CommandError> {
    open_boundary_service_with_tokens(
        harness,
        boundary,
        clock,
        events,
        settings,
        Arc::new(super::tokens::MemoryTokenStore::new())
            as Arc<dyn super::tokens::RefreshTokenStore>,
    )
}

fn open_boundary_service_with_tokens(
    harness: &Harness,
    boundary: LoginBoundary,
    clock: Arc<dyn super::clock::Clock>,
    events: Arc<dyn MessagingEventSink>,
    settings: Option<Arc<crate::SettingsStore>>,
    tokens: Arc<dyn super::tokens::RefreshTokenStore>,
) -> Result<MessagingService, keel_contracts::error::CommandError> {
    let settings = settings.unwrap_or_else(|| {
        Arc::new(
            crate::SettingsStore::open(harness._dir.path().join("settings.json"), 60)
                .expect("settings"),
        )
    });
    MessagingService::open_ready(
        Arc::clone(&harness.vault),
        harness._dir.path().join("messages.db"),
        "https://api.test",
        Arc::clone(&harness.mock) as Arc<dyn HttpTransport>,
        tokens,
        clock,
        Arc::clone(&harness.gate),
        ReadyOrigin::CommitOrImport,
        boundary,
        settings,
        events,
    )
}

/// Encode a version-1 refresh credential for the given address (non-sensitive
/// test fixture token; never logged).
fn encoded_refresh_credential(address: &str, refresh_expires_at: u64) -> String {
    super::tokens::RefreshCredential {
        token: zeroize::Zeroizing::new("refresh-valid".to_owned()),
        address: address.to_owned(),
        refresh_expires_at,
    }
    .encode()
    .to_string()
}

/// Unexpired credential for the harness's own vault address. Uses
/// [`FAR_FUTURE`] so it stays valid under both `ManualClock` (1.7e12 ms) and
/// `SystemClock` (real wall clock).
fn valid_own_credential(harness: &Harness) -> String {
    encoded_refresh_credential(&own_address(harness), FAR_FUTURE)
}

/// Refresh token store with controllable load/clear failures and a
/// pre-populated slot, shared by the cold-start NextLogin tests.
struct FlakyTokenStore {
    inner: super::tokens::MemoryTokenStore,
    fail_load: std::sync::atomic::AtomicBool,
    fail_clear: std::sync::atomic::AtomicBool,
}

impl FlakyTokenStore {
    fn new() -> Self {
        Self {
            inner: super::tokens::MemoryTokenStore::new(),
            fail_load: std::sync::atomic::AtomicBool::new(false),
            fail_clear: std::sync::atomic::AtomicBool::new(false),
        }
    }

    fn store_raw(&self, encoded: &str) {
        self.inner.store(encoded).expect("seed token store");
    }

    fn set_fail_load(&self, fail: bool) {
        self.fail_load.store(fail, Ordering::SeqCst);
    }

    fn has_token(&self) -> bool {
        self.inner.load().expect("load").is_some()
    }
}

impl super::tokens::RefreshTokenStore for FlakyTokenStore {
    fn load(&self) -> Result<Option<zeroize::Zeroizing<String>>, super::tokens::TokenError> {
        if self.fail_load.load(Ordering::SeqCst) {
            return Err(super::tokens::TokenError::Storage);
        }
        self.inner.load()
    }

    fn store(&self, token: &str) -> Result<(), super::tokens::TokenError> {
        self.inner.store(token)
    }

    fn clear(&self) -> Result<(), super::tokens::TokenError> {
        if self.fail_clear.load(Ordering::SeqCst) {
            return Err(super::tokens::TokenError::Storage);
        }
        self.inner.clear()
    }
}

/// URLs of any auth-flow requests seen by the mock (challenge/verify/login).
fn auth_request_urls(mock: &MockHttp) -> Vec<String> {
    mock.requests()
        .into_iter()
        .map(|request| request.url)
        .filter(|url| url.contains("/v1/auth/"))
        .collect()
}

fn set_expire_at(db: &Arc<super::db::MessageDb>, id: &str, expire_at: i64) {
    db.with_connection(|connection| {
        connection.execute(
            "UPDATE messages SET expire_at = ?1 WHERE id = ?2",
            rusqlite::params![expire_at, id],
        )?;
        Ok(())
    })
    .expect("set expire_at");
}

fn message_count_where(db: &Arc<super::db::MessageDb>, sql: &str) -> i64 {
    db.with_connection(|connection| Ok(connection.query_row(sql, [], |row| row.get(0))?))
        .expect("count query")
}

#[tokio::test]
async fn next_login_open_ready_clears_all_surviving_rows_and_preserves_metadata() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "nl-open-ready-cleanup",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer1) = peer();
    let (_, peer2) = peer_with([0x33; 16]);
    let (_, peer3) = peer_with([0x55; 16]);
    let db = Arc::clone(harness.service.db());
    harness
        .service
        .set_relation(&peer1, "accepted", None, None)
        .expect("accept peer1");
    harness
        .service
        .set_relation(&peer2, "accepted", None, None)
        .expect("accept peer2");
    set_local_block_direct(&harness, &peer3, 50, true);
    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO peer_profiles (peer, nickname, avatar_id, updated_at) VALUES (?1, 'Nova', 7, 123)",
            [&peer1],
        )?;
        connection.execute(
            "INSERT INTO contact_notes (peer, note, updated_at) VALUES (?1, 'local note', 123)",
            [&peer1],
        )?;
        connection.execute(
            "INSERT OR REPLACE INTO sync_state (scope, last_applied_seq) VALUES (?1, 42)",
            [rows::SCOPE_INBOUND],
        )?;
        Ok(())
    })
    .expect("metadata");

    insert_nl_message(
        &db,
        "nl-in",
        &peer1,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-out-sending",
        &peer1,
        rows::DIRECTION_OUT,
        1,
        "sending",
        2,
        0,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-out-failed",
        &peer1,
        rows::DIRECTION_OUT,
        1,
        "failed",
        3,
        0,
        None,
        Some("terminal"),
        true,
    );
    insert_nl_message(
        &db,
        "nl-media",
        &peer1,
        rows::DIRECTION_IN,
        2,
        "delivered",
        4,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-placeholder",
        &peer2,
        rows::DIRECTION_IN,
        2,
        "delivered",
        5,
        0,
        Some("undecryptable"),
        None,
        false,
    );
    insert_nl_message(
        &db,
        "nl-in-2",
        &peer2,
        rows::DIRECTION_IN,
        1,
        "delivered",
        6,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-blocked",
        &peer3,
        rows::DIRECTION_OUT,
        1,
        "failed",
        7,
        0,
        None,
        Some("network"),
        true,
    );
    let ciphertext_rel = "recv/nl-media.ct";
    insert_nl_media(
        &db,
        "nl-media",
        "nl-media",
        &peer1,
        rows::DIRECTION_IN,
        Some(ciphertext_rel),
    );
    let ciphertext_path = harness
        ._dir
        .path()
        .join("media-objects")
        .join(ciphertext_rel);
    std::fs::create_dir_all(ciphertext_path.parent().expect("parent")).expect("media dir");
    std::fs::write(&ciphertext_path, b"ciphertext").expect("write ciphertext");
    let all_ids = [
        "nl-in",
        "nl-out-sending",
        "nl-out-failed",
        "nl-media",
        "nl-placeholder",
        "nl-in-2",
        "nl-blocked",
    ];

    set_message_expiry(&harness, Some(0));
    db.close();
    let events = Collector::new();
    let service = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("NewLogin service");
    let new_db = Arc::clone(service.db());

    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        7,
        "NewLogin open_ready must not clear messages before a verified login"
    );
    assert!(expired_events_in(&events.events()).is_empty());
    harness
        .vault
        .network_enable()
        .expect("enable network for login");
    login_service(&harness, &service).await;

    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        7
    );
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE envelope IS NOT NULL OR local_blob IS NOT NULL \
             OR nonce IS NOT NULL OR unread != 0 OR inbound_placeholder IS NOT NULL \
             OR failure_kind IS NOT NULL"
        ),
        0
    );
    assert_eq!(
        message_count_where(&new_db, "SELECT count(*) FROM media_objects"),
        0
    );
    assert!(
        !ciphertext_path.exists(),
        "Phase B removes registered ciphertext"
    );

    // Metadata tables and base relations survive; local block state and
    // cleanup markers are preserved across logout/login as well.
    let relations: Vec<(String, String, Option<i64>, Option<i64>)> = new_db
        .with_connection(|connection| {
            let mut statement = connection.prepare(
                "SELECT peer, relation, blocked_at, cooldown_until FROM relations ORDER BY peer",
            )?;
            let rows = statement.query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .expect("relations");
    assert!(
        relations
            .iter()
            .any(|(peer, relation, _, _)| peer == &peer1 && relation == "accepted")
    );
    assert!(
        relations
            .iter()
            .any(|(peer, relation, _, _)| peer == &peer2 && relation == "accepted")
    );
    let local_blocks: Vec<(String, i64)> = new_db
        .with_connection(|connection| {
            let mut statement =
                connection.prepare("SELECT peer, blocked_at FROM local_blocks ORDER BY peer")?;
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .expect("local blocks");
    assert_eq!(local_blocks, vec![(peer3.clone(), 50)]);
    let peer3_marker: i64 = new_db
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT count(*) FROM block_cleanup_pending WHERE peer = ?1 AND length(marker_id) > 0",
                [&peer3],
                |row| row.get(0),
            )?)
        })
        .expect("marker query");
    assert_eq!(peer3_marker, 1);
    let (nickname, avatar, note, cursor): (Option<String>, Option<i64>, Option<String>, i64) =
        new_db
            .with_connection(|connection| {
                let nickname = connection.query_row(
                    "SELECT nickname FROM peer_profiles WHERE peer = ?1",
                    [&peer1],
                    |row| row.get(0),
                )?;
                let avatar = connection.query_row(
                    "SELECT avatar_id FROM peer_profiles WHERE peer = ?1",
                    [&peer1],
                    |row| row.get(0),
                )?;
                let note = connection.query_row(
                    "SELECT note FROM contact_notes WHERE peer = ?1",
                    [&peer1],
                    |row| row.get(0),
                )?;
                let cursor = connection.query_row(
                    "SELECT last_applied_seq FROM sync_state WHERE scope = ?1",
                    [rows::SCOPE_INBOUND],
                    |row| row.get(0),
                )?;
                Ok((nickname, avatar, note, cursor))
            })
            .expect("metadata preserved");
    assert_eq!(
        (nickname, avatar, note, cursor),
        (Some("Nova".into()), Some(7), Some("local note".into()), 42)
    );
    assert_eq!(
        service.settings_store().settings_get().message_expiry_secs,
        Some(0)
    );

    // Tombstone identity and conversation shell behavior.
    let tombstones: Vec<(String, String, i64, i64)> = new_db
        .with_connection(|connection| {
            let mut statement = connection.prepare(
                "SELECT id, peer, local_seq, deleted_at FROM messages ORDER BY local_seq",
            )?;
            let rows = statement.query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .expect("tombstones");
    assert_eq!(tombstones.len(), 7);
    for (index, (id, _, local_seq, deleted_at)) in tombstones.iter().enumerate() {
        assert_eq!(id, all_ids[index]);
        assert_eq!(*local_seq, i64::try_from(index + 1).expect("seq"));
        assert!(*deleted_at > 0);
    }
    let conversations = service.conversation_list().expect("conversations");
    assert_eq!(
        conversations.conversations.len(),
        2,
        "blocked peer stays hidden"
    );
    let peer1_summary = conversations
        .conversations
        .iter()
        .find(|summary| summary.address == peer1)
        .expect("peer1 stays listed");
    assert_eq!(peer1_summary.unread, 0);
    assert_eq!(peer1_summary.last_message_at, None);
    assert_eq!(peer1_summary.last_preview, None);
    assert_eq!(peer1_summary.last_message_status, None);
    assert_eq!(peer1_summary.peer_nickname.as_deref(), Some("Nova"));
    assert_eq!(peer1_summary.peer_avatar_id, 7);
    assert_eq!(peer1_summary.peer_note.as_deref(), Some("local note"));
    assert!(
        conversations
            .conversations
            .iter()
            .all(|summary| summary.address != peer3),
        "blocked conversation remains hidden"
    );
    let listed = service
        .message_list(MessageListRequest {
            address: peer1.clone(),
            before_seq: None,
            limit: 20,
        })
        .expect("message list");
    assert!(listed.messages.is_empty());
    assert!(!listed.has_more);
    assert_eq!(
        service
            .confirm_media_alive_for_shell("nl-media", service.storage_epoch())
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        service
            .message_retry(MessageRetryRequest {
                id: "nl-out-failed".into(),
            })
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );

    let events = expired_events_in(&events.events());
    assert_eq!(events.len(), 1);
    let mut ids = events[0].message_ids.clone();
    ids.sort();
    let mut expected: Vec<String> = all_ids.iter().map(|id| (*id).to_owned()).collect();
    expected.sort();
    assert_eq!(ids, expected);
    assert_eq!(events[0].media_ids, vec!["nl-media".to_owned()]);
    let wire = serde_json::to_value(&events[0]).expect("payload json");
    let keys: Vec<&str> = wire
        .as_object()
        .expect("object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys.len(), 2);
    assert!(keys.contains(&"messageIds") && keys.contains(&"mediaIds"));
}

#[tokio::test]
async fn lock_unlock_new_login_build_and_failed_logins_preserve_messages_until_verified_login() {
    let harness = harness("nl-deferred-preserve", true);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-deferred-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-deferred-2",
        &peer,
        rows::DIRECTION_IN,
        2,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    let ciphertext_rel = "recv/nl-deferred-media.ct";
    insert_nl_media(
        &db,
        "nl-deferred-2",
        "nl-deferred-media",
        &peer,
        rows::DIRECTION_IN,
        Some(ciphertext_rel),
    );
    let ciphertext_path = harness
        ._dir
        .path()
        .join("media-objects")
        .join(ciphertext_rel);
    std::fs::create_dir_all(ciphertext_path.parent().expect("parent")).expect("media dir");
    std::fs::write(&ciphertext_path, b"ciphertext").expect("write ciphertext");
    set_message_expiry(&harness, Some(0));

    harness.vault.lock().expect("lock");
    harness.vault.unlock(PASSWORD).expect("unlock");
    harness
        .vault
        .network_enable()
        .expect("enable network after unlock");
    let events = Collector::new();
    let service = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("NewLogin after lock");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        2,
        "unlock/NewLogin build keeps local messages before login"
    );
    assert!(ciphertext_path.exists());
    assert!(expired_events_in(&events.events()).is_empty());

    // No login (cancel), offline, 429 and verify failure all preserve rows.
    harness.mock.push_error(TransportError::Offline);
    let error = service
        .session_login(keel_contracts::messaging::SessionLoginRequest {})
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    harness.mock.push_response(HttpResponse {
        status: 429,
        body: br#"{"error":{"code":"rate_limited"}}"#.to_vec(),
        retry_after_ms: Some(500),
    });
    let error = service
        .session_login(keel_contracts::messaging::SessionLoginRequest {})
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::RateLimited);
    harness.mock.push(200, login_challenge_response());
    harness
        .mock
        .push(500, br#"{"error":{"code":"internal"}}"#.to_vec());
    let error = service
        .session_login(keel_contracts::messaging::SessionLoginRequest {})
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Internal);
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        2,
        "failed logins never clear messages"
    );
    assert!(ciphertext_path.exists());
    assert!(expired_events_in(&events.events()).is_empty());

    // Cold start still preserves rows until a verified login.
    service.db().close();
    let cold_events = Collector::new();
    let service = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&cold_events) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("cold NewLogin");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        2
    );
    login_service(&harness, &service).await;
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        2
    );
    assert_eq!(
        message_count_where(service.db(), "SELECT count(*) FROM media_objects"),
        0
    );
    assert!(
        !ciphertext_path.exists(),
        "verified login runs boundary Phase B"
    );
    let expired = expired_events_in(&cold_events.events());
    assert_eq!(expired.len(), 1);
    let mut ids = expired[0].message_ids.clone();
    ids.sort();
    assert_eq!(
        ids,
        vec!["nl-deferred-1".to_owned(), "nl-deferred-2".to_owned()]
    );

    // A second successful login does not repeat the event for cleared rows.
    login_service(&harness, &service).await;
    assert_eq!(expired_events_in(&cold_events.events()).len(), 1);

    // Explicit logout keeps the boundary semantics: a new row survives logout
    // and is cleared only by the next verified login.
    insert_nl_message(
        service.db(),
        "nl-after-logout",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        3,
        1,
        None,
        None,
        true,
    );
    service.session_logout().expect("logout");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        1
    );
    assert_eq!(expired_events_in(&cold_events.events()).len(), 1);
    login_service(&harness, &service).await;
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0
    );
    let expired = expired_events_in(&cold_events.events());
    assert_eq!(expired.len(), 2);
    assert_eq!(expired[1].message_ids, vec!["nl-after-logout".to_owned()]);
}

#[tokio::test]
async fn post_login_cleanup_skips_none_and_nonzero_expiry_settings() {
    for (index, expiry) in [None, Some(86_400), Some(259_200), Some(604_800)]
        .into_iter()
        .enumerate()
    {
        let harness = harness(&format!("nl-post-login-expiry-{index}"), true);
        let (_, peer) = peer();
        insert_nl_message(
            harness.service.db(),
            "nl-keep",
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            1,
            1,
            None,
            None,
            true,
        );
        set_message_expiry(&harness, expiry);
        login(&harness).await;
        assert_eq!(
            message_count_where(
                harness.service.db(),
                "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
            ),
            1,
            "expiry {expiry:?} must not clear messages on login"
        );
        assert!(
            expired_events(&harness).is_empty(),
            "expiry {expiry:?} must not emit MessagesExpired"
        );
    }
}

#[tokio::test]
async fn post_login_cleanup_aborts_on_session_end_without_closing_db() {
    let harness = harness("nl-post-login-session-end", true);
    let (_, peer) = peer();
    for index in 0..201i64 {
        insert_nl_message(
            harness.service.db(),
            &format!("nl-end-{index}"),
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            index + 1,
            1,
            None,
            None,
            true,
        );
    }
    set_message_expiry(&harness, Some(0));
    let epoch = Arc::clone(&harness.service.session_epoch);
    let bumped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hooked = HookedCollector::new(move |event| {
        if matches!(event, MessagingEvent::MessagesExpired(_))
            && !bumped.swap(true, Ordering::SeqCst)
        {
            epoch.fetch_add(1, Ordering::SeqCst);
        }
    });
    *harness
        .service
        .events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Arc::clone(&hooked) as Arc<dyn MessagingEventSink>;

    login(&harness).await;
    assert!(harness.service.session_status().expect("status").logged_in);
    assert!(harness.service.db().is_open());
    assert_eq!(
        message_count_where(
            harness.service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        200,
        "only the committed batch before session end is tombstoned"
    );
    assert_eq!(
        message_count_where(
            harness.service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        1,
        "session end aborts before the next batch deletes anything"
    );
    assert_eq!(expired_events_in(&hooked.events()).len(), 1);
}

#[test]
fn next_login_batches_over_200_and_splits_more_than_600_media_ids() {
    let harness = harness("nl-batches-media-split", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    for index in 0..205i64 {
        let id = format!("nl-batch-{index}");
        insert_nl_message(
            &db,
            &id,
            &peer,
            rows::DIRECTION_IN,
            2,
            "delivered",
            index + 1,
            1,
            None,
            None,
            true,
        );
        if index < 200 {
            for slot in 0..5 {
                insert_nl_media_with_id(
                    &db,
                    &format!("nl-up-{index}-{slot}"),
                    &id,
                    &format!("nl-m-{index}-{slot}"),
                    &peer,
                    rows::DIRECTION_IN,
                    None,
                );
            }
        }
    }
    set_message_expiry(&harness, Some(0));
    harness
        .service
        .run_login_boundary_cleanup()
        .expect("boundary cleanup");

    assert_eq!(
        message_count_where(
            &db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        205
    );
    assert_eq!(
        message_count_where(&db, "SELECT count(*) FROM media_objects"),
        0
    );
    let events = expired_events(&harness);
    assert_eq!(
        events.len(),
        3,
        "first batch 1000 media -> 600 + 400, then 5 rows"
    );
    let mut seen_messages = std::collections::HashSet::new();
    let mut seen_media = std::collections::HashSet::new();
    for event in &events {
        let mut local_ids = std::collections::HashSet::new();
        for id in &event.message_ids {
            assert!(
                local_ids.insert(id.clone()),
                "messageIds unique within an event"
            );
            seen_messages.insert(id.clone());
        }
        assert!(event.media_ids.len() <= 600);
        seen_media.extend(event.media_ids.iter().cloned());
        let wire = serde_json::to_value(event).expect("payload json");
        assert_eq!(wire.as_object().expect("object").len(), 2);
    }
    assert_eq!(seen_messages.len(), 205, "messageIds are never truncated");
    assert_eq!(seen_media.len(), 1000);
    assert_eq!(events[0].message_ids.len(), 100);
    assert_eq!(events[1].message_ids.len(), 100);
    assert_eq!(events[2].message_ids.len(), 5);
}

#[test]
fn next_login_watermark_keeps_concurrently_inserted_new_row() {
    let harness = harness("nl-watermark-concurrent", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    for index in 0..201i64 {
        insert_nl_message(
            &db,
            &format!("nl-old-{index}"),
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            index + 1,
            1,
            None,
            None,
            true,
        );
    }
    set_message_expiry(&harness, Some(0));
    let inserted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hook_db = Arc::clone(&db);
    let hook_inserted = Arc::clone(&inserted);
    let hook_peer = peer.clone();
    let hooked = HookedCollector::new(move |event| {
        if matches!(event, MessagingEvent::MessagesExpired(_))
            && !hook_inserted.swap(true, Ordering::SeqCst)
        {
            insert_nl_message(
                &hook_db,
                "nl-new-during-cleanup",
                &hook_peer,
                rows::DIRECTION_IN,
                1,
                "delivered",
                202,
                1,
                None,
                None,
                true,
            );
        }
    });
    *harness
        .service
        .events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Arc::clone(&hooked) as Arc<dyn MessagingEventSink>;

    harness
        .service
        .run_login_boundary_cleanup()
        .expect("boundary cleanup");

    assert_eq!(
        message_count_where(
            &db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        201,
        "only rows at or below the first-batch watermark are tombstoned"
    );
    let (deleted_at, envelope): (Option<i64>, Option<Vec<u8>>) = db
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT deleted_at, envelope FROM messages WHERE id = 'nl-new-during-cleanup'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("new row");
    assert_eq!(deleted_at, None);
    assert!(envelope.is_some(), "new row keeps its content");
    let events = expired_events_in(&hooked.events());
    assert_eq!(events.len(), 2);
    assert!(events.iter().all(|event| {
        !event
            .message_ids
            .iter()
            .any(|id| id == "nl-new-during-cleanup")
    }));
    let total: usize = events.iter().map(|event| event.message_ids.len()).sum();
    assert_eq!(total, 201);
}

#[test]
fn next_login_post_boundary_sync_pull_keeps_new_row_and_replay_stays_dead() {
    let harness = harness("nl-post-boundary-sync", false);
    let (peer_key, peer_address) = peer();
    let old_inner = envelope::text_inner("old before boundary");
    let old_frame = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        [0xC1; 16],
        envelope::KIND_TEXT,
        &old_inner,
    );
    let old = harness
        .service
        .apply_inbound(&old_frame, 1)
        .expect("old apply")
        .expect("old inserted");
    set_message_expiry(&harness, Some(0));
    harness
        .service
        .run_login_boundary_cleanup()
        .expect("first boundary");

    // A server-synced frame first seen after the boundary is a new message:
    // its local_seq is past the old watermark and it survives until the next
    // boundary.
    let new_inner = envelope::text_inner("new after boundary");
    let new_frame = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        [0xC2; 16],
        envelope::KIND_TEXT,
        &new_inner,
    );
    let fresh = harness
        .service
        .apply_inbound(&new_frame, 2)
        .expect("new apply")
        .expect("new inserted");
    let (old_deleted, old_envelope, old_seq, new_deleted, new_envelope, new_seq) = harness
        .service
        .db()
        .with_connection(|connection| {
            let old = connection.query_row(
                "SELECT deleted_at, envelope, local_seq FROM messages WHERE id = ?1",
                [&old.message_id],
                |row| {
                    Ok((
                        row.get::<_, Option<i64>>(0)?,
                        row.get::<_, Option<Vec<u8>>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )?;
            let new = connection.query_row(
                "SELECT deleted_at, envelope, local_seq FROM messages WHERE id = ?1",
                [&fresh.message_id],
                |row| {
                    Ok((
                        row.get::<_, Option<i64>>(0)?,
                        row.get::<_, Option<Vec<u8>>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )?;
            Ok((old.0, old.1, old.2, new.0, new.1, new.2))
        })
        .expect("post-boundary rows");
    assert!(old_deleted.is_some() && old_envelope.is_none());
    assert_eq!(new_deleted, None);
    assert!(new_envelope.is_some());
    assert!(
        new_seq > old_seq,
        "post-boundary row sits above the watermark"
    );

    // Replaying the tombstoned frame is consumed without resurrecting it.
    assert!(
        harness
            .service
            .apply_inbound_classified(&old_frame, 3)
            .expect("dead replay")
            .is_none()
    );
    let (still_deleted, still_envelope): (Option<i64>, Option<Vec<u8>>) = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT deleted_at, envelope FROM messages WHERE id = ?1",
                [&old.message_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("replay tombstone");
    assert!(still_deleted.is_some() && still_envelope.is_none());

    // The next login boundary clears the row that arrived after the last one.
    harness
        .service
        .run_login_boundary_cleanup()
        .expect("next boundary");
    assert_eq!(
        message_count_where(
            harness.service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0
    );
}

#[tokio::test]
async fn next_login_open_ready_snapshots_setting_and_next_start_uses_new_value() {
    let harness = harness("nl-settings-snapshot", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    for index in 0..201i64 {
        insert_nl_message(
            &db,
            &format!("nl-snap-{index}"),
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            index + 1,
            1,
            None,
            None,
            true,
        );
    }
    set_message_expiry(&harness, Some(0));
    db.close();
    let settings = Arc::new(
        crate::SettingsStore::open(harness._dir.path().join("settings.json"), 60)
            .expect("settings"),
    );
    let hook_settings = Arc::clone(&settings);
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hook_done = Arc::clone(&done);
    let hooked = HookedCollector::new(move |event| {
        if matches!(event, MessagingEvent::MessagesExpired(_))
            && !hook_done.swap(true, Ordering::SeqCst)
        {
            let patch = SettingsPatch {
                auto_decrypt_messages: None,
                auto_lock_minutes: None,
                message_expiry_secs: Some(None),
                cache_cleanup_interval: None,
            };
            hook_settings
                .settings_update(SettingsUpdateRequest { patch })
                .expect("clear setting mid-cleanup");
        }
    });
    let service = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&hooked) as Arc<dyn MessagingEventSink>,
        Some(Arc::clone(&settings)),
    )
    .expect("snapshot clean");
    let new_db = Arc::clone(service.db());
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        201,
        "NewLogin open_ready must not run the deferred cleanup before login"
    );
    assert!(hooked.events().is_empty());
    harness
        .vault
        .network_enable()
        .expect("enable network for login");
    login_service(&harness, &service).await;
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        201,
        "snapshot Some(0) governs the whole cleanup even after settings change"
    );
    assert_eq!(expired_events_in(&hooked.events()).len(), 2);
    assert_eq!(
        settings.settings_get().message_expiry_secs,
        None,
        "concurrent update persisted"
    );
    insert_nl_message(
        &new_db,
        "nl-after-setting-change",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        202,
        1,
        None,
        None,
        true,
    );
    new_db.close();
    let events = Collector::new();
    let restarted = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("next start");
    login_service(&harness, &restarted).await;
    assert_eq!(
        message_count_where(
            restarted.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        1,
        "setting None no longer runs NextLogin cleanup"
    );
    assert!(expired_events_in(&events.events()).is_empty());
}

#[tokio::test]
async fn next_login_between_batch_epoch_abort_emits_once_and_retry_cleans_remaining() {
    let harness = harness("nl-epoch-abort-retry", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    for index in 0..201i64 {
        insert_nl_message(
            &db,
            &format!("nl-retry-{index}"),
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            index + 1,
            1,
            None,
            None,
            true,
        );
    }
    set_message_expiry(&harness, Some(0));
    db.close();
    let gate = Arc::clone(&harness.gate);
    let bumped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hook_bumped = Arc::clone(&bumped);
    let hooked = HookedCollector::new(move |event| {
        if matches!(event, MessagingEvent::MessagesExpired(_))
            && !hook_bumped.swap(true, Ordering::SeqCst)
        {
            let lease = gate.maintenance_lease().expect("lease between batches");
            lease.bump_epoch();
            drop(lease);
        }
    });
    let service = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&hooked) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("NewLogin service");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        201,
        "NewLogin open_ready preserves messages before login"
    );
    harness
        .vault
        .network_enable()
        .expect("enable network for login");
    login_service(&harness, &service).await;
    assert!(
        service.session_status().expect("status").logged_in,
        "post-login cleanup failure must not roll back the verified login"
    );
    assert!(
        service.db().is_open(),
        "post-login abort must not close the DB"
    );
    let first_events = expired_events_in(&hooked.events());
    assert_eq!(first_events.len(), 1);
    assert_eq!(first_events[0].message_ids.len(), 200);
    let committed_ids: std::collections::HashSet<String> =
        first_events[0].message_ids.iter().cloned().collect();
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let deleted: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("deleted");
    assert_eq!(deleted, 200, "first committed batch stays tombstoned");
    let remaining: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )
        .expect("remaining");
    assert_eq!(remaining, 1, "uncommitted batch is not tombstoned");
    drop(raw);
    service.db().close();

    // A retry (new cold start + login) re-takes the watermark and clears only
    // what is left.
    {
        let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db"))
            .expect("raw db for extra");
        raw.execute(
            "INSERT INTO messages \
             (id, client_id, direction, peer, kind, status, sent_at, created_at, local_seq, \
              envelope, local_blob, nonce, unread, exp_checked) \
             VALUES ('nl-retry-extra', 'nl-retry-extra', 1, ?1, 1, 'delivered', 1202, 1202, \n              202, X'010203', X'040506', X'070707070707070707070707070707070707070707070707', 1, 1)",
            [&peer],
        )
        .expect("insert extra row");
    }
    let events = Collector::new();
    let service = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("retry service");
    login_service(&harness, &service).await;
    let retry_events = expired_events_in(&events.events());
    assert_eq!(retry_events.len(), 1);
    let mut retry_ids = retry_events[0].message_ids.clone();
    retry_ids.sort();
    assert_eq!(
        retry_ids,
        vec!["nl-retry-200".to_owned(), "nl-retry-extra".to_owned()]
    );
    assert!(
        retry_ids.iter().all(|id| !committed_ids.contains(id)),
        "already committed rows are never re-tombstoned or re-emitted"
    );
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        202
    );
}

#[test]
fn next_login_lock_hook_between_batches_aborts_and_emits_once() {
    let harness = harness("nl-lock-hook-abort", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    for index in 0..201i64 {
        insert_nl_message(
            &db,
            &format!("nl-lock-{index}"),
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            index + 1,
            1,
            None,
            None,
            true,
        );
    }
    set_message_expiry(&harness, Some(0));
    let vault = Arc::clone(&harness.vault);
    let locked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hook_locked = Arc::clone(&locked);
    let hooked = HookedCollector::new(move |event| {
        if matches!(event, MessagingEvent::MessagesExpired(_))
            && !hook_locked.swap(true, Ordering::SeqCst)
        {
            vault.lock().expect("lock hook between batches");
        }
    });
    *harness
        .service
        .events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Arc::clone(&hooked) as Arc<dyn MessagingEventSink>;
    let started = std::time::Instant::now();
    let error = harness
        .service
        .run_login_boundary_cleanup()
        .expect_err("lock hook between batches aborts cleanup");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "lock hook waits at most one batch"
    );
    assert_eq!(error.code, ErrorCode::VaultLocked);
    assert!(!harness.service.db().is_open());
    assert!(locked.load(Ordering::SeqCst));
    let events = expired_events_in(&hooked.events());
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids.len(), 200);
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let remaining: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )
        .expect("remaining");
    assert_eq!(remaining, 1);
}

#[tokio::test]
async fn cold_start_new_login_valid_credential_clears_before_first_open() {
    let now_ms = 1_700_000_000_000u64;
    let clock = ManualClock::new(now_ms);
    let harness = harness_with_clock(
        "nl-coldstart-valid",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer1) = peer();
    let (_, peer2) = peer_with([0x33; 16]);
    let (_, peer3) = peer_with([0x55; 16]);
    let db = Arc::clone(harness.service.db());
    harness
        .service
        .set_relation(&peer1, "accepted", None, None)
        .expect("accept peer1");
    harness
        .service
        .set_relation(&peer2, "accepted", None, None)
        .expect("accept peer2");
    set_local_block_direct(&harness, &peer3, 50, true);
    harness
        .service
        .conversation_pin_set(&peer1, true)
        .expect("pin");
    harness
        .service
        .conversation_marked_unread_set(&peer1, true)
        .expect("mark unread pin");
    harness
        .service
        .conversation_fold_set(&peer2, true)
        .expect("fold");
    harness
        .service
        .conversation_marked_unread_set(&peer2, true)
        .expect("mark unread fold");
    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO peer_profiles (peer, nickname, avatar_id, updated_at) VALUES (?1, 'Nova', 7, 123)",
            [&peer1],
        )?;
        connection.execute(
            "INSERT INTO contact_notes (peer, note, updated_at) VALUES (?1, 'local note', 123)",
            [&peer1],
        )?;
        connection.execute(
            "INSERT OR REPLACE INTO sync_state (scope, last_applied_seq) VALUES (?1, 42)",
            [rows::SCOPE_INBOUND],
        )?;
        Ok(())
    })
    .expect("metadata");

    insert_nl_message(
        &db,
        "nl-in",
        &peer1,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-out-sending",
        &peer1,
        rows::DIRECTION_OUT,
        1,
        "sending",
        2,
        0,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-out-failed",
        &peer1,
        rows::DIRECTION_OUT,
        1,
        "failed",
        3,
        0,
        None,
        Some("terminal"),
        true,
    );
    insert_nl_message(
        &db,
        "nl-media",
        &peer1,
        rows::DIRECTION_IN,
        2,
        "delivered",
        4,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-placeholder",
        &peer2,
        rows::DIRECTION_IN,
        2,
        "delivered",
        5,
        0,
        Some("undecryptable"),
        None,
        false,
    );
    insert_nl_message(
        &db,
        "nl-in-2",
        &peer2,
        rows::DIRECTION_IN,
        1,
        "delivered",
        6,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-blocked",
        &peer3,
        rows::DIRECTION_OUT,
        1,
        "failed",
        7,
        0,
        None,
        Some("network"),
        true,
    );
    let ciphertext_rel = "recv/nl-media.ct";
    insert_nl_media(
        &db,
        "nl-media",
        "nl-media",
        &peer1,
        rows::DIRECTION_IN,
        Some(ciphertext_rel),
    );
    let ciphertext_path = harness
        ._dir
        .path()
        .join("media-objects")
        .join(ciphertext_rel);
    std::fs::create_dir_all(ciphertext_path.parent().expect("parent")).expect("media dir");
    std::fs::write(&ciphertext_path, b"ciphertext").expect("write ciphertext");
    let all_ids = [
        "nl-in",
        "nl-out-sending",
        "nl-out-failed",
        "nl-media",
        "nl-placeholder",
        "nl-in-2",
        "nl-blocked",
    ];

    set_message_expiry(&harness, Some(0));
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    let events = Collector::new();
    // No session_login: open_ready(NewLogin) clears with the stored credential.
    let service = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("cold start with a valid stored credential clears before first open");
    let new_db = Arc::clone(service.db());
    assert!(new_db.is_open());
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0,
        "all surviving rows are tombstoned before the service is returned"
    );
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        7
    );
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE envelope IS NOT NULL OR local_blob IS NOT NULL \
             OR nonce IS NOT NULL OR unread != 0 OR inbound_placeholder IS NOT NULL \
             OR failure_kind IS NOT NULL"
        ),
        0,
        "tombstones drop ciphertext, unread and placeholder fields"
    );
    assert_eq!(
        message_count_where(&new_db, "SELECT count(*) FROM media_objects"),
        0
    );
    assert!(
        !ciphertext_path.exists(),
        "Phase B removes registered ciphertext"
    );
    let expired = expired_events_in(&events.events());
    assert_eq!(expired.len(), 1, "one committed batch emits one event");
    let mut emitted_ids = expired[0].message_ids.clone();
    emitted_ids.sort();
    let mut expected_ids: Vec<String> = all_ids.iter().map(|id| (*id).to_owned()).collect();
    expected_ids.sort();
    assert_eq!(emitted_ids, expected_ids);
    assert_eq!(expired[0].media_ids, vec!["nl-media".to_owned()]);
    assert!(
        auth_request_urls(&harness.mock).is_empty(),
        "cold-start cleanup never calls challenge/verify/login"
    );
    // marked_unread is cleared; pin/fold and every metadata table survive.
    let prefs: Vec<(String, i64, i64, i64)> = new_db
        .with_connection(|connection| {
            let mut statement = connection.prepare(
                "SELECT peer, pinned, folded, marked_unread FROM conversation_prefs ORDER BY peer",
            )?;
            let rows = statement.query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .expect("prefs");
    assert!(
        prefs
            .iter()
            .any(|(peer, pinned, folded, unread)| peer == &peer1
                && *pinned == 1
                && *folded == 0
                && *unread == 0)
    );
    assert!(
        prefs
            .iter()
            .any(|(peer, pinned, folded, unread)| peer == &peer2
                && *pinned == 0
                && *folded == 1
                && *unread == 0)
    );
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM relations WHERE relation = 'accepted'"
        ),
        2
    );
    let (nickname, note, cursor): (Option<String>, Option<String>, i64) = new_db
        .with_connection(|connection| {
            let nickname = connection.query_row(
                "SELECT nickname FROM peer_profiles WHERE peer = ?1",
                [&peer1],
                |row| row.get(0),
            )?;
            let note = connection.query_row(
                "SELECT note FROM contact_notes WHERE peer = ?1",
                [&peer1],
                |row| row.get(0),
            )?;
            let cursor = connection.query_row(
                "SELECT last_applied_seq FROM sync_state WHERE scope = ?1",
                [rows::SCOPE_INBOUND],
                |row| row.get(0),
            )?;
            Ok((nickname, note, cursor))
        })
        .expect("metadata preserved");
    assert_eq!(
        (nickname, note, cursor),
        (Some("Nova".into()), Some("local note".into()), 42)
    );
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM local_blocks WHERE blocked_at = 50"
        ),
        1
    );
    assert_eq!(
        message_count_where(&new_db, "SELECT count(*) FROM block_cleanup_pending"),
        1
    );
    assert_eq!(
        service.settings_store().settings_get().message_expiry_secs,
        Some(0)
    );
}

#[tokio::test]
async fn cold_start_new_login_offline_valid_credential_still_clears() {
    let now_ms = 1_700_000_000_000u64;
    let clock = ManualClock::new(now_ms);
    let harness = harness_with_clock(
        "nl-coldstart-offline",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-off-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-off-2",
        &peer,
        rows::DIRECTION_OUT,
        1,
        "failed",
        2,
        0,
        None,
        Some("network"),
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    let encoded = valid_own_credential(&harness);
    store.store_raw(&encoded);
    match super::tokens::decode(&encoded) {
        super::tokens::CredentialState::Valid(credential) => {
            assert!(
                credential.refresh_expires_at > now_ms,
                "fixture is unexpired"
            );
        }
        _ => panic!("fixture must decode as a current credential"),
    }
    assert!(!harness.vault.network_enabled());
    let events = Collector::new();
    let service = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("offline cold start still clears from the local credential");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0
    );
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        2
    );
    assert_eq!(expired_events_in(&events.events()).len(), 1);
    assert!(
        auth_request_urls(&harness.mock).is_empty(),
        "offline cleanup never calls challenge/verify/login"
    );
}

#[tokio::test]
async fn resume_with_valid_credential_and_zero_never_clears_next_login() {
    let harness = harness("nl-resume-valid", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-res-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-res-2",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    for attempt in 0..2 {
        let events = Collector::new();
        let service = open_boundary_service_with_tokens(
            &harness,
            LoginBoundary::Resume,
            Arc::new(super::clock::SystemClock::new()),
            Arc::clone(&events) as Arc<dyn MessagingEventSink>,
            None,
            Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
        )
        .expect("Resume build");
        assert_eq!(
            message_count_where(
                service.db(),
                "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
            ),
            2,
            "Resume attempt {attempt} never runs NextLogin cleanup"
        );
        assert!(expired_events_in(&events.events()).is_empty());
        service.db().close();
    }
    assert!(auth_request_urls(&harness.mock).is_empty());
}

async fn assert_new_login_skips_and_defers(name: &str, stored: impl FnOnce(&Harness) -> String) {
    let harness = harness(name, false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "skip-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "skip-2",
        &peer,
        rows::DIRECTION_IN,
        2,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&stored(&harness));
    let events = Collector::new();
    let service = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("open_ready skips without a usable stored credential");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        2,
        "{name}: rows survive open_ready"
    );
    assert!(
        expired_events_in(&events.events()).is_empty(),
        "{name}: no open-time cleanup event"
    );
    assert!(
        auth_request_urls(&harness.mock).is_empty(),
        "{name}: open_ready never talks to /v1/auth"
    );
    harness
        .vault
        .network_enable()
        .expect("enable network for login");
    login_service(&harness, &service).await;
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0,
        "{name}: verified session_login runs the deferred cleanup"
    );
    assert_eq!(
        expired_events_in(&events.events()).len(),
        1,
        "{name}: deferred cleanup emits once"
    );
}

#[tokio::test]
async fn new_login_legacy_unsupported_mismatch_expired_skip_and_defer() {
    assert_new_login_skips_and_defers("nl-skip-legacy", |_| "legacy-bare-token".to_owned()).await;
    assert_new_login_skips_and_defers("nl-skip-unsupported", |harness| {
        format!(
            "{{\"v\":2,\"token\":\"future\",\"address\":\"{}\",\"refreshExpiresAt\":{FAR_FUTURE}}}",
            own_address(harness)
        )
    })
    .await;
    assert_new_login_skips_and_defers("nl-skip-mismatch", |_| {
        let (_, other) = peer();
        encoded_refresh_credential(&other, FAR_FUTURE)
    })
    .await;
    assert_new_login_skips_and_defers("nl-skip-expired", |harness| {
        encoded_refresh_credential(&own_address(harness), 1)
    })
    .await;
}

#[tokio::test]
async fn new_login_no_token_ok_defers_to_verified_login() {
    let harness = harness("nl-no-token-defer", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-no-token",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.close();
    let events = Collector::new();
    let service = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("empty token store opens without cleanup");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        1
    );
    assert!(expired_events_in(&events.events()).is_empty());
    assert!(auth_request_urls(&harness.mock).is_empty());
    harness
        .vault
        .network_enable()
        .expect("enable network for login");
    login_service(&harness, &service).await;
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0
    );
    assert_eq!(expired_events_in(&events.events()).len(), 1);
}

#[tokio::test]
async fn new_login_settings_read_failed_skips_without_delete() {
    let harness = harness("nl-settings-read-failed", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-bad-settings-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-bad-settings-2",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.close();
    let settings_path = harness._dir.path().join("settings.json");
    let corrupt = b"{not-json".to_vec();
    std::fs::write(&settings_path, &corrupt).expect("corrupt settings file");
    let settings = Arc::new(
        crate::SettingsStore::open(settings_path.as_path(), 60).expect("open corrupt settings"),
    );
    assert!(
        settings.settings_get_result().is_err(),
        "fixture is read_failed"
    );
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    let events = Collector::new();
    let service = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        Some(Arc::clone(&settings)),
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("read_failed settings skip cleanup without blocking open_ready");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        2,
        "read_failed settings never delete messages"
    );
    assert!(expired_events_in(&events.events()).is_empty());
    assert_eq!(
        std::fs::read(&settings_path).expect("settings file"),
        corrupt,
        "read_failed settings file is never rewritten"
    );
    assert!(settings.settings_get_result().is_err());
    assert!(auth_request_urls(&harness.mock).is_empty());
}

#[tokio::test]
async fn new_login_setting_none_skips() {
    let harness = harness("nl-setting-none", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-none-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    let events = Collector::new();
    let service = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("setting None skips NextLogin cleanup");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        1,
        "a valid credential with setting None deletes nothing"
    );
    assert!(expired_events_in(&events.events()).is_empty());
    assert!(auth_request_urls(&harness.mock).is_empty());
    harness
        .vault
        .network_enable()
        .expect("enable network for login");
    login_service(&harness, &service).await;
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        1,
        "deferred post-login cleanup also respects setting None"
    );
}

#[tokio::test]
async fn new_login_token_read_error_fails_closed_and_retries() {
    #[cfg(debug_assertions)]
    struct LogRestore(Option<keel_core::log::LogSink>);
    #[cfg(debug_assertions)]
    impl Drop for LogRestore {
        fn drop(&mut self) {
            match self.0.take() {
                Some(sink) => {
                    keel_core::log::set_sink(sink);
                }
                None => {
                    keel_core::log::clear_sink();
                }
            }
        }
    }

    let harness = harness("nl-token-read-fail", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-read-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-read-2",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    store.set_fail_load(true);
    #[cfg(debug_assertions)]
    let cleanup_lines = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    {
        #[cfg(debug_assertions)]
        let _serial = super::LOG_SINK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        #[cfg(debug_assertions)]
        let _restore = {
            let lines = Arc::clone(&cleanup_lines);
            LogRestore(keel_core::log::set_sink(Arc::new(move |line: &str| {
                if line.contains("\"m\":\"cleanup\"") {
                    lines
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .push(line.to_owned());
                }
            })))
        };
        let events = Collector::new();
        let error = open_boundary_service_with_tokens(
            &harness,
            LoginBoundary::NewLogin,
            Arc::new(super::clock::SystemClock::new()),
            Arc::clone(&events) as Arc<dyn MessagingEventSink>,
            None,
            Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
        )
        .err()
        .expect("token read error must fail closed");
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(
            expired_events_in(&events.events()).is_empty(),
            "fail-closed emits no cleanup event"
        );
        #[cfg(debug_assertions)]
        {
            let lines = cleanup_lines
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            assert!(
                lines
                    .iter()
                    .any(|line| line.contains("\"stage\":\"startup_session_probe_failed\"")),
                "fail-closed logs its dedicated probe stage: {lines:?}"
            );
            assert!(
                !lines
                    .iter()
                    .any(|line| line.contains("\"stage\":\"startup_a_failed\"")),
                "a probe failure is not reported as a Phase A failure: {lines:?}"
            );
        }
    }
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let alive: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )
        .expect("alive");
    let deleted: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("deleted");
    drop(raw);
    assert_eq!((alive, deleted), (2, 0), "fail-closed deletes nothing");
    assert!(
        store.has_token(),
        "a token read failure keeps the stored credential"
    );

    // Retry (the shell keeps the login boundary when open_ready returns Err).
    store.set_fail_load(false);
    let events = Collector::new();
    let service = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("retry succeeds once the token store recovers");
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0
    );
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        2
    );
    assert_eq!(expired_events_in(&events.events()).len(), 1);
}

#[tokio::test]
async fn cold_start_next_login_snapshot_zero_ignores_mid_cleanup_setting_change() {
    let harness = harness("nl-coldstart-snapshot", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    for index in 0..201i64 {
        insert_nl_message(
            &db,
            &format!("nl-cs-snap-{index}"),
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            index + 1,
            1,
            None,
            None,
            true,
        );
    }
    set_message_expiry(&harness, Some(0));
    db.close();
    let settings = Arc::new(
        crate::SettingsStore::open(harness._dir.path().join("settings.json"), 60)
            .expect("settings"),
    );
    let hook_settings = Arc::clone(&settings);
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hook_done = Arc::clone(&done);
    let hooked = HookedCollector::new(move |event| {
        if matches!(event, MessagingEvent::MessagesExpired(_))
            && !hook_done.swap(true, Ordering::SeqCst)
        {
            let patch = SettingsPatch {
                auto_decrypt_messages: None,
                auto_lock_minutes: None,
                message_expiry_secs: Some(None),
                cache_cleanup_interval: None,
            };
            hook_settings
                .settings_update(SettingsUpdateRequest { patch })
                .expect("clear setting mid-cleanup");
        }
    });
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    let service = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&hooked) as Arc<dyn MessagingEventSink>,
        Some(Arc::clone(&settings)),
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("snapshot Some(0) cleans the whole run");
    let new_db = Arc::clone(service.db());
    assert_eq!(
        message_count_where(
            &new_db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        201,
        "the snapshot Some(0) governs the whole cleanup even after settings change"
    );
    assert_eq!(expired_events_in(&hooked.events()).len(), 2);
    assert_eq!(
        settings.settings_get().message_expiry_secs,
        None,
        "concurrent settings update persisted"
    );
    insert_nl_message(
        &new_db,
        "nl-cs-after-change",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        202,
        1,
        None,
        None,
        true,
    );
    new_db.close();

    // Next cold start uses the new value (None): the new row survives.
    let events = Collector::new();
    let restarted = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        Some(Arc::clone(&settings)),
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("next start with setting None");
    assert_eq!(
        message_count_where(
            restarted.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        1,
        "setting None no longer runs NextLogin cleanup"
    );
    assert!(expired_events_in(&events.events()).is_empty());
    let patch = SettingsPatch {
        auto_decrypt_messages: None,
        auto_lock_minutes: None,
        message_expiry_secs: Some(Some(0)),
        cache_cleanup_interval: None,
    };
    settings
        .settings_update(SettingsUpdateRequest { patch })
        .expect("set expiry back to 0");
    insert_nl_message(
        restarted.db(),
        "nl-cs-after-zero-again",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        203,
        1,
        None,
        None,
        true,
    );
    restarted.db().close();

    // Setting back to 0 cleans the remaining rows on the next NewLogin.
    let events = Collector::new();
    let again = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        Some(Arc::clone(&settings)),
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("config back to 0 cleans on the next boundary");
    assert_eq!(
        message_count_where(
            again.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0
    );
    let again_events = expired_events_in(&events.events());
    assert_eq!(again_events.len(), 1);
    let mut ids = again_events[0].message_ids.clone();
    ids.sort();
    assert_eq!(
        ids,
        vec![
            "nl-cs-after-change".to_owned(),
            "nl-cs-after-zero-again".to_owned()
        ]
    );
}

#[tokio::test]
async fn cold_start_next_login_abort_fails_closed_and_preserves_b1() {
    let harness = harness("nl-coldstart-abort-b1", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    // One row is already wall-clock expired: B1 commits and emits it before the
    // NextLogin cleanup starts.
    insert_nl_message(
        &db,
        "nl-b1-expired",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    set_expire_at(&db, "nl-b1-expired", 1);
    for index in 0..201i64 {
        insert_nl_message(
            &db,
            &format!("nl-cs-abort-{index}"),
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            index + 2,
            1,
            None,
            None,
            true,
        );
    }
    set_message_expiry(&harness, Some(0));
    db.close();
    let gate = Arc::clone(&harness.gate);
    let seen = Arc::new(AtomicU64::new(0));
    let hook_seen = Arc::clone(&seen);
    let hooked = HookedCollector::new(move |event| {
        if matches!(event, MessagingEvent::MessagesExpired(_)) {
            // Event 1 is B1; event 2 is the first committed NextLogin batch.
            if hook_seen.fetch_add(1, Ordering::SeqCst) == 1 {
                let lease = gate.maintenance_lease().expect("lease between batches");
                lease.bump_epoch();
                drop(lease);
            }
        }
    });
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    let error = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&hooked) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .err()
    .expect("epoch move between NextLogin batches fails closed");
    assert_eq!(error.code, ErrorCode::VaultLocked);
    let events = expired_events_in(&hooked.events());
    assert_eq!(
        events.len(),
        2,
        "B1 event and the first NextLogin batch event each emitted once"
    );
    assert_eq!(events[0].message_ids, vec!["nl-b1-expired".to_owned()]);
    assert_eq!(events[1].message_ids.len(), 200);
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let deleted: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("deleted");
    let remaining: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )
        .expect("remaining");
    drop(raw);
    assert_eq!(
        deleted, 201,
        "B1 batch + first NextLogin batch stay tombstoned"
    );
    assert_eq!(remaining, 1, "the uncommitted batch is preserved");
    assert!(
        store.has_token(),
        "epoch abort does not clear the credential"
    );

    // Retry (the shell keeps the login boundary): only the remaining row is
    // cleared, and already-committed rows are never emitted again.
    let events = Collector::new();
    let retry = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("retry clears the remainder");
    assert_eq!(
        message_count_where(
            retry.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0
    );
    let retry_events = expired_events_in(&events.events());
    assert_eq!(retry_events.len(), 1);
    assert_eq!(
        retry_events[0].message_ids,
        vec!["nl-cs-abort-200".to_owned()]
    );
}

#[test]
fn cold_start_lock_hook_after_snapshot_before_first_batch() {
    let harness = harness("nl-coldstart-lock-race", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    for index in 0..3i64 {
        insert_nl_message(
            &db,
            &format!("nl-cs-lock-{index}"),
            &peer,
            rows::DIRECTION_IN,
            1,
            "delivered",
            index + 1,
            1,
            None,
            None,
            true,
        );
    }
    set_message_expiry(&harness, Some(0));
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    let vault = Arc::clone(&harness.vault);
    super::arm_next_login_after_snapshot_hook(move || {
        vault.lock().expect("lock after snapshot");
    });
    let events = Collector::new();
    let error = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .err()
    .expect("lock after snapshot aborts the cold-start cleanup");
    assert_eq!(error.code, ErrorCode::VaultLocked);
    assert!(!harness.vault.is_unlocked(), "vault stays locked");
    assert!(
        expired_events_in(&events.events()).is_empty(),
        "lock before the first batch emits no NextLogin event"
    );
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let alive: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )
        .expect("alive");
    let deleted: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("deleted");
    drop(raw);
    assert_eq!((alive, deleted), (3, 0), "no row was tombstoned");

    harness.vault.unlock(PASSWORD).expect("unlock");
    let resume_events = Collector::new();
    let resumed = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::Resume,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&resume_events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("Resume after unlock opens with the closed DB replaced");
    assert!(resumed.db().is_open());
    assert_eq!(
        message_count_where(
            resumed.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        3,
        "Resume never clears the preserved rows"
    );
    assert!(expired_events_in(&resume_events.events()).is_empty());
}

#[test]
fn cold_start_locked_vault_with_valid_credential_returns_vault_locked() {
    let harness = harness("nl-coldstart-vault-locked", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-locked-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-locked-2",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    harness.vault.lock().expect("lock vault before open_ready");
    let events = Collector::new();
    let error = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .err()
    .expect("locked vault refuses the build");
    assert_eq!(error.code, ErrorCode::VaultLocked);
    assert!(expired_events_in(&events.events()).is_empty());
    assert!(auth_request_urls(&harness.mock).is_empty());
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let alive: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )
        .expect("alive");
    drop(raw);
    assert_eq!(alive, 2, "a locked vault never cleans messages");
}

#[tokio::test]
async fn cold_start_cleanup_then_explicit_session_login_no_duplicate() {
    let harness = harness("nl-coldstart-then-login", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-dup-1",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-dup-2",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.close();
    let store = Arc::new(FlakyTokenStore::new());
    store.store_raw(&valid_own_credential(&harness));
    let events = Collector::new();
    let service = open_boundary_service_with_tokens(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
        Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
    )
    .expect("cold start clears");
    assert_eq!(expired_events_in(&events.events()).len(), 1);
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0
    );

    // An explicit verified login afterwards re-runs the deferred cleanup loop,
    // which is a no-op while no live rows exist: no duplicate event.
    harness
        .vault
        .network_enable()
        .expect("enable network for login");
    login_service(&harness, &service).await;
    assert!(service.session_status().expect("status").logged_in);
    assert_eq!(
        expired_events_in(&events.events()).len(),
        1,
        "an empty deferred cleanup emits no duplicate event"
    );

    // Existing deferred semantics: a row inserted by direct API after the
    // open-time cleanup is cleared by the next explicit verified login.
    insert_nl_message(
        service.db(),
        "nl-after-open",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        3,
        1,
        None,
        None,
        true,
    );
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        1
    );
    login_service(&harness, &service).await;
    assert_eq!(
        message_count_where(
            service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NULL"
        ),
        0,
        "explicit session_login keeps its existing deferred cleanup behavior"
    );
    let all_events = expired_events_in(&events.events());
    assert_eq!(all_events.len(), 2);
    assert_eq!(all_events[1].message_ids, vec!["nl-after-open".to_owned()]);
}

fn nl_media_fixture(harness: &Harness, id: &str, media_id: &str) -> (PathBuf, PathBuf) {
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        id,
        &peer,
        rows::DIRECTION_IN,
        2,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    let relative = format!("recv/{media_id}.ct");
    insert_nl_media(
        &db,
        id,
        media_id,
        &peer,
        rows::DIRECTION_IN,
        Some(&relative),
    );
    let ciphertext = harness._dir.path().join("media-objects").join(&relative);
    std::fs::create_dir_all(ciphertext.parent().expect("parent")).expect("media dir");
    std::fs::write(&ciphertext, b"ciphertext").expect("ciphertext");
    let temp_dir = harness._dir.path().join("media-tmp/kernel");
    std::fs::create_dir_all(&temp_dir).expect("temp dir");
    let temp = temp_dir.join(format!("{id}.view"));
    std::fs::write(&temp, b"plaintext").expect("temp view");
    {
        let mut handles = harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        handles.insert(media_id.to_owned(), temp.clone());
    }
    (ciphertext, temp)
}

fn register_nl_residual_handle(harness: &Harness, media_id: &str, name: &str) -> PathBuf {
    let temp_dir = harness._dir.path().join("media-tmp/kernel");
    std::fs::create_dir_all(&temp_dir).expect("temp dir");
    let temp = temp_dir.join(name);
    std::fs::write(&temp, b"residual plaintext").expect("residual temp");
    harness
        .service
        .media_handles
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(media_id.to_owned(), temp.clone());
    temp
}

#[test]
fn next_login_phase_a_commits_without_file_io_and_detaches_handles() {
    let harness = harness("nl-phase-a-no-file-io", false);
    let (ciphertext, temp) = nl_media_fixture(&harness, "nl-phase-a", "nl-pa-media");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let mut watermark = None;
    let batch = harness
        .service
        .run_boundary_phase_a(&mut watermark)
        .expect("phase a");
    assert_eq!(batch.message_ids, vec!["nl-phase-a".to_owned()]);
    assert_eq!(batch.media_ids, vec!["nl-pa-media".to_owned()]);
    assert_eq!(watermark, Some(1));
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty(),
        "phase A detaches the handle in memory"
    );
    assert!(temp.is_file(), "phase A performs no temp deletion");
    assert!(
        ciphertext.is_file(),
        "phase A performs no ciphertext deletion"
    );
    assert_eq!(
        message_count_where(
            harness.service.db(),
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        1
    );
    assert_eq!(
        message_count_where(harness.service.db(), "SELECT count(*) FROM media_objects"),
        0
    );
    assert!(expired_events(&harness).is_empty(), "phase A never emits");
    drop(lease);
}

#[test]
fn next_login_phase_b_entry_epoch_failure_emits_once_and_cleans_temp_and_residual_handles() {
    let harness = harness("nl-phase-b-entry-epoch", false);
    let (ciphertext, temp) = nl_media_fixture(&harness, "nl-pb-epoch", "nl-pbe-media");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let mut watermark = None;
    let batch = harness
        .service
        .run_boundary_phase_a(&mut watermark)
        .expect("phase a");
    drop(lease);
    let residual = register_nl_residual_handle(&harness, "nl-pbe-media", "residual.view");
    let lease = harness.gate.maintenance_lease().expect("lease");
    lease.bump_epoch();
    drop(lease);
    harness.service.finish_boundary_batch(batch);
    let events = expired_events(&harness);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids, vec!["nl-pb-epoch".to_owned()]);
    assert!(!temp.exists() && !residual.exists());
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    );
    assert!(
        ciphertext.is_file(),
        "entry epoch failure keeps ciphertext like B1"
    );
}

#[test]
fn next_login_phase_b_gate_read_failure_emits_once_and_removes_temp() {
    let harness = harness("nl-phase-b-gate-fail", false);
    let (ciphertext, temp) = nl_media_fixture(&harness, "nl-pb-gate", "nl-pbg-media");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let mut watermark = None;
    let batch = harness
        .service
        .run_boundary_phase_a(&mut watermark)
        .expect("phase a");
    drop(lease);
    harness.gate.set_erase_latched();
    harness.service.finish_boundary_batch(batch);
    harness.gate.clear_erase_latched();
    let events = expired_events(&harness);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids, vec!["nl-pb-gate".to_owned()]);
    assert!(!temp.exists());
    assert!(ciphertext.is_file());
}

#[test]
fn next_login_phase_b_verify_failure_emits_once_and_removes_temp() {
    let harness = harness("nl-phase-b-verify-fail", false);
    let (ciphertext, temp) = nl_media_fixture(&harness, "nl-pb-verify", "nl-pbv-media");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let mut watermark = None;
    let batch = harness
        .service
        .run_boundary_phase_a(&mut watermark)
        .expect("phase a");
    drop(lease);
    harness.service.db().close();
    harness.service.finish_boundary_batch(batch);
    let events = expired_events(&harness);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids, vec!["nl-pb-verify".to_owned()]);
    assert!(!temp.exists());
    assert!(ciphertext.is_file());
}

#[test]
fn next_login_phase_b_success_rechecks_residual_handles_and_emits_after_end_epoch_move() {
    let harness = harness("nl-phase-b-end-epoch", false);
    let (ciphertext, temp) = nl_media_fixture(&harness, "nl-pb-end", "nl-pbe2-media");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let mut watermark = None;
    let batch = harness
        .service
        .run_boundary_phase_a(&mut watermark)
        .expect("phase a");
    drop(lease);
    let residual = register_nl_residual_handle(&harness, "nl-pbe2-media", "residual-end.view");
    let gate = Arc::clone(&harness.gate);
    harness.service.finish_boundary_batch_with(batch, move || {
        let lease = gate.maintenance_lease().expect("lease after cleanup");
        lease.bump_epoch();
        drop(lease);
    });
    let events = expired_events(&harness);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids, vec!["nl-pb-end".to_owned()]);
    assert!(!temp.exists() && !residual.exists());
    assert!(
        !ciphertext.exists(),
        "successful Phase B removes ciphertext"
    );
    assert!(
        harness
            .service
            .media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    );
}

#[test]
fn next_login_phase_b_cancel_still_cleans_and_emits_once() {
    let harness = harness("nl-phase-b-cancel", false);
    let (ciphertext, temp) = nl_media_fixture(&harness, "nl-pb-cancel", "nl-pbc-media");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let mut watermark = None;
    let batch = harness
        .service
        .run_boundary_phase_a(&mut watermark)
        .expect("phase a");
    drop(lease);
    harness.service.expiry_cancel.cancel();
    harness.service.finish_boundary_batch(batch);
    let events = expired_events(&harness);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids, vec!["nl-pb-cancel".to_owned()]);
    assert!(!temp.exists());
    assert!(!ciphertext.exists());
}

#[test]
fn next_login_phase_a_failure_fails_closed_without_event() {
    let harness = harness("nl-phase-a-fail", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-pa-fail",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.with_connection(|connection| {
        connection.execute_batch("PRAGMA query_only = ON")?;
        Ok(())
    })
    .expect("query only");
    let error = harness
        .service
        .run_login_boundary_cleanup()
        .expect_err("phase A failure must fail closed");
    assert_eq!(error.code, ErrorCode::Internal);
    assert!(!harness.service.db().is_open());
    assert!(expired_events(&harness).is_empty());
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let deleted: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("deleted");
    assert_eq!(deleted, 0);
}

#[tokio::test]
async fn post_login_cleanup_phase_a_failure_keeps_verified_login_and_open_db() {
    let harness = harness("nl-post-login-a-fail", true);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-post-login-a-fail",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    db.with_connection(|connection| {
        connection.execute_batch(
            "CREATE TRIGGER nl_abort_phase_a BEFORE UPDATE ON messages \
             BEGIN SELECT RAISE(ABORT, 'phase-a-fail'); END;",
        )?;
        Ok(())
    })
    .expect("abort trigger");
    login(&harness).await;
    assert!(
        harness.service.session_status().expect("status").logged_in,
        "post-login cleanup failure must not roll back the verified login"
    );
    assert!(
        harness.service.db().is_open(),
        "post-login cleanup failure must not close the live DB"
    );
    assert!(
        harness.service.tokens().load().expect("load").is_some(),
        "credentials written before cleanup stay persisted"
    );
    assert!(expired_events(&harness).is_empty());
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let deleted: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("deleted");
    assert_eq!(deleted, 0, "failed Phase A leaves no tombstone committed");
}

#[test]
fn next_login_epoch_move_before_cleanup_fails_closed_without_event() {
    let harness = harness("nl-epoch-before", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-epoch-before",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    set_message_expiry(&harness, Some(0));
    let lease = harness.gate.maintenance_lease().expect("lease");
    lease.bump_epoch();
    drop(lease);
    let error = harness
        .service
        .run_login_boundary_cleanup()
        .expect_err("epoch move must fail closed");
    assert_eq!(error.code, ErrorCode::VaultLocked);
    assert!(!harness.service.db().is_open());
    assert!(expired_events(&harness).is_empty());
    let raw = rusqlite::Connection::open(harness._dir.path().join("messages.db")).expect("raw db");
    let deleted: i64 = raw
        .query_row(
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("deleted");
    assert_eq!(deleted, 0);
}

#[test]
fn next_login_event_is_emitted_without_leaving_any_lock_held() {
    let harness = harness("nl-event-lock-free", false);
    let (_, _temp) = nl_media_fixture(&harness, "nl-lock-free", "nl-lf-media");
    set_message_expiry(&harness, Some(0));
    let gate = Arc::clone(&harness.gate);
    let media_ops = Arc::clone(&harness.service.media_ops);
    let lease_free = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let media_free = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hook_lease = Arc::clone(&lease_free);
    let hook_media = Arc::clone(&media_free);
    let hooked = HookedCollector::new(move |event| {
        if matches!(event, MessagingEvent::MessagesExpired(_)) {
            if let Ok(lease) = gate.maintenance_lease() {
                drop(lease);
                hook_lease.store(true, Ordering::SeqCst);
            }
            if let Ok(guard) = media_ops.try_lock() {
                drop(guard);
                hook_media.store(true, Ordering::SeqCst);
            }
        }
    });
    *harness
        .service
        .events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Arc::clone(&hooked) as Arc<dyn MessagingEventSink>;
    harness
        .service
        .run_login_boundary_cleanup()
        .expect("cleanup");
    assert!(
        lease_free.load(Ordering::SeqCst),
        "no lease/read guard held"
    );
    assert!(media_free.load(Ordering::SeqCst), "media_ops released");
    assert_eq!(expired_events_in(&hooked.events()).len(), 1);
}

#[tokio::test]
async fn resume_with_zero_setting_keeps_live_rows_and_runs_b1_wall_clock_cleanup() {
    let harness = harness("nl-resume-zero", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-resume-live",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-resume-expired",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    db.with_connection(|connection| {
        connection.execute(
            "UPDATE messages SET exp_secs = 86400, expire_at = 1 WHERE id = 'nl-resume-expired'",
            [],
        )?;
        Ok(())
    })
    .expect("expire row");
    set_message_expiry(&harness, Some(0));
    db.close();
    let events = Collector::new();
    let service = open_boundary_service(
        &harness,
        LoginBoundary::Resume,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("resume service");
    let (live_deleted, expired_deleted): (Option<i64>, Option<i64>) = service
        .db()
        .with_connection(|connection| {
            let live = connection.query_row(
                "SELECT deleted_at FROM messages WHERE id = 'nl-resume-live'",
                [],
                |row| row.get(0),
            )?;
            let expired = connection.query_row(
                "SELECT deleted_at FROM messages WHERE id = 'nl-resume-expired'",
                [],
                |row| row.get(0),
            )?;
            Ok((live, expired))
        })
        .expect("rows");
    assert_eq!(
        live_deleted, None,
        "Resume never runs the NextLogin full clear"
    );
    assert!(
        expired_deleted.is_some(),
        "B1 wall-clock cleanup still runs"
    );
    let emitted = expired_events_in(&events.events());
    assert_eq!(emitted.len(), 1);
    assert_eq!(emitted[0].message_ids, vec!["nl-resume-expired".to_owned()]);
}

#[tokio::test]
async fn new_login_with_nonzero_setting_only_runs_b1_wall_clock_cleanup() {
    let harness = harness("nl-newlogin-nonzero", false);
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-nonzero-live",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-nonzero-expired",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    db.with_connection(|connection| {
        connection.execute(
            "UPDATE messages SET exp_secs = 86400, expire_at = 1 WHERE id = 'nl-nonzero-expired'",
            [],
        )?;
        Ok(())
    })
    .expect("expire row");
    set_message_expiry(&harness, Some(86_400));
    db.close();
    let events = Collector::new();
    let service = open_boundary_service(
        &harness,
        LoginBoundary::NewLogin,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
        None,
    )
    .expect("new login non-zero");
    let (live_deleted, expired_deleted): (Option<i64>, Option<i64>) = service
        .db()
        .with_connection(|connection| {
            let live = connection.query_row(
                "SELECT deleted_at FROM messages WHERE id = 'nl-nonzero-live'",
                [],
                |row| row.get(0),
            )?;
            let expired = connection.query_row(
                "SELECT deleted_at FROM messages WHERE id = 'nl-nonzero-expired'",
                [],
                |row| row.get(0),
            )?;
            Ok((live, expired))
        })
        .expect("rows");
    assert_eq!(live_deleted, None);
    assert!(expired_deleted.is_some());
    let emitted = expired_events_in(&events.events());
    assert_eq!(emitted.len(), 1);
    assert_eq!(
        emitted[0].message_ids,
        vec!["nl-nonzero-expired".to_owned()]
    );
}

#[test]
fn next_login_cleanup_is_clock_independent() {
    let clock = ManualClock::new(0);
    let harness = harness_with_clock(
        "nl-clock-independent",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (_, peer) = peer();
    let db = Arc::clone(harness.service.db());
    insert_nl_message(
        &db,
        "nl-clock-future",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        1,
        1,
        None,
        None,
        true,
    );
    insert_nl_message(
        &db,
        "nl-clock-none",
        &peer,
        rows::DIRECTION_IN,
        1,
        "delivered",
        2,
        1,
        None,
        None,
        true,
    );
    db.with_connection(|connection| {
        connection.execute(
            "UPDATE messages SET exp_secs = 86400, expire_at = 4000000000000 \
             WHERE id = 'nl-clock-future'",
            [],
        )?;
        Ok(())
    })
    .expect("future expiry");
    set_message_expiry(&harness, Some(0));
    clock.set(0);
    harness
        .service
        .run_login_boundary_cleanup()
        .expect("clock-independent cleanup");
    assert_eq!(
        message_count_where(
            &db,
            "SELECT count(*) FROM messages WHERE deleted_at IS NOT NULL"
        ),
        2,
        "NextLogin clears rows regardless of clock or expire_at"
    );
}

#[tokio::test]
async fn send_zero_three_day_snapshots_and_retry_keep_original_expiry() {
    let harness = harness("nl-send-expiry", true);
    login(&harness).await;
    let (_, peer_address) = peer();

    set_message_expiry(&harness, Some(259_200));
    harness.mock.push_fn(accepted(5));
    let three_day = harness
        .service
        .message_send(send_request(&peer_address, "c-3d", "three days"))
        .await
        .expect("send 3d");
    let sent_at = three_day.sent_at.expect("sent_at");
    let row = expiry_row(&harness, &three_day.id);
    assert_eq!(row.0, Some(259_200));
    assert_eq!(row.2, Some((sent_at + 259_200_000) as i64));
    assert_eq!(row.5, 0);
    let wire = harness.mock.requests().last().expect("wire").clone();
    assert_eq!(open_text_inner(&harness, &wire).exp, Some(259_200));

    set_message_expiry(&harness, Some(0));
    harness.mock.push_fn(accepted(6));
    let next_login = harness
        .service
        .message_send(send_request(&peer_address, "c-0", "next login"))
        .await
        .expect("send 0");
    let row = expiry_row(&harness, &next_login.id);
    assert_eq!(row.0, None, "setting 0 never writes exp_secs");
    assert_eq!(row.2, None, "setting 0 never writes expire_at");
    assert_eq!(row.4, 1);
    let wire = harness.mock.requests().last().expect("wire").clone();
    assert_eq!(open_text_inner(&harness, &wire).exp, None);

    // Retry under setting 0 keeps no exp and preserves sent_at.
    harness.mock.push_error(unanswered_timeout());
    let error = harness
        .service
        .message_send(send_request(&peer_address, "c-0-retry", "retry zero"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    let zero_id: String = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT id FROM messages WHERE client_id = 'c-0-retry'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("zero row id");
    let before = expiry_row(&harness, &zero_id);
    let sent_before: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT sent_at FROM messages WHERE id = ?1",
                [&zero_id],
                |row| row.get(0),
            )?)
        })
        .expect("sent_at");
    set_message_expiry(&harness, Some(259_200));
    harness.mock.push_fn(accepted(7));
    harness
        .service
        .message_retry(MessageRetryRequest {
            id: zero_id.clone(),
        })
        .await
        .expect("retry zero");
    let wire = harness.mock.requests().last().expect("wire").clone();
    assert_eq!(open_text_inner(&harness, &wire).exp, None);
    let after = expiry_row(&harness, &zero_id);
    assert_eq!((after.0, after.2), (None, None));
    assert_eq!(before.0, None);
    let sent_after: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT sent_at FROM messages WHERE id = ?1",
                [&zero_id],
                |row| row.get(0),
            )?)
        })
        .expect("sent_at after");
    assert_eq!(sent_after, sent_before);

    // Retry after the setting switches to 0 keeps the original 3-day exp.
    set_message_expiry(&harness, Some(259_200));
    harness.mock.push_error(unanswered_timeout());
    let error = harness
        .service
        .message_send(send_request(&peer_address, "c-3d-retry", "retry three"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    let three_id: String = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT id FROM messages WHERE client_id = 'c-3d-retry'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("three row id");
    let before = expiry_row(&harness, &three_id);
    let sent_before: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT sent_at FROM messages WHERE id = ?1",
                [&three_id],
                |row| row.get(0),
            )?)
        })
        .expect("sent_at");
    set_message_expiry(&harness, Some(0));
    harness.mock.push_fn(accepted(8));
    harness
        .service
        .message_retry(MessageRetryRequest {
            id: three_id.clone(),
        })
        .await
        .expect("retry three");
    let wire = harness.mock.requests().last().expect("wire").clone();
    assert_eq!(open_text_inner(&harness, &wire).exp, Some(259_200));
    let after = expiry_row(&harness, &three_id);
    assert_eq!(after.0, Some(259_200));
    assert_eq!(after.2, before.2);
    let sent_after: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT sent_at FROM messages WHERE id = ?1",
                [&three_id],
                |row| row.get(0),
            )?)
        })
        .expect("sent_at after");
    assert_eq!(sent_after, sent_before);
}

#[tokio::test]
async fn inbound_three_day_expiry_full_chain_and_truncation() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock(
        "nl-inbound-3d",
        false,
        Arc::clone(&clock) as Arc<dyn super::clock::Clock>,
    );
    let (peer_key, peer_address) = peer();
    let bytes = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xD1; 16],
        1_000,
        "three day",
        Some(259_200),
    );
    let applied = harness
        .service
        .apply_inbound(&bytes, 5)
        .expect("apply")
        .expect("inserted");
    let row = expiry_row(&harness, &applied.message_id);
    assert_eq!(row.0, Some(259_200));
    assert_eq!(row.1, None);
    assert_eq!(row.2, None);
    assert_eq!(row.4, 1);
    assert_eq!(row.5, 1);
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    assert_eq!(
        harness
            .service
            .message_list(MessageListRequest {
                address: peer_address.clone(),
                before_seq: None,
                limit: 10,
            })
            .expect("list")
            .messages
            .len(),
        1
    );
    assert_eq!(expiry_row(&harness, &applied.message_id), row);
    clock.advance(5_000);
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("mark read");
    let anchored = expiry_row(&harness, &applied.message_id);
    assert_eq!(anchored.1, Some(1_700_000_005_000));
    assert_eq!(
        anchored.2,
        Some(1_700_000_005_000 + 259_200_000),
        "first read anchors now + 3 days"
    );
    clock.advance(10_000);
    harness
        .service
        .conversation_mark_read(&peer_address)
        .expect("repeat mark read");
    assert_eq!(expiry_row(&harness, &applied.message_id), anchored);
    clock.set(1_700_000_005_000 + 259_200_000);
    assert!(harness.service.expiry_cleanup_batch_for_test());
    let expired = expiry_row(&harness, &applied.message_id);
    assert!(expired.3.is_some());
    assert!(expired.6.is_none() && expired.7.is_none());
    assert_eq!(expired_events(&harness).len(), 1);
    assert_eq!(
        expired_events(&harness)[0].message_ids,
        vec![applied.message_id]
    );

    // The outbound builder never emits 604801; craft an inbound frame that
    // carries it so the inbound clamp (1..=604800) is exercised end to end.
    let mut inner = envelope::text_inner_with_exp("clamped", None, Some(604_800));
    let exp_marker = [0x1a, 0x00, 0x09, 0x3a, 0x80];
    let position = inner
        .windows(exp_marker.len())
        .position(|window| window == exp_marker)
        .expect("exp CBOR bytes");
    inner[position + 4] = 0x81;
    let truncated = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        [0xD2; 16],
        envelope::KIND_TEXT,
        &inner,
    );
    let clamped = harness
        .service
        .apply_inbound(&truncated, 6)
        .expect("apply")
        .expect("inserted");
    let row = expiry_row(&harness, &clamped.message_id);
    assert_eq!(row.0, Some(604_800));
    assert_eq!(row.2, None);
    assert_eq!(row.4, 1);

    // An undecryptable placeholder never anchors or gains an expiry from bytes
    // it could not authenticate.
    let poison = inbound_text_with_exp(
        &harness,
        &peer_key,
        &peer_address,
        [0xD3; 16],
        1_000,
        "poison with exp",
        Some(259_200),
    );
    let mut envelope = envelope::decode(&poison).expect("decode");
    envelope.ct[0] ^= 0x01;
    let tampered = envelope::encode(&envelope);
    let id = http::base64url_encode(&[0xD3; 16]);
    harness
        .service
        .apply_inbound_classified(&tampered, 7)
        .expect("terminal frame handled")
        .expect("placeholder inserted");
    assert_eq!(
        placeholder_of(&harness, &id).as_deref(),
        Some("undecryptable")
    );
    let placeholder_row = expiry_row(&harness, &id);
    assert_eq!(placeholder_row.0, None);
    assert_eq!(placeholder_row.2, None);
    assert_eq!(placeholder_row.5, 0);
}

#[tokio::test]
async fn media_filename_round_trip_sanitizes_send_and_tolerates_bad_inbound() {
    let harness = harness("nl-media-filename", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();

    harness.mock.push_fn(upload_accepted_for("media-1"));
    harness
        .service
        .media_upload(media_upload_request(&peer_address))
        .await
        .expect("upload 1");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    harness.mock.push_fn(accepted(7));
    let first = harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address.clone(),
            client_id: "nl-fn-1".into(),
            kind: MessageKind::Media,
            text: Some("caption".into()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-1".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-1".into(),
                preview_media_id: None,
                filename: Some("folder/sub/My Photo\x1f.jpg".into()),
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: None,
        })
        .await
        .expect("send named media");
    let wire = harness.mock.requests().last().expect("wire").clone();
    let parsed = open_text_inner(&harness, &wire);
    let envelope::InnerPayload::Media(media) = parsed.payload else {
        panic!("media inner");
    };
    assert_eq!(
        media.attachments[0].filename.as_deref(),
        Some("My Photo.jpg")
    );
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 20,
        })
        .expect("list");
    let attachment = listed.messages[0]
        .attachments
        .as_ref()
        .expect("attachments")[0]
        .clone();
    assert_eq!(attachment.filename.as_deref(), Some("My Photo.jpg"));
    let debug = format!("{attachment:?}");
    assert!(!debug.contains("My Photo"));
    assert!(debug.contains("<redacted>"));
    assert_eq!(listed.messages[0].id, first.id);

    // Invalid overlong outbound filename is omitted, never rejects the send.
    let mut upload2 = media_upload_request(&peer_address);
    upload2.task_id = "task-2".into();
    upload2.upload_id = "upload-2".into();
    upload2.message_id = "placeholder-2".into();
    upload2.attachment_id = "att-2".into();
    harness.mock.push_fn(upload_accepted_for("media-2"));
    harness
        .service
        .media_upload(upload2)
        .await
        .expect("upload 2");
    let too_long = "a".repeat(256);
    harness.mock.push_fn(accepted(8));
    harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address.clone(),
            client_id: "nl-fn-2".into(),
            kind: MessageKind::Media,
            text: None,
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-2".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-2".into(),
                preview_media_id: None,
                filename: Some(too_long),
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: None,
        })
        .await
        .expect("overlong filename omitted, not rejected");
    let wire = harness.mock.requests().last().expect("wire").clone();
    let parsed = open_text_inner(&harness, &wire);
    let envelope::InnerPayload::Media(media) = parsed.payload else {
        panic!("media inner");
    };
    assert_eq!(media.attachments[0].filename, None);
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 20,
        })
        .expect("list");
    let second = listed
        .messages
        .iter()
        .find(|message| message.id != first.id)
        .expect("second message");
    assert_eq!(second.attachments.as_ref().expect("att")[0].filename, None);

    // Inbound valid filename lands on MessageAttachment.
    let build_inbound_media = |media_id: &str, filename: Option<&str>, corrupt_utf8: bool| {
        let key = [0x44u8; 32];
        let sealed = keel_core::media_stream::encrypt(&key, &[9u8; 5], |_, _| {}).expect("encrypt");
        let attachment = envelope::InnerAttachment {
            attachment_id: format!("att-{media_id}"),
            variant: 0,
            media_id: media_id.into(),
            content_key: key,
            header: sealed.header.to_vec(),
            ciphertext_size: sealed.ciphertext.len() as u64,
            plaintext_sha256: Some(sealed.plaintext_sha256),
            mime: "image/jpeg".into(),
            width: None,
            height: None,
            duration_ms: None,
            filename: filename.map(str::to_owned),
            chunk_bytes: sealed.chunk_bytes,
            chunks: sealed.chunks,
        };
        let mut inner = envelope::media_inner(
            envelope::INNER_IMAGE,
            None,
            std::slice::from_ref(&attachment),
        )
        .to_vec();
        if corrupt_utf8 {
            let needle = b"abcdefghi";
            let position = inner
                .windows(needle.len())
                .position(|window| window == needle)
                .expect("fn bytes");
            inner[position..position + needle.len()]
                .copy_from_slice(&[0xff, 0xfe, 0xfd, 0xfc, 0xfb, 0xfa, 0xf9, 0xf8, 0xf7]);
        }
        inner
    };
    let valid_inner = build_inbound_media("media-in-fn", Some("photo.png"), false);
    let frame = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        [0xA1; 16],
        envelope::KIND_MEDIA,
        &valid_inner,
    );
    harness
        .service
        .apply_inbound(&frame, 9)
        .expect("apply valid fn")
        .expect("inserted");
    let bad_inner = build_inbound_media("media-in-bad", Some("abcdefghi"), true);
    let frame = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        [0xA2; 16],
        envelope::KIND_MEDIA,
        &bad_inner,
    );
    harness
        .service
        .apply_inbound(&frame, 10)
        .expect("invalid UTF-8 fn must not reject the frame")
        .expect("inserted");
    assert_eq!(
        placeholder_of(&harness, &http::base64url_encode(&[0xA2; 16])),
        None,
        "invalid fn never lands a placeholder"
    );
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 20,
        })
        .expect("list");
    let valid = listed
        .messages
        .iter()
        .find_map(|message| {
            message.attachments.as_ref().and_then(|attachments| {
                attachments
                    .iter()
                    .find(|attachment| attachment.media_id == "media-in-fn")
            })
        })
        .expect("valid inbound attachment");
    assert_eq!(valid.filename.as_deref(), Some("photo.png"));
    let bad = listed
        .messages
        .iter()
        .find_map(|message| {
            message.attachments.as_ref().and_then(|attachments| {
                attachments
                    .iter()
                    .find(|attachment| attachment.media_id == "media-in-bad")
            })
        })
        .expect("bad-fn inbound attachment");
    assert_eq!(bad.filename, None);
}

#[tokio::test]
async fn next_login_tombstones_block_replay_receipts_and_preserve_requests() {
    let harness = harness("nl-tombstone-interactions", true);
    login(&harness).await;
    let (_peer_key, peer_address) = peer();
    let profile = envelope::ProfileFields {
        nickname: Some("OldNick".into()),
        avatar_id: Some(3),
    };
    let inbound_frame = inbound_text_with_profile(
        &harness,
        [0xB1; 16],
        1_700_000_000_000,
        "secret",
        Some(&profile),
    );
    let inbound = harness
        .service
        .apply_inbound(&inbound_frame, 5)
        .expect("apply inbound")
        .expect("inserted");
    let (media_frame, _ciphertext) = inbound_media_object(&harness);
    let media_applied = harness
        .service
        .apply_inbound(&media_frame, 6)
        .expect("apply media")
        .expect("inserted");
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    harness.mock.push_fn(accepted(7));
    let outbound = harness
        .service
        .message_send(send_request(&peer_address, "nl-tomb-out", "out"))
        .await
        .expect("send outbound");

    let (peer2_key, peer2_address) = peer_with([0x66; 16]);
    let peer2_inner = envelope::text_inner("request body");
    let peer2_frame = seal_with_inner(
        &harness,
        &peer2_key,
        &peer2_address,
        [0xB4; 16],
        envelope::KIND_TEXT,
        &peer2_inner,
    );
    let peer2_applied = harness
        .service
        .apply_inbound(&peer2_frame, 8)
        .expect("apply request")
        .expect("inserted");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO peer_profiles (peer, nickname, avatar_id, updated_at) VALUES (?1, 'Ree', 8, 1) \
                 ON CONFLICT(peer) DO UPDATE SET nickname = 'Ree', avatar_id = 8, updated_at = 1",
                [&peer2_address],
            )?;
            Ok(())
        })
        .expect("seed request profile");

    set_message_expiry(&harness, Some(0));
    let events_before = harness.events.events().len();
    harness
        .service
        .run_login_boundary_cleanup()
        .expect("cleanup");
    let events_after_cleanup = harness.events.events().len();
    let expired = expired_events(&harness);
    assert_eq!(expired.len(), 1);
    let mut ids = expired[0].message_ids.clone();
    ids.sort();
    let mut expected = [
        inbound.message_id.clone(),
        media_applied.message_id.clone(),
        outbound.id.clone(),
        peer2_applied.message_id.clone(),
    ]
    .to_vec();
    expected.sort();
    assert_eq!(ids, expected);
    assert_eq!(expired[0].media_ids, vec!["media-in".to_owned()]);

    // A replay of a tombstoned frame is consumed without resurrecting content
    // or updating the peer profile, and advances the cursor.
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE peer_profiles SET nickname = 'Keep', avatar_id = NULL, updated_at = 0 \
                 WHERE peer = ?1",
                [&peer_address],
            )?;
            connection.execute(
                "UPDATE sync_state SET last_applied_seq = 0 WHERE scope = ?1",
                [rows::SCOPE_INBOUND],
            )?;
            Ok(())
        })
        .expect("prepare replay");
    assert!(
        harness
            .service
            .apply_inbound_classified(&inbound_frame, 21)
            .expect("replay consumed")
            .is_none()
    );
    let (nickname, cursor): (Option<String>, i64) = harness
        .service
        .db()
        .with_connection(|connection| {
            let nickname = connection.query_row(
                "SELECT nickname FROM peer_profiles WHERE peer = ?1",
                [&peer_address],
                |row| row.get(0),
            )?;
            let cursor = connection.query_row(
                "SELECT last_applied_seq FROM sync_state WHERE scope = ?1",
                [rows::SCOPE_INBOUND],
                |row| row.get(0),
            )?;
            Ok((nickname, cursor))
        })
        .expect("replay checks");
    assert_eq!(nickname.as_deref(), Some("Keep"));
    assert_eq!(cursor, 21);
    let (deleted_at, envelope, placeholder): (Option<i64>, Option<Vec<u8>>, Option<String>) =
        harness
            .service
            .db()
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT deleted_at, envelope, inbound_placeholder FROM messages WHERE id = ?1",
                    [&inbound.message_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?)
            })
            .expect("tombstone row");
    assert!(deleted_at.is_some() && envelope.is_none() && placeholder.is_none());

    // A tampered frame with the same id still hits the replay precheck and
    // never writes a placeholder over the tombstone.
    let mut tampered = envelope::decode(&inbound_frame).expect("decode");
    tampered.ct[0] ^= 0x01;
    let tampered_bytes = envelope::encode(&tampered);
    assert!(
        harness
            .service
            .apply_inbound_classified(&tampered_bytes, 22)
            .expect("tampered replay consumed")
            .is_none()
    );
    let (cursor, placeholder): (i64, Option<String>) = harness
        .service
        .db()
        .with_connection(|connection| {
            let cursor = connection.query_row(
                "SELECT last_applied_seq FROM sync_state WHERE scope = ?1",
                [rows::SCOPE_INBOUND],
                |row| row.get(0),
            )?;
            let placeholder = connection.query_row(
                "SELECT inbound_placeholder FROM messages WHERE id = ?1",
                [&inbound.message_id],
                |row| row.get(0),
            )?;
            Ok((cursor, placeholder))
        })
        .expect("tampered checks");
    assert_eq!(cursor, 22);
    assert_eq!(placeholder, None);

    // Tombstoned rows ignore late receipts, retry and media ack.
    assert!(
        !harness
            .service
            .apply_receipt(&outbound.id, DeliveryStatus::Delivered)
            .expect("late receipt")
    );
    let status: String = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT status FROM messages WHERE id = ?1",
                [&outbound.id],
                |row| row.get(0),
            )?)
        })
        .expect("status");
    assert_eq!(status, "sent");
    assert_eq!(
        harness
            .service
            .message_retry(MessageRetryRequest {
                id: outbound.id.clone(),
            })
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    let requests_before = harness.mock.requests().len();
    let ack = harness
        .service
        .media_ack(keel_contracts::media::MediaAckRequest {
            media_id: "media-in".into(),
        })
        .await
        .expect("late media ack");
    assert!(ack.already_acked);
    assert_eq!(ack.acked_at, None);
    assert_eq!(harness.mock.requests().len(), requests_before);
    assert_eq!(
        harness
            .service
            .confirm_media_alive_for_shell("media-in", harness.service.storage_epoch())
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(harness.events.events().len(), events_after_cleanup);
    assert!(events_after_cleanup > events_before);

    // Tombstone-only conversation stays listed with an empty shell.
    let conversations = harness.service.conversation_list().expect("conversations");
    let summary = conversations
        .conversations
        .iter()
        .find(|summary| summary.address == peer_address)
        .expect("accepted conversation remains");
    assert_eq!(summary.unread, 0);
    assert_eq!(summary.last_preview, None);
    assert_eq!(summary.last_message_at, None);
    assert_eq!(summary.last_message_status, None);
    assert!(
        conversations
            .conversations
            .iter()
            .all(|summary| summary.address != peer2_address),
        "pending request is not a conversation"
    );

    // request_list keeps server order and profile fields; the tombstoned local
    // preview goes away (UI falls back to its fixed new-request copy).
    let request_id = http::base64url_encode(&[0xB5; 16]);
    harness.mock.push(
        200,
        json!({"requests": [
            {"peer": peer2_address, "receivedAt": 10u64, "id": request_id}
        ]})
        .to_string()
        .into_bytes(),
    );
    let listed = harness.service.request_list().await.expect("request list");
    assert_eq!(listed.requests.len(), 1);
    assert_eq!(listed.requests[0].peer, peer2_address);
    assert_eq!(listed.requests[0].preview, None);
    assert_eq!(listed.requests[0].peer_nickname.as_deref(), Some("Ree"));
    assert_eq!(listed.requests[0].peer_avatar_id, 8);
    assert_eq!(harness.events.events().len(), events_after_cleanup);
}

#[test]
fn next_login_phase_b_post_verify_epoch_failure_emits_once_and_removes_temp() {
    let harness = harness("nl-phase-b-post-verify-epoch", false);
    let (ciphertext, temp) = nl_media_fixture(&harness, "nl-pb-post", "nl-pbp-media");
    let lease = harness.gate.maintenance_lease().expect("lease");
    let mut watermark = None;
    let batch = harness
        .service
        .run_boundary_phase_a(&mut watermark)
        .expect("phase a");
    drop(lease);
    // Simulate the guard-period epoch change branch; the gate invariant makes
    // an actual bump while a read guard is live impossible to schedule.
    super::FORCE_BOUNDARY_POST_VERIFY_EPOCH_FAIL.with(|flag| flag.set(true));
    harness.service.finish_boundary_batch(batch);
    let events = expired_events(&harness);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].message_ids, vec!["nl-pb-post".to_owned()]);
    assert!(
        !temp.exists(),
        "post-verify epoch failure still removes temp"
    );
    assert!(
        ciphertext.is_file(),
        "post-verify epoch failure keeps ciphertext like B1"
    );
}

// ---- block/unblock v4 kernel contract (K3-K13, K15) --------------------

#[tokio::test]
async fn blocked_send_and_retry_reuse_the_failed_row() {
    let harness = harness("blocked-send-retry", true);
    login(&harness).await;
    let (_, peer_address) = peer();

    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    assert_eq!(
        row_count(&harness),
        1,
        "one failed row for the blocked send"
    );
    let id = message_id_for(&harness, &peer_address);
    assert_eq!(row_status(&harness, &id), "failed");
    assert_eq!(row_failure_kind(&harness, &id).as_deref(), Some("blocked"));
    assert!(
        !harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::None
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::None
    );
    assert!(
        harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .is_empty()
    );

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].status, MessageStatus::Failed);
    assert_eq!(
        listed.messages[0].failure_kind,
        Some(MessageFailureKind::Blocked)
    );
    assert_eq!(
        serde_json::to_value(&listed.messages[0]).expect("json")["failureKind"],
        json!("blocked")
    );

    // NewChat scheme A: the failed outbound row stays in the conversation list
    // as a retryable undelivered request, not as accepted/pending.
    let conversations = harness
        .service
        .conversation_list()
        .expect("conversations")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].address, peer_address);
    assert_eq!(conversations[0].relation, Relation::None);
    assert_eq!(
        conversations[0].last_message_status,
        Some(MessageStatus::Failed)
    );

    // Same clientId while still blocked retries the same row, never duplicates.
    let requests_before = harness.mock.requests().len();
    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    assert_eq!(row_count(&harness), 1);
    assert_eq!(
        harness.mock.requests().len(),
        requests_before + 1,
        "blocked sends are never receipt-polled"
    );
    assert_eq!(row_failure_kind(&harness, &id).as_deref(), Some("blocked"));

    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_retry(MessageRetryRequest { id: id.clone() })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    assert_eq!(row_status(&harness, &id), "failed");
    assert_eq!(row_failure_kind(&harness, &id).as_deref(), Some("blocked"));
    assert_eq!(row_count(&harness), 1);

    // After unblocking, the same clientId succeeds in place.
    harness.mock.push_fn(accepted(9));
    let sent = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .expect("send after unblock");
    assert_eq!(sent.id, id);
    assert_eq!(sent.status, MessageStatus::Sent);
    assert_eq!(row_status(&harness, &id), "sent");
    assert_eq!(row_failure_kind(&harness, &id), None);
    assert_eq!(row_count(&harness), 1);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Requested
    );

    // Delivered rows stay a retry no-op.
    harness.mock.push(
        200,
        json!({"statuses": [{"id": id, "status": "delivered"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&id))
        .await
        .expect("receipt");
    let requests_before = harness.mock.requests().len();
    let retried = harness
        .service
        .message_retry(MessageRetryRequest { id: id.clone() })
        .await
        .expect("noop");
    assert_eq!(retried.status, MessageStatus::Delivered);
    assert_eq!(harness.mock.requests().len(), requests_before);
}

#[tokio::test]
async fn failure_kind_maps_all_states_and_omits_for_non_failed_rows() {
    let harness = harness("failure-kind-dto", true);
    login(&harness).await;

    let (_, network_peer) = peer_with([0x61; 16]);
    let network_id = network_failed_send(&harness, &network_peer, "client-net").await;
    let (_, terminal_peer) = peer_with([0x62; 16]);
    let terminal_id = terminal_failed_send(&harness, &terminal_peer, "client-term").await;
    let (_, blocked_peer) = peer_with([0x63; 16]);
    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_send(send_request(&blocked_peer, "client-blocked", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    let blocked_id = message_id_for(&harness, &blocked_peer);

    let (_, null_peer) = peer_with([0x64; 16]);
    let null_id = http::base64url_encode(&[0x64; 16]);
    let (_, stale_peer) = peer_with([0x65; 16]);
    let stale_id = http::base64url_encode(&[0x65; 16]);
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, client_id, direction, peer, kind, status, failure_kind, sent_at, created_at, local_seq) \
                 VALUES (?1, ?2, 2, ?3, 1, 'failed', NULL, 100, 100, 1)",
                rusqlite::params![null_id, null_id, null_peer],
            )?;
            connection.execute(
                "INSERT INTO messages \
                 (id, client_id, direction, peer, kind, status, failure_kind, sent_at, created_at, local_seq) \
                 VALUES (?1, ?2, 2, ?3, 1, 'delivered', 'network', 100, 100, 1)",
                rusqlite::params![stale_id, stale_id, stale_peer],
            )?;
            Ok(())
        })
        .expect("seed rows");

    let pending = harness.service.pending_receipt_ids().expect("pending");
    assert!(pending.contains(&network_id));
    assert!(!pending.contains(&terminal_id));
    assert!(!pending.contains(&blocked_id));

    let list = |address: &str| {
        harness
            .service
            .message_list(MessageListRequest {
                address: address.to_owned(),
                before_seq: None,
                limit: 10,
            })
            .expect("list")
    };

    let listed = list(&network_peer);
    assert_eq!(
        listed.messages[0].failure_kind,
        Some(MessageFailureKind::Network)
    );
    assert_eq!(
        serde_json::to_value(&listed.messages[0]).expect("json")["failureKind"],
        json!("network")
    );
    let listed = list(&terminal_peer);
    assert_eq!(
        listed.messages[0].failure_kind,
        Some(MessageFailureKind::Terminal)
    );
    assert_eq!(
        serde_json::to_value(&listed.messages[0]).expect("json")["failureKind"],
        json!("terminal")
    );
    let listed = list(&blocked_peer);
    assert_eq!(
        listed.messages[0].failure_kind,
        Some(MessageFailureKind::Blocked)
    );

    let listed = list(&null_peer);
    assert_eq!(listed.messages[0].status, MessageStatus::Failed);
    assert_eq!(listed.messages[0].failure_kind, None);
    assert!(
        serde_json::to_value(&listed.messages[0])
            .expect("json")
            .get("failureKind")
            .is_none()
    );

    let listed = list(&stale_peer);
    assert_eq!(listed.messages[0].status, MessageStatus::Delivered);
    assert_eq!(listed.messages[0].failure_kind, None);
    assert!(
        serde_json::to_value(&listed.messages[0])
            .expect("json")
            .get("failureKind")
            .is_none(),
        "non-failed rows never expose failureKind"
    );
}

#[tokio::test]
async fn peer_side_block_keeps_accepted_base_relation_and_conversation() {
    let harness = harness("peer-side-block-accepted", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-blocked", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    assert!(
        !harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Accepted,
        "a remote block never writes local_blocks or relation=blocked"
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::Accepted
    );
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(
        listed.messages[0].failure_kind,
        Some(MessageFailureKind::Blocked)
    );
    let conversations = harness
        .service
        .conversation_list()
        .expect("conversations")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].address, peer_address);
    assert_eq!(conversations[0].relation, Relation::Accepted);
}

#[tokio::test]
async fn media_gates_use_base_relation_and_local_block_precedes_cache() {
    let harness = harness("media-block-gates", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    harness.mock.push_fn(upload_accepted);
    let uploaded = harness
        .service
        .media_upload(media_upload_request(&peer_address))
        .await
        .expect("upload");
    assert_eq!(uploaded.media_id, "media-1");

    // Cached upload replay with no local block and an unsynced remote block:
    // upload may return the cached success, but message_send must hit BLOCKED.
    let requests_before = harness.mock.requests().len();
    let cached = harness
        .service
        .media_upload(media_upload_request(&peer_address))
        .await
        .expect("cached upload");
    assert_eq!(cached.media_id, "media-1");
    assert_eq!(harness.mock.requests().len(), requests_before);

    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address.clone(),
            client_id: "client-media".into(),
            kind: MessageKind::Media,
            text: Some("caption".into()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-1".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-1".into(),
                preview_media_id: None,
                filename: None,
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: None,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    let id = message_id_for(&harness, &peer_address);
    assert_eq!(row_status(&harness, &id), "failed");
    assert_eq!(row_failure_kind(&harness, &id).as_deref(), Some("blocked"));

    // Local own block is checked before the cache replay and never hits the
    // network.
    set_local_block_direct(&harness, &peer_address, 111, false);
    let requests_before = harness.mock.requests().len();
    let error = harness
        .service
        .media_upload(media_upload_request(&peer_address))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    assert_eq!(harness.mock.requests().len(), requests_before);
}

#[tokio::test]
async fn message_send_first_request_cap_reads_base_relation() {
    let harness = harness("first-request-base", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    set_local_block_direct(&harness, &peer_address, 111, false);

    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_send(send_request(
            &peer_address,
            "client-large",
            &"a".repeat(5 * 1024),
        ))
        .await
        .unwrap_err();
    assert_eq!(
        error.code,
        ErrorCode::Blocked,
        "base accepted skips the first-request 4 KiB local cap"
    );
    let id = message_id_for(&harness, &peer_address);
    assert_eq!(row_failure_kind(&harness, &id).as_deref(), Some("blocked"));
}

#[tokio::test]
async fn block_add_on_accepted_skips_sync_and_keeps_history() {
    let harness = harness("block-add-accepted", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let out_id = http::base64url_encode(&[0x71; 16]);
    let in_id = http::base64url_encode(&[0x72; 16]);
    insert_test_message_row(
        &harness,
        &out_id,
        &peer_address,
        rows::DIRECTION_OUT,
        1,
        None,
        false,
    );
    insert_test_message_row(
        &harness,
        &in_id,
        &peer_address,
        rows::DIRECTION_IN,
        2,
        None,
        false,
    );

    let requests_before = harness.mock.requests().len();
    harness
        .mock
        .push(200, json!({"blockedAt": 111u64}).to_string().into_bytes());
    let blocked = harness
        .service
        .block_add(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("block");
    assert_eq!(blocked.blocked_at, 111);
    assert_eq!(
        harness.mock.requests().len(),
        requests_before + 1,
        "accepted base needs no cleanup marker or full sync"
    );
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(!harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::Accepted
    );
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Blocked
    );
    assert_eq!(harness.service.blocked_count().expect("count"), 1);
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 2);

    let messages = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list");
    assert_eq!(messages.messages.len(), 1);
    assert_eq!(messages.messages[0].id, out_id);
    assert_eq!(messages.messages[0].direction, MessageDirection::Out);
    assert!(
        harness
            .service
            .conversation_list()
            .expect("conversations")
            .conversations
            .is_empty()
    );

    let requests_before = harness.mock.requests().len();
    let local = harness
        .service
        .block_list(BlockListRequest {
            local_only: Some(true),
        })
        .await
        .expect("local list");
    assert_eq!(local.blocks.len(), 1);
    assert_eq!(local.blocks[0].blocked_at, 111);
    assert_eq!(
        harness.mock.requests().len(),
        requests_before,
        "localOnly never touches the network"
    );
    assert!(harness.events.events().iter().any(|event| matches!(
        event,
        MessagingEvent::RelationUpdated(payload) if payload.blocked_count == 1
    )));
}

#[tokio::test]
async fn block_add_requested_keeps_content_when_full_sync_finds_accepted() {
    let harness = harness("block-add-requested-sync", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    let id = http::base64url_encode(&[0x73; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);

    let snapshot = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness
        .mock
        .push(200, json!({"blockedAt": 111u64}).to_string().into_bytes());
    harness.mock.push(200, snapshot.clone());
    harness.mock.push(
        200,
        json!({"relations": [{"peer": peer_address, "state": "accepted", "updatedAt": 1}]})
            .to_string()
            .into_bytes(),
    );
    harness.mock.push(200, snapshot);

    let blocked = harness
        .service
        .block_add(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("block");
    assert_eq!(blocked.blocked_at, 111);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(
        !harness.service.has_marker(&peer_address).expect("marker"),
        "an accepted full-sync proof clears the cleanup marker"
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::Accepted
    );
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Blocked
    );
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &peer_address),
        1
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &peer_address),
        1
    );
}

#[tokio::test]
async fn block_add_failed_resolution_keeps_marker_and_protected_content() {
    let harness = harness("block-add-sync-fails", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    let id = http::base64url_encode(&[0x74; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);

    let snapshot = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness
        .mock
        .push(200, json!({"blockedAt": 111u64}).to_string().into_bytes());
    harness.mock.push(200, snapshot);
    harness.mock.push_error(TransportError::Offline);

    let blocked = harness
        .service
        .block_add(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("block_add itself succeeds");
    assert_eq!(blocked.blocked_at, 111);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(
        harness.service.has_marker(&peer_address).expect("marker"),
        "a failed full sync keeps the protection lock"
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::Requested
    );
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &peer_address),
        1
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &peer_address),
        1
    );
}

#[tokio::test]
async fn request_reject_purges_only_after_success_and_keeps_state_on_409() {
    let harness = harness("request-reject-purge", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    let id = http::base64url_encode(&[0x75; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);

    harness
        .mock
        .push_error(TransportError::server(409, Some("conflict"), None));
    let error = harness
        .service
        .request_reject(RequestRejectRequest {
            peer: peer_address.clone(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert!(
        !harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &peer_address),
        1
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &peer_address),
        1
    );

    harness
        .mock
        .push(200, json!({"blockedAt": 55u64}).to_string().into_bytes());
    let rejected = harness
        .service
        .request_reject(RequestRejectRequest {
            peer: peer_address.clone(),
        })
        .await
        .expect("reject");
    assert_eq!(rejected.blocked_at, 55);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(!harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::None
    );
    assert_eq!(
        harness
            .service
            .effective_relation_of(&peer_address)
            .expect("relation"),
        Relation::Blocked
    );
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 0);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &peer_address),
        0
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &peer_address),
        0
    );
    assert_eq!(peer_table_count(&harness, "relations", &peer_address), 0);
    assert_eq!(harness.service.blocked_count().expect("count"), 1);
    assert!(harness.events.events().iter().any(|event| matches!(
        event,
        MessagingEvent::RelationUpdated(payload) if payload.blocked_count == 1
    )));
}

#[tokio::test]
async fn request_accept_with_local_block_returns_conflict_and_keeps_marker() {
    let harness = harness("request-accept-blocked", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let id = http::base64url_encode(&[0x76; 16]);
    insert_test_message_row(
        &harness,
        &id,
        &peer_address,
        rows::DIRECTION_OUT,
        1,
        None,
        false,
    );

    harness
        .mock
        .push(200, json!({"acceptedAt": 20u64}).to_string().into_bytes());
    let error = harness
        .service
        .request_accept(RequestAcceptRequest {
            peer: peer_address.clone(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::Requested
    );
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
}

#[tokio::test]
async fn block_remove_with_marker_fails_closed_then_purges_after_full_sync() {
    let harness = harness("block-remove-marker", true);
    login(&harness).await;
    let (_, blocked_peer) = peer_with([0x77; 16]);
    let (_, other_peer) = peer_with([0x78; 16]);
    harness
        .service
        .set_relation(&other_peer, "accepted", None, None)
        .expect("accept other");
    set_local_block_direct(&harness, &blocked_peer, 111, true);
    let id = http::base64url_encode(&[0x79; 16]);
    seed_pending_local_rows(&harness, &blocked_peer, &id);
    let snapshot = json!({"blocks": [{"address": blocked_peer, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();

    // Sync failure: no DELETE, protection lock and marker stay.
    let requests_before = harness.mock.requests().len();
    harness.mock.push(200, snapshot.clone());
    harness.mock.push_error(TransportError::Offline);
    let error = harness
        .service
        .block_remove(BlockRequest {
            address: blocked_peer.clone(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    let failed_requests = harness.mock.requests();
    assert_eq!(failed_requests.len(), requests_before + 2);
    assert!(
        failed_requests
            .iter()
            .all(|request| request.method != super::transport::HttpMethod::Delete),
        "a failed sync must never call DELETE"
    );
    assert!(
        harness
            .service
            .has_local_block(&blocked_peer)
            .expect("block")
    );
    assert!(harness.service.has_marker(&blocked_peer).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &blocked_peer), 1);
    assert_eq!(harness.service.blocked_count().expect("count"), 1);
    let local = harness
        .service
        .block_list(BlockListRequest {
            local_only: Some(true),
        })
        .await
        .expect("local list");
    assert_eq!(local.blocks.len(), 1);
    assert_eq!(local.blocks[0].address, blocked_peer);

    // Complete multi-page sync with stable active block proves none -> purge
    // pending, then DELETE clears the block.
    harness.mock.push(200, snapshot.clone());
    harness.mock.push(
        200,
        json!({
            "relations": [{"peer": other_peer, "state": "accepted", "updatedAt": 1}],
            "next": "cursorAAA",
        })
        .to_string()
        .into_bytes(),
    );
    harness
        .mock
        .push(200, json!({"relations": []}).to_string().into_bytes());
    harness.mock.push(200, snapshot);
    harness
        .mock
        .push(200, json!({"unblockedAt": 222u64}).to_string().into_bytes());
    let removed = harness
        .service
        .block_remove(BlockRequest {
            address: blocked_peer.clone(),
        })
        .await
        .expect("remove");
    assert_eq!(removed.unblocked_at, Some(222));
    assert!(
        !harness
            .service
            .has_local_block(&blocked_peer)
            .expect("block")
    );
    assert!(!harness.service.has_marker(&blocked_peer).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &blocked_peer), 0);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &blocked_peer),
        0
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &blocked_peer),
        0
    );
    assert_eq!(peer_table_count(&harness, "relations", &blocked_peer), 0);
    assert_eq!(
        harness
            .service
            .effective_relation_of(&other_peer)
            .expect("other"),
        Relation::Accepted
    );
    assert_eq!(harness.service.blocked_count().expect("count"), 0);
    let requests = harness.mock.requests();
    let tail = &requests[requests.len() - 5..];
    assert!(tail[1].url.ends_with("/v1/relations"));
    assert!(tail[2].url.contains("/v1/relations?cursor=cursorAAA"));
    assert!(tail[3].url.ends_with("/v1/block"));
    assert_eq!(tail[4].method, super::transport::HttpMethod::Delete);
    assert!(tail[4].url.ends_with(&format!("/v1/block/{blocked_peer}")));
}

#[tokio::test]
async fn block_list_active_accepted_and_requested_clears_markers_but_keeps_locks() {
    let harness = harness("block-list-active-accepted", true);
    login(&harness).await;
    let (_, accepted_peer) = peer_with([0x81; 16]);
    let (_, requested_peer) = peer_with([0x82; 16]);
    harness
        .service
        .set_relation(&accepted_peer, "accepted", None, None)
        .expect("accept");
    harness
        .service
        .set_relation(&requested_peer, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &accepted_peer, 111, true);
    set_local_block_direct(&harness, &requested_peer, 111, true);
    let accepted_id = http::base64url_encode(&[0x83; 16]);
    let requested_id = http::base64url_encode(&[0x84; 16]);
    insert_test_message_row(
        &harness,
        &accepted_id,
        &accepted_peer,
        rows::DIRECTION_OUT,
        1,
        None,
        false,
    );
    insert_test_message_row(
        &harness,
        &requested_id,
        &requested_peer,
        rows::DIRECTION_OUT,
        1,
        None,
        false,
    );

    let snapshot = json!({"blocks": [
        {"address": accepted_peer, "blockedAt": 111u64},
        {"address": requested_peer, "blockedAt": 111u64},
    ]})
    .to_string()
    .into_bytes();
    harness.mock.push(200, snapshot.clone());
    harness.mock.push(
        200,
        json!({"relations": [
            {"peer": accepted_peer, "state": "accepted", "updatedAt": 1},
            {"peer": requested_peer, "state": "requestedOut", "updatedAt": 2},
        ]})
        .to_string()
        .into_bytes(),
    );
    harness.mock.push(200, snapshot);

    let listed = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .expect("block list");
    assert_eq!(listed.blocks.len(), 2);
    assert!(listed.blocks.iter().all(|block| block.blocked_at == 111));
    for peer in [&accepted_peer, &requested_peer] {
        assert!(harness.service.has_local_block(peer).expect("block"));
        assert!(
            !harness.service.has_marker(peer).expect("marker"),
            "accepted/requested proofs clear markers"
        );
    }
    assert_eq!(
        harness
            .service
            .base_relation_of(&accepted_peer)
            .expect("base"),
        Relation::Accepted
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&requested_peer)
            .expect("base"),
        Relation::Requested
    );
    assert_eq!(peer_table_count(&harness, "messages", &accepted_peer), 1);
    assert_eq!(peer_table_count(&harness, "messages", &requested_peer), 1);
    assert_eq!(harness.service.blocked_count().expect("count"), 2);

    // Normal unblock with no marker clears only local_blocks and restores the
    // accepted history immediately, while the pending request stays hidden.
    harness
        .mock
        .push(200, json!({"unblockedAt": 333u64}).to_string().into_bytes());
    harness
        .service
        .block_remove(BlockRequest {
            address: accepted_peer.clone(),
        })
        .await
        .expect("remove accepted block");
    assert!(
        !harness
            .service
            .has_local_block(&accepted_peer)
            .expect("block")
    );
    assert!(
        harness
            .service
            .has_local_block(&requested_peer)
            .expect("block")
    );
    assert_eq!(
        harness
            .service
            .effective_relation_of(&accepted_peer)
            .expect("relation"),
        Relation::Accepted
    );
    let conversations = harness
        .service
        .conversation_list()
        .expect("conversations")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].address, accepted_peer);
}

#[tokio::test]
async fn block_list_inactive_none_or_rejected_clears_locks_without_purge() {
    let harness = harness("block-list-inactive", true);
    login(&harness).await;
    let (_, none_peer) = peer_with([0x85; 16]);
    let (_, rejected_peer) = peer_with([0x86; 16]);
    let (_, local_rejected_peer) = peer_with([0x8A; 16]);
    harness
        .service
        .set_relation(&none_peer, "requested", None, None)
        .expect("request");
    harness
        .service
        .set_relation(&rejected_peer, "requested", None, None)
        .expect("request");
    harness
        .service
        .set_relation(&local_rejected_peer, "rejected", None, None)
        .expect("rejected");
    set_local_block_direct(&harness, &none_peer, 111, true);
    set_local_block_direct(&harness, &rejected_peer, 111, true);
    set_local_block_direct(&harness, &local_rejected_peer, 111, true);
    let none_id = http::base64url_encode(&[0x87; 16]);
    let rejected_id = http::base64url_encode(&[0x88; 16]);
    let local_rejected_id = http::base64url_encode(&[0x8B; 16]);
    seed_pending_local_rows(&harness, &none_peer, &none_id);
    seed_pending_local_rows(&harness, &rejected_peer, &rejected_id);
    seed_pending_local_rows(&harness, &local_rejected_peer, &local_rejected_id);

    let empty = json!({"blocks": []}).to_string().into_bytes();
    harness.mock.push(200, empty.clone());
    harness.mock.push(
        200,
        json!({"relations": [{"peer": rejected_peer, "state": "rejected", "updatedAt": 2}]})
            .to_string()
            .into_bytes(),
    );
    harness.mock.push(200, empty);

    let listed = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .expect("block list");
    assert!(listed.blocks.is_empty());
    for peer in [&none_peer, &rejected_peer, &local_rejected_peer] {
        assert!(!harness.service.has_local_block(peer).expect("block"));
        assert!(!harness.service.has_marker(peer).expect("marker"));
    }
    assert_eq!(
        harness.service.base_relation_of(&none_peer).expect("base"),
        Relation::None
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&rejected_peer)
            .expect("base"),
        Relation::Rejected
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&local_rejected_peer)
            .expect("base"),
        Relation::None,
        "remote none clears a stale local rejected relation"
    );
    assert_eq!(peer_table_count(&harness, "messages", &none_peer), 1);
    assert_eq!(peer_table_count(&harness, "messages", &rejected_peer), 1);
    assert_eq!(
        peer_table_count(&harness, "messages", &local_rejected_peer),
        1
    );
    assert_eq!(peer_table_count(&harness, "client_id_map", &none_peer), 1);
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &rejected_peer),
        1
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &local_rejected_peer),
        1
    );
}

#[tokio::test]
async fn block_list_full_sync_errors_keep_marker_lock_and_content() {
    let harness = harness("block-list-sync-errors", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let id = http::base64url_encode(&[0x89; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);
    let active = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    let changed = json!({"blocks": [{"address": peer_address, "blockedAt": 222u64}]})
        .to_string()
        .into_bytes();
    let empty = json!({"relations": []}).to_string().into_bytes();

    // Snapshot changed between pre and post.
    harness.mock.push(200, active.clone());
    harness.mock.push(200, empty.clone());
    harness.mock.push(200, changed);
    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);

    // Cursor cycle.
    harness.mock.push(200, active.clone());
    harness.mock.push(
        200,
        json!({"relations": [], "next": "loopCursor"})
            .to_string()
            .into_bytes(),
    );
    harness.mock.push(
        200,
        json!({"relations": [], "next": "loopCursor"})
            .to_string()
            .into_bytes(),
    );
    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);

    // 429 propagates with its retry window.
    harness.mock.push(200, active.clone());
    harness.mock.push_error(TransportError::server(
        429,
        Some("rate_limited"),
        Some(1500),
    ));
    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::RateLimited);
    assert_eq!(error.retry_after_ms, Some(1500));

    // Post-snapshot fetch failure.
    harness.mock.push(200, active);
    harness.mock.push(200, empty);
    harness.mock.push_error(TransportError::Offline);
    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);

    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &peer_address),
        1
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &peer_address),
        1
    );
    assert_eq!(harness.service.blocked_count().expect("count"), 1);
}

#[tokio::test]
async fn block_list_does_not_clear_a_marker_created_during_sync() {
    let harness = harness("block-list-new-marker", true);
    login(&harness).await;
    let (_, frozen_peer) = peer_with([0x8A; 16]);
    let (_, new_peer) = peer_with([0x8B; 16]);
    harness
        .service
        .set_relation(&frozen_peer, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &frozen_peer, 111, true);
    let frozen_id = http::base64url_encode(&[0x8C; 16]);
    let new_id = http::base64url_encode(&[0x8D; 16]);
    seed_pending_local_rows(&harness, &frozen_peer, &frozen_id);
    insert_test_message_row(
        &harness,
        &new_id,
        &new_peer,
        rows::DIRECTION_OUT,
        1,
        None,
        false,
    );

    let pre = json!({"blocks": [{"address": frozen_peer, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    let post = json!({"blocks": [
        {"address": frozen_peer, "blockedAt": 111u64},
        {"address": new_peer, "blockedAt": 222u64},
    ]})
    .to_string()
    .into_bytes();
    let db = Arc::clone(harness.service.db());
    let new_peer_for_mock = new_peer.clone();
    harness.mock.push(200, pre);
    harness.mock.push_fn(move |_request| {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO local_blocks (peer, blocked_at, updated_at) VALUES (?1, 222, 2)",
                [new_peer_for_mock.as_str()],
            )?;
            connection.execute(
                "INSERT INTO block_cleanup_pending (peer, marker_id) VALUES (?1, 'new-marker-during-sync')",
                [new_peer_for_mock.as_str()],
            )?;
            Ok(())
        })
        .expect("create marker during sync");
        HttpResponse {
            status: 200,
            body: json!({"relations": []}).to_string().into_bytes(),
            retry_after_ms: None,
        }
    });
    harness.mock.push(200, post);

    let listed = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .expect("block list");
    assert!(
        harness
            .service
            .has_local_block(&frozen_peer)
            .expect("block"),
        "the frozen active block stays"
    );
    assert!(!harness.service.has_marker(&frozen_peer).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &frozen_peer), 0);
    assert!(
        harness.service.has_local_block(&new_peer).expect("block"),
        "a marker created mid-sync is not resolved this round"
    );
    assert!(
        harness.service.has_marker(&new_peer).expect("marker"),
        "mid-sync markers survive to the next round"
    );
    assert_eq!(peer_table_count(&harness, "messages", &new_peer), 1);
    assert!(
        listed
            .blocks
            .iter()
            .any(|block| block.address == frozen_peer || block.address == new_peer)
    );
}

#[tokio::test]
async fn session_logout_preserves_local_blocks_markers_and_relations() {
    let harness = harness("logout-preserves-blocks", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let id = http::base64url_encode(&[0x8E; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);

    harness.service.session_logout().expect("logout");
    assert!(!harness.service.session_status().expect("status").logged_in);
    assert_eq!(peer_table_count(&harness, "local_blocks", &peer_address), 1);
    assert_eq!(
        peer_table_count(&harness, "block_cleanup_pending", &peer_address),
        1
    );
    assert_eq!(peer_table_count(&harness, "relations", &peer_address), 1);
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &peer_address),
        1
    );
}

#[tokio::test]
async fn block_list_active_rejected_purges_pending_and_keeps_lock() {
    let harness = harness("block-list-active-rejected", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let id = http::base64url_encode(&[0x8F; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);
    let snapshot = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness.mock.push(200, snapshot.clone());
    harness.mock.push(
        200,
        json!({"relations": [{"peer": peer_address, "state": "rejected", "updatedAt": 1}]})
            .to_string()
            .into_bytes(),
    );
    harness.mock.push(200, snapshot);

    let listed = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .expect("block list");
    assert_eq!(listed.blocks.len(), 1);
    assert_eq!(listed.blocks[0].address, peer_address);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(!harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 0);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &peer_address),
        0
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &peer_address),
        0
    );
    assert_eq!(peer_table_count(&harness, "relations", &peer_address), 0);
}

#[tokio::test]
async fn undelivered_receipt_does_not_settle_past_local_block_or_missing_row() {
    let harness = harness("undelivered-guards", true);
    login(&harness).await;

    let (_, blocked_peer) = peer_with([0x91; 16]);
    let blocked_id = network_failed_send(&harness, &blocked_peer, "client-net").await;
    harness
        .service
        .set_relation(&blocked_peer, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &blocked_peer, 111, false);
    harness.mock.push(
        200,
        json!({"statuses": [{"id": blocked_id, "status": "undelivered"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&blocked_id))
        .await
        .expect("receipts");
    assert_eq!(
        harness
            .service
            .base_relation_of(&blocked_peer)
            .expect("base"),
        Relation::Requested,
        "a local block keeps a late undelivered receipt from settling the request"
    );
    assert_eq!(
        row_failure_kind(&harness, &blocked_id).as_deref(),
        Some("terminal")
    );

    let (_, purged_peer) = peer_with([0x92; 16]);
    let purged_id = network_failed_send(&harness, &purged_peer, "client-purged").await;
    harness
        .service
        .set_relation(&purged_peer, "requested", None, None)
        .expect("request");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute("DELETE FROM messages WHERE id = ?1", [&purged_id])?;
            Ok(())
        })
        .expect("delete row");
    harness.mock.push(
        200,
        json!({"statuses": [{"id": purged_id, "status": "undelivered"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&purged_id))
        .await
        .expect("receipts");
    assert_eq!(peer_table_count(&harness, "messages", &purged_peer), 0);
    assert_eq!(peer_table_count(&harness, "relations", &purged_peer), 1);
    assert_eq!(
        harness
            .service
            .base_relation_of(&purged_peer)
            .expect("base"),
        Relation::Requested,
        "a cleaned row does not revive or rewrite the relation"
    );
}

#[tokio::test]
async fn block_list_partial_page_failure_merges_base_only_and_keeps_marker() {
    let harness = harness("block-list-partial-failure", true);
    login(&harness).await;
    let (_, blocked_peer) = peer_with([0x93; 16]);
    let (_, merged_peer) = peer_with([0x94; 16]);
    harness
        .service
        .set_relation(&blocked_peer, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &blocked_peer, 111, true);
    let id = http::base64url_encode(&[0x95; 16]);
    seed_pending_local_rows(&harness, &blocked_peer, &id);
    let snapshot = json!({"blocks": [{"address": blocked_peer, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness.mock.push(200, snapshot);
    harness.mock.push(
        200,
        json!({
            "relations": [{"peer": merged_peer, "state": "accepted", "updatedAt": 1}],
            "next": "pageTwo",
        })
        .to_string()
        .into_bytes(),
    );
    harness.mock.push_error(TransportError::Offline);

    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert_eq!(
        harness
            .service
            .base_relation_of(&merged_peer)
            .expect("base"),
        Relation::Accepted,
        "the already-merged page keeps its base relation update"
    );
    assert!(
        harness
            .service
            .has_local_block(&blocked_peer)
            .expect("block")
    );
    assert!(harness.service.has_marker(&blocked_peer).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &blocked_peer), 1);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &blocked_peer),
        1
    );
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &blocked_peer),
        1
    );
}

// ---- Stage K review fixes (Rhea B1, bob P3-1/P3-2/P3-3, N1-N5) ---------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn request_reject_serializes_with_block_list_calibration() {
    #[derive(Default)]
    struct Gate {
        pre_entered: bool,
        release_pre: bool,
        reject_entered: bool,
    }

    let harness = harness("block-list-reject-race", true);
    login(&harness).await;
    let (_, peer_address) = peer_with([0x96; 16]);
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    let id = http::base64url_encode(&[0x97; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);
    set_local_block_direct(&harness, &peer_address, 111, true);

    let state = Arc::new((
        std::sync::Mutex::new(Gate::default()),
        std::sync::Condvar::new(),
    ));
    let pre_state = Arc::clone(&state);
    harness.mock.push_fn(move |_request| {
        let (lock, cvar) = &*pre_state;
        let mut gate = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        gate.pre_entered = true;
        cvar.notify_all();
        while !gate.release_pre {
            gate = cvar
                .wait(gate)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        HttpResponse {
            status: 200,
            body: json!({"blocks": []}).to_string().into_bytes(),
            retry_after_ms: None,
        }
    });
    harness
        .mock
        .push(200, json!({"relations": []}).to_string().into_bytes());
    harness
        .mock
        .push(200, json!({"blocks": []}).to_string().into_bytes());
    let reject_state = Arc::clone(&state);
    harness.mock.push_fn(move |_request| {
        let (lock, cvar) = &*reject_state;
        let mut gate = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        gate.reject_entered = true;
        cvar.notify_all();
        HttpResponse {
            status: 200,
            body: json!({"blockedAt": 55u64}).to_string().into_bytes(),
            retry_after_ms: None,
        }
    });

    let list_service = Arc::clone(&harness.service);
    let list_task = tokio::spawn(async move {
        list_service
            .block_list(BlockListRequest { local_only: None })
            .await
    });

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    {
        let (lock, cvar) = &*state;
        let mut gate = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        while !gate.pre_entered {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "block_list pre snapshot never started"
            );
            let (next, _) = cvar
                .wait_timeout(gate, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            gate = next;
        }
    }

    let reject_service = Arc::clone(&harness.service);
    let reject_peer = peer_address.clone();
    let reject_task = tokio::spawn(async move {
        reject_service
            .request_reject(RequestRejectRequest { peer: reject_peer })
            .await
    });

    let entered_during = {
        let (lock, cvar) = &*state;
        let gate = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (gate, _) = cvar
            .wait_timeout_while(gate, std::time::Duration::from_millis(150), |gate| {
                !gate.reject_entered
            })
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        gate.reject_entered
    };

    {
        let (lock, cvar) = &*state;
        let mut gate = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        gate.release_pre = true;
        cvar.notify_all();
    }

    let listed = list_task
        .await
        .expect("join block_list")
        .expect("block list");
    let rejected = reject_task
        .await
        .expect("join request_reject")
        .expect("request reject");
    assert_eq!(rejected.blocked_at, 55);
    assert!(
        !entered_during,
        "request_reject must not hit the network while block_list holds block_sync_guard"
    );
    assert!(listed.blocks.is_empty());
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(!harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 0);
    assert_eq!(harness.service.blocked_count().expect("count"), 1);
    let local = harness
        .service
        .block_list(BlockListRequest {
            local_only: Some(true),
        })
        .await
        .expect("local list");
    assert_eq!(local.blocks.len(), 1);
    assert_eq!(local.blocks[0].address, peer_address);
}

#[tokio::test]
async fn block_list_delivered_history_fails_closed_without_purge() {
    let harness = harness("block-list-delivered-guard", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let delivered_id = http::base64url_encode(&[0xA1; 16]);
    insert_test_message_row(
        &harness,
        &delivered_id,
        &peer_address,
        rows::DIRECTION_OUT,
        1,
        None,
        false,
    );
    let snapshot = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness.mock.push(200, snapshot.clone());
    harness
        .mock
        .push(200, json!({"relations": []}).to_string().into_bytes());
    harness.mock.push(200, snapshot);

    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(
        harness.service.has_marker(&peer_address).expect("marker"),
        "delivered history keeps the protection lock and marker"
    );
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::Accepted
    );
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(harness.service.blocked_count().expect("count"), 1);
}

#[tokio::test]
async fn request_reject_delivered_history_fails_closed_with_protection() {
    let harness = harness("reject-delivered-guard", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    let delivered_id = http::base64url_encode(&[0xA2; 16]);
    insert_test_message_row(
        &harness,
        &delivered_id,
        &peer_address,
        rows::DIRECTION_OUT,
        1,
        None,
        false,
    );
    harness
        .mock
        .push(200, json!({"blockedAt": 55u64}).to_string().into_bytes());

    let error = harness
        .service
        .request_reject(RequestRejectRequest {
            peer: peer_address.clone(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(
        harness.service.has_marker(&peer_address).expect("marker"),
        "server-confirmed reject records the block but refuses to purge history"
    );
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::Requested
    );
    assert_eq!(harness.service.blocked_count().expect("count"), 1);
}

#[tokio::test]
async fn request_reject_purges_delivered_inbound_pending_request() {
    let harness = harness("reject-inbound-pending", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    let inbound_id = http::base64url_encode(&[0xA3; 16]);
    insert_test_message_row(
        &harness,
        &inbound_id,
        &peer_address,
        rows::DIRECTION_IN,
        1,
        None,
        false,
    );
    harness
        .mock
        .push(200, json!({"blockedAt": 66u64}).to_string().into_bytes());

    let rejected = harness
        .service
        .request_reject(RequestRejectRequest {
            peer: peer_address.clone(),
        })
        .await
        .expect("reject");
    assert_eq!(rejected.blocked_at, 66);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(!harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 0);
    assert_eq!(peer_table_count(&harness, "relations", &peer_address), 0);
}

#[tokio::test]
async fn block_remove_inactive_delete_failure_keeps_local_block_until_retry() {
    let harness = harness("block-remove-inactive-delete-fail", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let id = http::base64url_encode(&[0xA4; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);
    let empty_blocks = json!({"blocks": []}).to_string().into_bytes();

    harness.mock.push(200, empty_blocks.clone());
    harness
        .mock
        .push(200, json!({"relations": []}).to_string().into_bytes());
    harness.mock.push(200, empty_blocks);
    harness.mock.push_error(TransportError::Offline);
    let error = harness
        .service
        .block_remove(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block"),
        "DELETE failure keeps the protection lock"
    );
    assert!(!harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &peer_address),
        1
    );
    assert_eq!(harness.service.blocked_count().expect("count"), 1);

    let requests_before = harness.mock.requests().len();
    harness
        .mock
        .push(200, json!({"unblockedAt": 222u64}).to_string().into_bytes());
    let removed = harness
        .service
        .block_remove(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("retry remove");
    assert_eq!(removed.unblocked_at, Some(222));
    assert_eq!(
        harness.mock.requests().len(),
        requests_before + 1,
        "retry with no marker calls DELETE directly"
    );
    assert!(
        !harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert_eq!(harness.service.blocked_count().expect("count"), 0);
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
}

#[tokio::test]
async fn block_remove_resolves_other_inactive_markers_without_keeping_their_locks() {
    let harness = harness("block-remove-multi-marker", true);
    login(&harness).await;
    let (_, target_peer) = peer_with([0xA6; 16]);
    let (_, other_peer) = peer_with([0xA7; 16]);
    for peer_address in [&target_peer, &other_peer] {
        harness
            .service
            .set_relation(peer_address, "requested", None, None)
            .expect("request");
        set_local_block_direct(&harness, peer_address, 111, true);
    }
    let id = http::base64url_encode(&[0xA8; 16]);
    seed_pending_local_rows(&harness, &other_peer, &id);
    let empty_blocks = json!({"blocks": []}).to_string().into_bytes();
    harness.mock.push(200, empty_blocks.clone());
    harness
        .mock
        .push(200, json!({"relations": []}).to_string().into_bytes());
    harness.mock.push(200, empty_blocks);
    harness
        .mock
        .push(200, json!({"unblockedAt": 222u64}).to_string().into_bytes());

    let removed = harness
        .service
        .block_remove(BlockRequest {
            address: target_peer.clone(),
        })
        .await
        .expect("remove target");
    assert_eq!(removed.unblocked_at, Some(222));
    for peer_address in [&target_peer, &other_peer] {
        assert!(
            !harness
                .service
                .has_local_block(peer_address)
                .expect("block")
        );
        assert!(!harness.service.has_marker(peer_address).expect("marker"));
        assert_eq!(
            harness
                .service
                .base_relation_of(peer_address)
                .expect("base"),
            Relation::None
        );
    }
    assert_eq!(harness.service.blocked_count().expect("count"), 0);
    assert_eq!(peer_table_count(&harness, "messages", &other_peer), 1);
    assert_eq!(
        peer_table_count(&harness, "conversation_prefs", &other_peer),
        1
    );
}

#[tokio::test]
async fn block_list_budget_exhaustion_aborts_and_keeps_marker() {
    let harness = harness("block-list-budget", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let id = http::base64url_encode(&[0xA5; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);
    let snapshot = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness.mock.push(200, snapshot);
    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    for _ in 0..512 {
        let counter_for_mock = Arc::clone(&counter);
        harness.mock.push_fn(move |_request| {
            let page = counter_for_mock.fetch_add(1, Ordering::SeqCst) + 1;
            HttpResponse {
                status: 200,
                body: json!({"relations": [], "next": format!("cursor{page}")})
                    .to_string()
                    .into_bytes(),
                retry_after_ms: None,
            }
        });
    }

    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert_eq!(counter.load(Ordering::SeqCst), 512);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        peer_table_count(&harness, "client_id_map", &peer_address),
        1
    );
}

#[tokio::test]
async fn block_list_full_sync_epoch_bump_aborts_and_keeps_marker() {
    let harness = harness("block-list-epoch", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let id = http::base64url_encode(&[0xA6; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);
    let snapshot = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness.mock.push(200, snapshot);
    let gate = Arc::clone(&harness.gate);
    harness.mock.push_fn(move |_request| {
        let lease = gate.maintenance_lease().expect("maintenance lease");
        lease.bump_epoch();
        drop(lease);
        HttpResponse {
            status: 200,
            body: json!({"relations": [], "next": "cursorAfterBump"})
                .to_string()
                .into_bytes(),
            retry_after_ms: None,
        }
    });

    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::VaultLocked);
    assert!(
        harness
            .service
            .has_local_block(&peer_address)
            .expect("block")
    );
    assert!(harness.service.has_marker(&peer_address).expect("marker"));
    assert_eq!(peer_table_count(&harness, "messages", &peer_address), 1);
    assert_eq!(
        harness
            .service
            .base_relation_of(&peer_address)
            .expect("base"),
        Relation::Requested
    );
}

fn raw_count(path: &Path, sql: &str, peer: &str) -> i64 {
    let connection = rusqlite::Connection::open(path).expect("raw sqlite open");
    connection
        .query_row(sql, [peer], |row| row.get(0))
        .expect("raw count")
}

#[tokio::test]
async fn block_list_full_sync_vault_lock_aborts_and_keeps_marker() {
    let harness = harness("block-list-lock", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "requested", None, None)
        .expect("request");
    set_local_block_direct(&harness, &peer_address, 111, true);
    let id = http::base64url_encode(&[0xA7; 16]);
    seed_pending_local_rows(&harness, &peer_address, &id);
    let snapshot = json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
        .to_string()
        .into_bytes();
    harness.mock.push(200, snapshot);
    let vault = Arc::clone(&harness.vault);
    harness.mock.push_fn(move |_request| {
        vault.lock().expect("lock vault");
        HttpResponse {
            status: 200,
            body: json!({"relations": []}).to_string().into_bytes(),
            retry_after_ms: None,
        }
    });

    let error = harness
        .service
        .block_list(BlockListRequest { local_only: None })
        .await
        .unwrap_err();
    assert_eq!(
        error.code,
        ErrorCode::Network,
        "the lock raced the response, so the network gate rejects it"
    );
    let db_path = harness._dir.path().join("messages.db");
    assert_eq!(
        raw_count(
            &db_path,
            "SELECT COUNT(*) FROM local_blocks WHERE peer = ?1",
            &peer_address
        ),
        1
    );
    assert_eq!(
        raw_count(
            &db_path,
            "SELECT COUNT(*) FROM block_cleanup_pending WHERE peer = ?1",
            &peer_address
        ),
        1
    );
    assert_eq!(
        raw_count(
            &db_path,
            "SELECT COUNT(*) FROM messages WHERE peer = ?1",
            &peer_address
        ),
        1
    );
    assert_eq!(
        raw_count(
            &db_path,
            "SELECT COUNT(*) FROM relations WHERE peer = ?1 AND relation = 'requested'",
            &peer_address
        ),
        1
    );
}

#[tokio::test]
async fn resend_moves_failed_row_to_sending_and_crash_reconciles_to_pollable_failure() {
    let harness = harness("resend-sending", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_send(send_request(&peer_address, "client-1", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    let id = message_id_for(&harness, &peer_address);
    assert_eq!(row_status(&harness, &id), "failed");
    assert_eq!(row_failure_kind(&harness, &id).as_deref(), Some("blocked"));

    let db = Arc::clone(harness.service.db());
    let observed = Arc::new(std::sync::Mutex::new(None));
    let observed_for_mock = Arc::clone(&observed);
    let id_for_mock = id.clone();
    harness.mock.push_fn(move |_request| {
        let state: (String, Option<String>) = db
            .with_connection(|connection| {
                let status: String = connection.query_row(
                    "SELECT status FROM messages WHERE id = ?1",
                    [id_for_mock.as_str()],
                    |row| row.get(0),
                )?;
                let kind: Option<String> = connection.query_row(
                    "SELECT failure_kind FROM messages WHERE id = ?1",
                    [id_for_mock.as_str()],
                    |row| row.get(0),
                )?;
                Ok((status, kind))
            })
            .expect("observe resend state");
        *observed_for_mock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(state);
        HttpResponse {
            status: 503,
            body: json!({"error": {"code": "unavailable"}})
                .to_string()
                .into_bytes(),
            retry_after_ms: None,
        }
    });
    let error = harness
        .service
        .message_retry(MessageRetryRequest { id: id.clone() })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert_eq!(
        *observed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
        Some(("sending".to_string(), None)),
        "the failed row is moved to sending with NULL failure_kind before the network await"
    );
    assert_eq!(row_status(&harness, &id), "failed");
    assert_eq!(row_failure_kind(&harness, &id).as_deref(), Some("network"));
    assert!(
        harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .contains(&id)
    );

    let (_, crash_peer) = peer_with([0xA8; 16]);
    harness.mock.push_error(blocked_server_error());
    let error = harness
        .service
        .message_send(send_request(&crash_peer, "client-crash", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Blocked);
    let crash_id = message_id_for(&harness, &crash_peer);
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET status = 'sending', failure_kind = NULL WHERE id = ?1",
                [crash_id.as_str()],
            )?;
            Ok(())
        })
        .expect("simulate crash after pre-delivery commit");
    assert!(
        harness
            .service
            .pending_receipt_ids()
            .expect("pending")
            .contains(&crash_id)
    );
    harness.service.db().close();
    let reopened = super::db::MessageDb::open(harness._dir.path().join("messages.db"))
        .expect("reopen after crash");
    reopened
        .with_connection(|connection| {
            let (status, kind): (String, Option<String>) = connection.query_row(
                "SELECT status, failure_kind FROM messages WHERE id = ?1",
                [crash_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(status, "failed");
            assert_eq!(kind.as_deref(), Some("network"));
            Ok(())
        })
        .expect("reconciled crash row");
}

// ---------------------------------------------------------------------------
// Delayed decrypt: autoDecryptMessages off, sealed list, single reveal,
// request preview/filter and fail-closed settings.
// ---------------------------------------------------------------------------

fn set_auto_decrypt_messages(harness: &Harness, enabled: bool) {
    let patch = SettingsPatch {
        auto_decrypt_messages: Some(enabled),
        auto_lock_minutes: None,
        message_expiry_secs: None,
        cache_cleanup_interval: None,
    };
    harness
        .service
        .settings_store()
        .settings_update(SettingsUpdateRequest { patch })
        .expect("set auto decrypt messages");
}

fn harness_with_broken_settings(name: &str, network: bool) -> Harness {
    let dir = TestDir::new(name);
    std::fs::write(dir.path().join("settings.json"), b"not json").expect("corrupt settings");
    let vault = Arc::new(VaultSession::new(
        FileStore::new(dir.path().join("keystore.v1")),
        Arc::new(Env),
    ));
    let words = Mnemonic::from_entropy(&[0u8; 16])
        .expect("mnemonic")
        .phrase()
        .expect("phrase")
        .split(' ')
        .map(str::to_owned)
        .collect();
    vault
        .import(VaultImportRequest {
            words,
            password: PASSWORD.to_string(),
        })
        .expect("import");
    if network {
        assert!(vault.network_enable().expect("enable").enabled);
    }
    let mock = Arc::new(MockHttp::new());
    let events = Collector::new();
    let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
    let service = MessagingService::open_ready(
        Arc::clone(&vault),
        dir.path().join("messages.db"),
        "https://api.test",
        Arc::clone(&mock) as Arc<dyn HttpTransport>,
        Arc::new(super::tokens::MemoryTokenStore::new())
            as Arc<dyn super::tokens::RefreshTokenStore>,
        Arc::new(super::clock::SystemClock::new()),
        Arc::clone(&gate),
        ReadyOrigin::CommitOrImport,
        LoginBoundary::Resume,
        Arc::new(
            crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
        ),
        Arc::clone(&events) as Arc<dyn MessagingEventSink>,
    )
    .expect("service");
    Harness {
        vault,
        service: Arc::new(service),
        mock,
        events,
        gate,
        _dir: dir,
    }
}

#[test]
fn message_list_delayed_mode_seals_content_and_preserves_metadata_and_placeholders() {
    let harness = harness("delayed-list-sealed", false);
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let text_id = [0x71u8; 16];
    let text_id_text = http::base64url_encode(&text_id);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        text_id,
        "secret body",
        5,
    ));
    let (bytes, _) = inbound_media_object(&harness);
    harness
        .service
        .apply_inbound(&bytes, 6)
        .expect("media inbound");
    let media_id = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT id FROM messages WHERE kind = 2 ORDER BY local_seq LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )?)
        })
        .expect("media row id");
    let poison_id = [0xC1u8; 16];
    let poison_id_text = http::base64url_encode(&poison_id);
    let poison = seal_poison_inbound(&harness, &peer_key, &peer_address, poison_id);
    harness
        .service
        .apply_inbound(&poison, 7)
        .expect("placeholder inbound");

    set_auto_decrypt_messages(&harness, false);
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list sealed");
    assert_eq!(listed.messages.len(), 3);
    let by_id: std::collections::HashMap<_, _> = listed
        .messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();

    let text = by_id[text_id_text.as_str()];
    assert_eq!(text.sealed, Some(true));
    assert_eq!(text.text, None);
    assert_eq!(text.attachments, None);
    assert_eq!(text.kind, MessageKind::Text);
    assert_eq!(text.status, MessageStatus::Delivered);
    assert_eq!(text.sent_at, 1_700_000_777_000);
    assert!(text.local_seq.is_some());
    let text_json = serde_json::to_value(text).expect("json");
    for forbidden in ["text", "attachments", "caption", "preview"] {
        assert!(
            text_json.get(forbidden).is_none(),
            "sealed row must omit {forbidden}: {text_json}"
        );
    }
    assert_eq!(text_json["sealed"], json!(true));

    let media = by_id[media_id.as_str()];
    assert_eq!(media.sealed, Some(true));
    assert_eq!(media.kind, MessageKind::Media, "coarse outer kind only");
    assert_eq!(media.text, None);
    assert_eq!(media.attachments, None, "no download metadata while sealed");
    let media_json = serde_json::to_value(media).expect("json");
    assert!(media_json.get("attachments").is_none());
    assert!(media_json.get("text").is_none());

    let placeholder = by_id[poison_id_text.as_str()];
    assert_eq!(placeholder.undecodable, Some(true));
    assert_eq!(placeholder.sealed, None, "placeholders stay system rows");
    assert_eq!(placeholder.text, None);

    // Enabled path is the old shape: content, no sealed flag.
    set_auto_decrypt_messages(&harness, true);
    let enabled = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 10,
        })
        .expect("list enabled");
    let by_id: std::collections::HashMap<_, _> = enabled
        .messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();
    let text = by_id[text_id_text.as_str()];
    assert_eq!(text.sealed, None);
    assert_eq!(text.text.as_deref(), Some("secret body"));
    assert!(
        serde_json::to_value(text)
            .expect("json")
            .get("sealed")
            .is_none()
    );
    let media = by_id[media_id.as_str()];
    assert_eq!(media.sealed, None);
    assert!(
        media
            .attachments
            .as_ref()
            .is_some_and(|items| items.len() == 1)
    );
    assert_eq!(by_id[poison_id_text.as_str()].undecodable, Some(true));
}

#[tokio::test]
async fn message_reveal_decrypts_one_row_without_mutating_state_or_leaking_misses() {
    let harness = harness("delayed-reveal", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let text_id = [0x72u8; 16];
    let text_id_text = http::base64url_encode(&text_id);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        text_id,
        "reveal secret",
        5,
    ));
    let (media_bytes, _) = inbound_media_object(&harness);
    harness
        .service
        .apply_inbound(&media_bytes, 6)
        .expect("media");
    let media_id = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT id FROM messages WHERE kind = 2 ORDER BY local_seq LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )?)
        })
        .expect("media id");
    let poison_id = [0xC2u8; 16];
    let poison_id_text = http::base64url_encode(&poison_id);
    let poison = seal_poison_inbound(&harness, &peer_key, &peer_address, poison_id);
    harness
        .service
        .apply_inbound(&poison, 7)
        .expect("placeholder");

    // Accepted conversations allow both inbound and outbound rows.
    harness.mock.push_fn(accepted(30));
    harness
        .service
        .message_send(send_request(
            &peer_address,
            "client-reveal-out",
            "outbound secret",
        ))
        .await
        .expect("send outbound");
    let outbound_id = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 20,
        })
        .expect("list for outbound id")
        .messages
        .into_iter()
        .find(|message| message.text.as_deref() == Some("outbound secret"))
        .expect("outbound row")
        .id;
    let unknown_id = [0x7Eu8; 16];
    let unknown_id_text = http::base64url_encode(&unknown_id);
    let unknown = seal_unsupported_inbound(&harness, &peer_key, &peer_address, unknown_id);
    harness
        .service
        .apply_inbound(&unknown, 14)
        .expect("unknown inbound");
    let requests_before_reveal = harness.mock.requests().len();

    #[allow(clippy::type_complexity)]
    let states = |id: &str| -> (
        Option<i64>,
        i64,
        String,
        i64,
        i64,
        Option<i64>,
        Option<i64>,
        Option<Vec<u8>>,
        Option<Vec<u8>>,
    ) {
        harness
            .service
            .db()
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT read_at, unread, status, sent_at, local_seq, expire_at, deleted_at, \
                     envelope, local_blob FROM messages WHERE id = ?1",
                    [id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                            row.get(6)?,
                            row.get(7)?,
                            row.get(8)?,
                        ))
                    },
                )?)
            })
            .expect("row state")
    };
    let before = states(&text_id_text);
    let outbound_before = states(&outbound_id);
    let events_before = harness.events.events().len();

    let revealed = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: text_id_text.clone(),
        })
        .expect("reveal text");
    assert_eq!(revealed.id, text_id_text);
    assert_eq!(revealed.kind, MessageKind::Text);
    assert_eq!(revealed.text.as_deref(), Some("reveal secret"));
    assert_eq!(revealed.attachments, None);
    let debug = format!("{revealed:?}");
    assert!(!debug.contains("reveal secret"));
    assert_eq!(states(&text_id_text), before, "reveal is read-only");
    assert_eq!(
        harness.events.events().len(),
        events_before,
        "reveal emits no events"
    );

    let outbound = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: outbound_id.clone(),
        })
        .expect("reveal outbound");
    assert_eq!(outbound.text.as_deref(), Some("outbound secret"));
    assert_eq!(states(&outbound_id), outbound_before);

    let media = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: media_id.clone(),
        })
        .expect("reveal media");
    assert_eq!(media.kind, MessageKind::Media);
    assert!(
        media
            .attachments
            .as_ref()
            .is_some_and(|items| items.len() == 1)
    );
    let media_json = serde_json::to_value(&media).expect("json");
    assert!(media_json.get("status").is_none());
    assert!(media_json.get("sentAt").is_none());
    assert!(media_json.get("localSeq").is_none());

    // Unknown inner kinds keep their existing representation on reveal.
    let unknown_revealed = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: unknown_id_text.clone(),
        })
        .expect("reveal unknown kind");
    assert_eq!(
        unknown_revealed.kind,
        MessageKind::Unknown { inner_kind: 99 }
    );
    assert_eq!(unknown_revealed.text, None);
    assert_eq!(unknown_revealed.attachments, None);

    // Invalid input vs. existence-hiding NOT_FOUND.
    let bad_address = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: "not-an-address".into(),
            message_id: text_id_text.clone(),
        })
        .expect_err("bad address");
    assert_eq!(bad_address.code, ErrorCode::InvalidInput);
    let bad_id = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: "short".into(),
        })
        .expect_err("bad id");
    assert_eq!(bad_id.code, ErrorCode::InvalidInput);
    let missing = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: http::base64url_encode(&[0x9Au8; 16]),
        })
        .expect_err("missing id");
    assert_eq!(missing.code, ErrorCode::NotFound);

    // A different accepted peer cannot read this peer's message.
    let (_, other_peer) = peer_with([0x33; 16]);
    harness
        .service
        .set_relation(&other_peer, "accepted", None, None)
        .expect("accept other");
    let wrong_peer = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: other_peer,
            message_id: text_id_text.clone(),
        })
        .expect_err("wrong peer");
    assert_eq!(wrong_peer.code, ErrorCode::NotFound);

    // Requested relation: only the current latest inbound text preview row is
    // revealable; an older row and an outbound row are NOT_FOUND.
    let (unaccepted_key, unaccepted_peer) = peer_with([0x44; 16]);
    let older_id = [0x73u8; 16];
    let older_id_text = http::base64url_encode(&older_id);
    assert!(apply_inbound_text_from(
        &harness,
        &unaccepted_key,
        &unaccepted_peer,
        older_id,
        "older pending secret",
        8,
    ));
    let latest_id = [0x7Au8; 16];
    let latest_id_text = http::base64url_encode(&latest_id);
    assert!(apply_inbound_text_from(
        &harness,
        &unaccepted_key,
        &unaccepted_peer,
        latest_id,
        "latest pending secret",
        9,
    ));
    let preview = harness
        .service
        .latest_inbound_preview(&unaccepted_peer)
        .expect("requested preview");
    assert_eq!(preview.0, latest_id_text, "latest inbound text row");
    let preview_revealed = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: unaccepted_peer.clone(),
            message_id: latest_id_text.clone(),
        })
        .expect("requested preview row reveal");
    assert_eq!(
        preview_revealed.text.as_deref(),
        Some("latest pending secret")
    );
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: unaccepted_peer.clone(),
                message_id: older_id_text,
            })
            .expect_err("older request row")
            .code,
        ErrorCode::NotFound
    );
    let pending_outbound_id = http::base64url_encode(&[0x7Bu8; 16]);
    insert_test_message_row(
        &harness,
        &pending_outbound_id,
        &unaccepted_peer,
        rows::DIRECTION_OUT,
        99,
        None,
        true,
    );
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: unaccepted_peer.clone(),
                message_id: pending_outbound_id,
            })
            .expect_err("requested outbound row")
            .code,
        ErrorCode::NotFound
    );
    let pending_media_id = http::base64url_encode(&[0x7Fu8; 16]);
    insert_test_message_row(
        &harness,
        &pending_media_id,
        &unaccepted_peer,
        rows::DIRECTION_IN,
        101,
        None,
        true,
    );
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET kind = 2 WHERE id = ?1",
                [pending_media_id.as_str()],
            )?;
            Ok(())
        })
        .expect("mark requested media row");
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: unaccepted_peer,
                message_id: pending_media_id,
            })
            .expect_err("requested media row")
            .code,
        ErrorCode::NotFound
    );

    // Blocked (local overlay over an accepted relation) and rejected peers
    // both return NOT_FOUND without leaking the stored row.
    let (blocked_key, blocked_peer) = peer_with([0x55; 16]);
    harness
        .service
        .set_relation(&blocked_peer, "accepted", None, None)
        .expect("accept blocked");
    let blocked_id = [0x7Cu8; 16];
    let blocked_id_text = http::base64url_encode(&blocked_id);
    assert!(apply_inbound_text_from(
        &harness,
        &blocked_key,
        &blocked_peer,
        blocked_id,
        "blocked secret",
        10,
    ));
    set_local_block_direct(&harness, &blocked_peer, 1_000, false);
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: blocked_peer,
                message_id: blocked_id_text,
            })
            .expect_err("blocked")
            .code,
        ErrorCode::NotFound
    );
    let (rejected_key, rejected_peer) = peer_with([0x66; 16]);
    harness
        .service
        .set_relation(&rejected_peer, "rejected", None, None)
        .expect("reject");
    let rejected_id = [0x7Du8; 16];
    let rejected_id_text = http::base64url_encode(&rejected_id);
    assert!(apply_inbound_text_from(
        &harness,
        &rejected_key,
        &rejected_peer,
        rejected_id,
        "rejected secret",
        11,
    ));
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: rejected_peer,
                message_id: rejected_id_text,
            })
            .expect_err("rejected")
            .code,
        ErrorCode::NotFound
    );

    // Deleted, expired and placeholder rows in an accepted chat all look like
    // NOT_FOUND.
    let deleted_id = [0x74u8; 16];
    let deleted_id_text = http::base64url_encode(&deleted_id);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        deleted_id,
        "deleted secret",
        12,
    ));
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET deleted_at = 1 WHERE id = ?1",
                [deleted_id_text.as_str()],
            )?;
            Ok(())
        })
        .expect("mark deleted");
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: peer_address.clone(),
                message_id: deleted_id_text,
            })
            .expect_err("deleted")
            .code,
        ErrorCode::NotFound
    );
    let expired_id = [0x75u8; 16];
    let expired_id_text = http::base64url_encode(&expired_id);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        expired_id,
        "expired secret",
        13,
    ));
    set_row_expire_at(&harness, &expired_id_text, 1);
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: peer_address.clone(),
                message_id: expired_id_text,
            })
            .expect_err("expired")
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: peer_address.clone(),
                message_id: poison_id_text,
            })
            .expect_err("placeholder")
            .code,
        ErrorCode::NotFound
    );

    assert_eq!(
        harness.mock.requests().len(),
        requests_before_reveal,
        "revealing never triggers network requests or media downloads"
    );

    // Locked vault wins over every other validation and returns VAULT_LOCKED.
    harness.vault.lock().expect("lock");
    let locked = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address,
            message_id: text_id_text,
        })
        .expect_err("locked");
    assert_eq!(locked.code, ErrorCode::VaultLocked);
    let locked_invalid = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: "bad".into(),
            message_id: "short".into(),
        })
        .expect_err("locked wins");
    assert_eq!(locked_invalid.code, ErrorCode::VaultLocked);
}

#[tokio::test]
async fn request_list_withholds_preview_but_keeps_filter_and_preview_message_id() {
    let harness = harness("delayed-request-list", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    let (peer2_key, peer2_address) = peer_with([0x33; 16]);
    let (_, peer3_address) = peer_with([0x44; 16]);
    let id1 = [0x76u8; 16];
    let id1_text = http::base64url_encode(&id1);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        id1,
        "visit https://bit.ly/x",
        5,
    ));
    let id2 = [0x77u8; 16];
    let id2_text = http::base64url_encode(&id2);
    assert!(apply_inbound_text_from(
        &harness,
        &peer2_key,
        &peer2_address,
        id2,
        "bit.ly.evil.com",
        6,
    ));
    let req1 = http::base64url_encode(&[0xA1u8; 16]);
    let req2 = http::base64url_encode(&[0xA2u8; 16]);
    let req3 = http::base64url_encode(&[0xA3u8; 16]);
    let server = json!({"requests": [
        {"id": req1, "peer": peer_address, "receivedAt": 10u64},
        {"id": req2, "peer": peer2_address, "receivedAt": 11u64},
        {"id": req3, "peer": peer3_address, "receivedAt": 12u64},
    ]})
    .to_string()
    .into_bytes();

    set_auto_decrypt_messages(&harness, false);
    harness.mock.push(200, server.clone());
    let listed = harness.service.request_list().await.expect("off list");
    let by_peer: std::collections::HashMap<_, _> = listed
        .requests
        .iter()
        .map(|request| (request.peer.as_str(), request))
        .collect();
    let first = by_peer[peer_address.as_str()];
    assert_eq!(first.preview, None, "off withholds plaintext");
    assert_eq!(first.preview_message_id.as_deref(), Some(id1_text.as_str()));
    assert_ne!(first.preview_message_id.as_deref(), Some(req1.as_str()));
    assert!(first.filtered, "spam verdict still computed internally");
    let second = by_peer[peer2_address.as_str()];
    assert_eq!(second.preview, None);
    assert_eq!(
        second.preview_message_id.as_deref(),
        Some(id2_text.as_str())
    );
    assert!(!second.filtered, "bit.ly.evil.com is not bit.ly");
    let third = by_peer[peer3_address.as_str()];
    assert_eq!(third.preview, None);
    assert_eq!(third.preview_message_id, None);
    assert!(!third.filtered);

    set_auto_decrypt_messages(&harness, true);
    harness.mock.push(200, server);
    let listed = harness.service.request_list().await.expect("on list");
    let by_peer: std::collections::HashMap<_, _> = listed
        .requests
        .iter()
        .map(|request| (request.peer.as_str(), request))
        .collect();
    let first = by_peer[peer_address.as_str()];
    assert_eq!(first.preview.as_deref(), Some("visit https://bit.ly/x"));
    assert_eq!(first.preview_message_id.as_deref(), Some(id1_text.as_str()));
    assert!(first.filtered);
    let second = by_peer[peer2_address.as_str()];
    assert_eq!(second.preview.as_deref(), Some("bit.ly.evil.com"));
    assert!(!second.filtered);
    assert_eq!(by_peer[peer3_address.as_str()].preview, None);
}

#[test]
fn conversation_summary_omits_last_preview_when_auto_decrypt_is_off() {
    let harness = harness("delayed-conversation-preview", false);
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        [0x78u8; 16],
        "conversation preview",
        5,
    ));
    let enabled = harness
        .service
        .conversation_list()
        .expect("enabled conversations");
    assert_eq!(
        enabled.conversations[0].last_preview.as_deref(),
        Some("conversation preview")
    );
    assert!(enabled.conversations[0].last_message_status.is_some());

    set_auto_decrypt_messages(&harness, false);
    let disabled = harness
        .service
        .conversation_list()
        .expect("disabled conversations");
    assert_eq!(disabled.conversations[0].last_preview, None);
    assert!(disabled.conversations[0].last_message_status.is_some());
    assert_eq!(
        harness
            .service
            .conversation_summary(&peer_address)
            .expect("summary")
            .last_preview,
        None
    );
}

#[tokio::test]
async fn corrupt_settings_fail_closed_for_messaging_and_recover_on_explicit_save() {
    let harness = harness_with_broken_settings("delayed-broken-settings", true);
    let store = harness.service.settings_store();
    assert!(store.settings_get_result().is_err());
    assert!(!store.auto_decrypt_messages_enabled());

    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let inbound_id = [0x79u8; 16];
    let inbound_id_text = http::base64url_encode(&inbound_id);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        inbound_id,
        "gift card secret",
        5,
    ));

    let sealed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list must not fail on broken settings");
    assert_eq!(sealed.messages.len(), 1);
    assert_eq!(sealed.messages[0].sealed, Some(true));
    assert_eq!(sealed.messages[0].text, None);

    let conversation = harness
        .service
        .conversation_summary(&peer_address)
        .expect("summary must not fail");
    assert_eq!(conversation.last_preview, None);

    let req_id = http::base64url_encode(&[0xA4u8; 16]);
    let server = json!({"requests": [{"id": req_id, "peer": peer_address, "receivedAt": 10u64}]})
        .to_string()
        .into_bytes();
    harness.mock.push(200, server.clone());
    let requests = harness
        .service
        .request_list()
        .await
        .expect("request list must not fail on broken settings");
    assert_eq!(requests.requests[0].preview, None);
    assert_eq!(
        requests.requests[0].preview_message_id.as_deref(),
        Some(inbound_id_text.as_str())
    );
    assert!(requests.requests[0].filtered);

    // Explicit user save recovers the store and normal plaintext behavior.
    set_auto_decrypt_messages(&harness, true);
    assert!(store.auto_decrypt_messages_enabled());
    let open = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("list after recovery");
    assert_eq!(open.messages[0].sealed, None);
    assert_eq!(open.messages[0].text.as_deref(), Some("gift card secret"));
    assert_eq!(
        harness
            .service
            .conversation_summary(&peer_address)
            .expect("summary after recovery")
            .last_preview
            .as_deref(),
        Some("gift card secret")
    );
    harness.mock.push(200, server);
    let requests = harness
        .service
        .request_list()
        .await
        .expect("recovered list");
    assert_eq!(
        requests.requests[0].preview.as_deref(),
        Some("gift card secret")
    );
    assert!(requests.requests[0].filtered);
}

#[tokio::test]
async fn ownership_check_posts_ids_and_decodes_statuses() {
    let harness = harness("membership-ownership-check-ok", true);
    login(&harness).await;
    harness.mock.push(
        200,
        json!({
            "results": [
                { "originalTransactionId": "2000000123", "status": "owned_current" },
                { "originalTransactionId": "2000000124", "status": "bound_other" },
                { "originalTransactionId": "2000000125", "status": "unbound" },
            ]
        })
        .to_string()
        .into_bytes(),
    );
    let result = harness
        .service
        .membership_ownership_check(vec![
            " 2000000123 ".to_owned(),
            "2000000124".to_owned(),
            "2000000125".to_owned(),
        ])
        .await
        .expect("ownership check");
    assert_eq!(result.results.len(), 3);
    assert_eq!(
        result.results[0].status,
        super::membership::OwnershipCheckStatus::OwnedCurrent
    );
    assert_eq!(
        result.results[1].status,
        super::membership::OwnershipCheckStatus::BoundOther
    );
    assert_eq!(
        result.results[2].status,
        super::membership::OwnershipCheckStatus::Unbound
    );
    let requests = harness.mock.requests();
    let request = requests.last().expect("request");
    assert_eq!(request.method, super::transport::HttpMethod::Post);
    assert!(request
        .url
        .ends_with("/v1/membership/appstore/ownership-check"));
    assert!(request.bearer.is_some());
    let body: Value =
        serde_json::from_slice(request.body.as_deref().expect("body")).expect("json body");
    assert_eq!(
        body,
        json!({ "originalTransactionIds": ["2000000123", "2000000124", "2000000125"] })
    );
}

#[tokio::test]
async fn ownership_check_maps_server_and_transport_errors() {
    let test_harness = harness("membership-ownership-check-errors", true);
    login(&test_harness).await;

    test_harness.mock.push_response(HttpResponse {
        status: 400,
        body: br#"{"error":{"code":"invalid_transaction"}}"#.to_vec(),
        retry_after_ms: None,
    });
    let error = test_harness
        .service
        .membership_ownership_check(vec!["123".to_owned()])
        .await
        .expect_err("invalid transaction");
    assert_eq!(error.code, ErrorCode::InvalidInput);

    test_harness.mock.push_response(HttpResponse {
        status: 400,
        body: br#"{"error":{"code":"invalid_request"}}"#.to_vec(),
        retry_after_ms: None,
    });
    let error = test_harness
        .service
        .membership_ownership_check(vec!["123".to_owned()])
        .await
        .expect_err("invalid request");
    assert_eq!(error.code, ErrorCode::InvalidInput);

    let auth_harness = harness("membership-ownership-check-401", true);
    login(&auth_harness).await;
    auth_harness.mock.push_response(HttpResponse {
        status: 401,
        body: br#"{"error":{"code":"unauthorized"}}"#.to_vec(),
        retry_after_ms: None,
    });
    auth_harness.mock.push_response(HttpResponse {
        status: 401,
        body: br#"{"error":{"code":"unauthorized"}}"#.to_vec(),
        retry_after_ms: None,
    });
    let error = auth_harness
        .service
        .membership_ownership_check(vec!["123".to_owned()])
        .await
        .expect_err("unauthorized");
    assert_eq!(error.code, ErrorCode::AuthFailed);

    test_harness.mock.push_response(HttpResponse {
        status: 429,
        body: br#"{"error":{"code":"rate_limited"}}"#.to_vec(),
        retry_after_ms: Some(1_500),
    });
    let error = test_harness
        .service
        .membership_ownership_check(vec!["123".to_owned()])
        .await
        .expect_err("rate limited");
    assert_eq!(error.code, ErrorCode::RateLimited);
    assert_eq!(error.retry_after_ms, Some(1_500));

    test_harness.mock.push_response(HttpResponse {
        status: 503,
        body: br#"{"error":{"code":"appstore_unavailable"}}"#.to_vec(),
        retry_after_ms: Some(2_000),
    });
    let error = test_harness
        .service
        .membership_ownership_check(vec!["123".to_owned()])
        .await
        .expect_err("appstore unavailable");
    assert_eq!(error.code, ErrorCode::AppstoreUnavailable);
    assert_eq!(error.retry_after_ms, Some(2_000));

    test_harness.mock.push_response(HttpResponse {
        status: 500,
        body: br#"{"error":{"code":"internal"}}"#.to_vec(),
        retry_after_ms: None,
    });
    let error = test_harness
        .service
        .membership_ownership_check(vec!["123".to_owned()])
        .await
        .expect_err("internal");
    assert_eq!(error.code, ErrorCode::Internal);

    test_harness
        .mock
        .push_error(TransportError::Offline);
    let error = test_harness
        .service
        .membership_ownership_check(vec!["123".to_owned()])
        .await
        .expect_err("offline");
    assert_eq!(error.code, ErrorCode::Network);
}

#[tokio::test]
async fn ownership_check_rejects_invalid_batch_without_request() {
    let harness = harness("membership-ownership-check-validation", true);
    login(&harness).await;
    let before = harness.mock.requests().len();
    for ids in [
        vec![],
        vec!["1".to_owned(); 5],
        vec!["".to_owned()],
        vec!["12x".to_owned()],
        vec!["1".repeat(65)],
    ] {
        let error = harness
            .service
            .membership_ownership_check(ids)
            .await
            .expect_err("invalid batch");
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }
    assert_eq!(harness.mock.requests().len(), before);
}

#[tokio::test]
async fn message_list_received_at_matrix_gates_direction_status_and_value() {
    let harness = harness("received-at-matrix", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    let mut ids = Vec::new();
    for index in 0..7u64 {
        harness.mock.push_fn(accepted(20 + index));
        let response = harness
            .service
            .message_send(send_request(
                &peer_address,
                &format!("client-ra-{index}"),
                &format!("body {index}"),
            ))
            .await
            .expect("send");
        ids.push(response.id);
    }
    let set_row = |id: &str, status: &str, received_at: Option<i64>| {
        harness
            .service
            .db()
            .with_connection(|connection| {
                Ok(connection.execute(
                    "UPDATE messages SET status = ?2, received_at = ?3 WHERE id = ?1",
                    rusqlite::params![id, status, received_at],
                )? > 0)
            })
            .expect("update row");
    };

    // ids[0] stays sent with the server's received_at; ids[1] reaches
    // delivered through a receipt while keeping received_at.
    harness
        .service
        .apply_receipt(&ids[1], DeliveryStatus::Delivered)
        .expect("delivered receipt");
    // Receipt-only delivered row: no server acceptance time was ever stored.
    set_row(&ids[2], "sent", None);
    harness
        .service
        .apply_receipt(&ids[2], DeliveryStatus::Delivered)
        .expect("receipt-only delivered");
    // Stale received_at values on non-accepted/terminal rows must not leak.
    set_row(&ids[3], "sending", Some(777));
    set_row(&ids[4], "failed", Some(888));
    set_row(&ids[5], "expired", Some(999));
    set_row(&ids[6], "mystery-status", Some(444));

    // Inbound rows never expose received_at, even if the column holds a value
    // and their stored status is "delivered".
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let inbound_id = [0x5Au8; 16];
    let inbound_id_text = http::base64url_encode(&inbound_id);
    assert!(apply_inbound_text_from(
        &harness,
        &peer_key,
        &peer_address,
        inbound_id,
        "inbound body",
        30,
    ));
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.execute(
                "UPDATE messages SET received_at = 12345 WHERE id = ?1",
                [inbound_id_text.as_str()],
            )? > 0)
        })
        .expect("seed inbound received_at");

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 50,
        })
        .expect("list");
    let by_id: std::collections::HashMap<_, _> = listed
        .messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();

    let sent = by_id[ids[0].as_str()];
    assert_eq!(sent.status, MessageStatus::Sent);
    assert_eq!(sent.received_at, Some(100));

    let delivered = by_id[ids[1].as_str()];
    assert_eq!(delivered.status, MessageStatus::Delivered);
    assert_eq!(delivered.received_at, Some(100));

    let receipt_only = by_id[ids[2].as_str()];
    assert_eq!(receipt_only.status, MessageStatus::Delivered);
    assert_eq!(receipt_only.received_at, None);

    let sending = by_id[ids[3].as_str()];
    assert_eq!(sending.status, MessageStatus::Sending);
    assert_eq!(sending.received_at, None, "stale sending value is hidden");

    let failed = by_id[ids[4].as_str()];
    assert_eq!(failed.status, MessageStatus::Failed);
    assert_eq!(failed.received_at, None, "stale failed value is hidden");

    let expired = by_id[ids[5].as_str()];
    assert_eq!(expired.status, MessageStatus::Expired);
    assert_eq!(expired.received_at, None, "stale expired value is hidden");

    let unknown_status = by_id[ids[6].as_str()];
    assert_eq!(unknown_status.status, MessageStatus::Failed);
    assert_eq!(unknown_status.received_at, None);

    let inbound = by_id[inbound_id_text.as_str()];
    assert_eq!(inbound.direction, MessageDirection::In);
    assert_eq!(inbound.status, MessageStatus::Delivered);
    assert_eq!(inbound.received_at, None, "inbound rows never expose it");

    // Serialization: the field appears as camelCase only when gated in.
    let sent_json = serde_json::to_value(sent).expect("json");
    assert_eq!(sent_json["receivedAt"], json!(100));
    let receipt_only_json = serde_json::to_value(receipt_only).expect("json");
    assert!(receipt_only_json.get("receivedAt").is_none());
    let inbound_json = serde_json::to_value(inbound).expect("json");
    assert!(inbound_json.get("receivedAt").is_none());
    assert!(inbound_json.get("replyTo").is_none());

    // Same unit as sent_at: epoch milliseconds, surfaced verbatim.
    let stored_ms = 1_700_000_000_123_i64;
    set_row(&ids[0], "sent", Some(stored_ms));
    let listed_ms = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 50,
        })
        .expect("list ms");
    let sent_ms = listed_ms
        .messages
        .iter()
        .find(|message| message.id == ids[0])
        .expect("sent row");
    assert_eq!(sent_ms.received_at, Some(1_700_000_000_123));

    // Delayed decrypt (auto-decrypt off): sealed rows keep the gated value
    // without their content; inbound rows still omit it.
    set_auto_decrypt_messages(&harness, false);
    let sealed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 50,
        })
        .expect("list sealed");
    let sealed_by_id: std::collections::HashMap<_, _> = sealed
        .messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();
    let sealed_sent = sealed_by_id[ids[0].as_str()];
    assert_eq!(sealed_sent.sealed, Some(true));
    assert_eq!(sealed_sent.text, None);
    assert_eq!(sealed_sent.received_at, Some(1_700_000_000_123));
    let sealed_delivered = sealed_by_id[ids[1].as_str()];
    assert_eq!(sealed_delivered.sealed, Some(true));
    assert_eq!(sealed_delivered.received_at, Some(100));
    assert_eq!(sealed_by_id[ids[2].as_str()].received_at, None);
    let sealed_inbound = sealed_by_id[inbound_id_text.as_str()];
    assert_eq!(sealed_inbound.sealed, Some(true));
    assert_eq!(sealed_inbound.received_at, None);

    // Re-enabling auto-decrypt restores text and keeps the same gated value.
    set_auto_decrypt_messages(&harness, true);
    let plain = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address,
            before_seq: None,
            limit: 50,
        })
        .expect("list plain");
    let plain_sent = plain
        .messages
        .iter()
        .find(|message| message.id == ids[0])
        .expect("plain sent");
    assert_eq!(plain_sent.text.as_deref(), Some("body 0"));
    assert_eq!(plain_sent.received_at, Some(1_700_000_000_123));
}

#[tokio::test]
async fn stored_message_debug_redacts_id_peer_and_client_id_and_prints_received_at() {
    let harness = harness("stored-debug-redaction", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push_fn(accepted(5));
    let response = harness
        .service
        .message_send(send_request(
            &peer_address,
            "client-debug-secret",
            "debug secret body",
        ))
        .await
        .expect("send");
    let stored = harness
        .service
        .db()
        .with_connection(|connection| {
            let sql = format!(
                "SELECT {} FROM messages WHERE id = ?1",
                super::db::MESSAGE_COLUMNS
            );
            Ok(connection.query_row(
                &sql,
                [response.id.as_str()],
                super::db::StoredMessage::read,
            )?)
        })
        .expect("stored row");
    assert_eq!(stored.received_at, Some(100));
    let debug = format!("{stored:?}");
    assert!(!debug.contains(&response.id), "raw id leaked: {debug}");
    assert!(
        !debug.contains(&peer_address),
        "raw peer address leaked: {debug}"
    );
    assert!(
        !debug.contains("client-debug-secret"),
        "raw client_id leaked: {debug}"
    );
    assert!(
        !debug.contains("debug secret body"),
        "plaintext leaked: {debug}"
    );
    assert!(debug.contains("id: \"<id>\""), "debug: {debug}");
    assert!(debug.contains("peer: \"<redacted>\""), "debug: {debug}");
    assert!(
        debug.contains("client_id: Some(\"<id>\")"),
        "debug: {debug}"
    );
    assert!(debug.contains("received_at: Some(100)"), "debug: {debug}");
}

// ---------------------------------------------------------------------------
// Long-press reply: inner `r`, send target validation, retry/list/reveal.
// ---------------------------------------------------------------------------

fn send_request_with_reply(
    peer_address: &str,
    client_id: &str,
    text: &str,
    reply_to: Option<&str>,
) -> MessageSendRequest {
    let mut request = send_request(peer_address, client_id, text);
    request.reply_to = reply_to.map(str::to_owned);
    request
}

async fn assert_reply_rejected(
    harness: &Harness,
    peer_address: &str,
    client_id: &str,
    reply_to: Option<&str>,
    label: &str,
) {
    let error = harness
        .service
        .message_send(send_request_with_reply(
            peer_address,
            client_id,
            "reply body",
            reply_to,
        ))
        .await
        .expect_err(&format!("{label} must be rejected"));
    assert_eq!(error.code, ErrorCode::InvalidInput, "{label}: {error:?}");
    let created: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COUNT(*) FROM messages WHERE client_id = ?1",
                [client_id],
                |row| row.get(0),
            )?)
        })
        .expect("count outbound");
    assert_eq!(created, 0, "{label} must not insert a row");
}

fn outbound_id_for_client(harness: &Harness, peer_address: &str, client_id: &str) -> String {
    harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT message_id FROM client_id_map WHERE peer = ?1 AND client_id = ?2",
                rusqlite::params![peer_address, client_id],
                |row| row.get::<_, String>(0),
            )?)
        })
        .expect("outbound id for client")
}

fn set_message_field(harness: &Harness, id: &str, assignment: &str, value: &str) {
    let sql = format!("UPDATE messages SET {assignment} = ?2 WHERE id = ?1");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(&sql, rusqlite::params![id, value])?;
            Ok(())
        })
        .expect("update message field");
}

fn set_message_status(harness: &Harness, id: &str, status: &str) {
    set_message_field(harness, id, "status", status);
}

fn set_message_expire_at(harness: &Harness, id: &str, expire_at: Option<i64>) {
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET expire_at = ?2 WHERE id = ?1",
                rusqlite::params![id, expire_at],
            )?;
            Ok(())
        })
        .expect("set expire_at");
}

fn inbound_text_with_reply(
    harness: &Harness,
    peer_key: &KeyPair,
    address: &str,
    id: [u8; 16],
    text: &str,
    reply_to: Option<&[u8; 16]>,
    server_seq: u64,
) -> bool {
    let inner = envelope::text_inner_with_reply(text, None, None, reply_to);
    let bytes = seal_with_inner(harness, peer_key, address, id, envelope::KIND_TEXT, &inner);
    harness
        .service
        .apply_inbound(&bytes, server_seq)
        .expect("apply inbound reply text")
        .is_some()
}

fn inbound_media_with_reply(
    harness: &Harness,
    media_id: &str,
    tag: u8,
    reply_to: [u8; 16],
) -> Vec<u8> {
    let (peer_key, peer_address) = peer();
    let key = [0x45u8; 32];
    let sealed = keel_core::media_stream::encrypt(&key, &[8u8; 5], |_, _| {}).expect("encrypt");
    let attachment = envelope::InnerAttachment {
        attachment_id: format!("att-{tag:02x}"),
        variant: 0,
        media_id: media_id.into(),
        content_key: key,
        header: sealed.header.to_vec(),
        ciphertext_size: sealed.ciphertext.len() as u64,
        plaintext_sha256: Some(sealed.plaintext_sha256),
        mime: "image/jpeg".into(),
        width: None,
        height: None,
        duration_ms: None,
        filename: None,
        chunk_bytes: sealed.chunk_bytes,
        chunks: sealed.chunks,
    };
    let inner = envelope::media_inner_with_reply(
        envelope::INNER_IMAGE,
        Some("reply media"),
        std::slice::from_ref(&attachment),
        None,
        None,
        Some(&reply_to),
    );
    seal_with_inner(
        harness,
        &peer_key,
        &peer_address,
        [tag; 16],
        envelope::KIND_MEDIA,
        &inner,
    )
}

#[tokio::test]
async fn reply_send_accepts_peer_self_media_and_status_targets_and_preserves_r() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock("reply-send-valid", true, clock.clone());
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    // Peer inbound text target.
    let peer_target = [0xD1u8; 16];
    let peer_target_text = http::base64url_encode(&peer_target);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        peer_target,
        "target text",
        None,
        20,
    ));
    harness.mock.push_fn(accepted(21));
    let reply = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "reply-peer",
            "reply to peer",
            Some(&peer_target_text),
        ))
        .await
        .expect("reply to peer");
    assert_eq!(reply.status, MessageStatus::Sent);
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("reply request");
    let parsed = open_text_inner(&harness, &request);
    assert_eq!(parsed.payload, envelope::InnerPayload::Text("reply to peer".into()));
    assert_eq!(parsed.reply_to, Some(peer_target));

    // Self target: send a normal message, then reply to our own message.
    harness.mock.push_fn(accepted(22));
    let own_target = harness
        .service
        .message_send(send_request(&peer_address, "own-target", "mine"))
        .await
        .expect("own target")
        .id;
    let own_target_bytes: [u8; 16] = rows::parse_message_id(&own_target).expect("own id");
    harness.mock.push_fn(accepted(23));
    harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "reply-self",
            "reply to self",
            Some(&own_target),
        ))
        .await
        .expect("reply to self");
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("self reply request");
    let parsed = open_text_inner(&harness, &request);
    assert_eq!(parsed.reply_to, Some(own_target_bytes));

    // Valid target statuses sending/sent/delivered/failed, future expiry, null
    // expiry and sealed target all remain replyable.
    harness.mock.push_fn(accepted(24));
    let status_target = harness
        .service
        .message_send(send_request(&peer_address, "status-target", "status"))
        .await
        .expect("status target")
        .id;
    for (index, status) in ["sending", "sent", "delivered", "failed"].iter().enumerate() {
        set_message_status(&harness, &status_target, status);
        harness.mock.push_fn(accepted(30 + index as u64));
        harness
            .service
            .message_send(send_request_with_reply(
                &peer_address,
                &format!("reply-status-{status}"),
                "status reply",
                Some(&status_target),
            ))
            .await
            .unwrap_or_else(|error| panic!("status {status} must be allowed: {error:?}"));
    }
    set_message_expire_at(&harness, &status_target, Some(1_700_000_000_000 + 10_000));
    harness.mock.push_fn(accepted(40));
    harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "reply-future-expiry",
            "future expiry",
            Some(&status_target),
        ))
        .await
        .expect("future expiry target");
    set_message_expire_at(&harness, &status_target, None);
    harness.mock.push_fn(accepted(41));
    harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "reply-null-expiry",
            "null expiry",
            Some(&status_target),
        ))
        .await
        .expect("null expiry target");
    set_auto_decrypt_messages(&harness, false);
    harness.mock.push_fn(accepted(42));
    harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "reply-sealed-target",
            "sealed target reply",
            Some(&status_target),
        ))
        .await
        .expect("sealed target");
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("sealed target reply request");
    let parsed = open_text_inner(&harness, &request);
    assert_eq!(
        parsed.reply_to.as_ref().map(rows::message_id_text),
        Some(status_target.clone())
    );
    set_auto_decrypt_messages(&harness, true);

    // Inbound media target.
    let media_bytes = inbound_media_object_for(&harness, "media-target", 0xD4);
    harness
        .service
        .apply_inbound(&media_bytes.0, 50)
        .expect("media target inbound");
    let media_target = http::base64url_encode(&[0xD4u8; 16]);
    harness.mock.push_fn(accepted(51));
    harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "reply-media-target",
            "reply to media",
            Some(&media_target),
        ))
        .await
        .expect("media target reply");
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("media target reply request");
    let parsed = open_text_inner(&harness, &request);
    assert_eq!(
        parsed.reply_to.as_ref().map(rows::message_id_text),
        Some(media_target)
    );
}

#[tokio::test]
async fn media_send_with_reply_carries_r_in_the_media_inner() {
    let harness = harness("reply-send-media", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let target = [0xD5u8; 16];
    let target_text = http::base64url_encode(&target);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target,
        "media reply target",
        None,
        20,
    ));

    harness.mock.push_fn(upload_accepted);
    harness
        .service
        .media_upload(media_upload_request(&peer_address))
        .await
        .expect("upload");
    harness.mock.push_fn(accepted(21));
    harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address.clone(),
            client_id: "client-media-reply".into(),
            kind: MessageKind::Media,
            text: Some("caption".into()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-1".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-1".into(),
                preview_media_id: None,
                filename: None,
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: Some(target_text.clone()),
        })
        .await
        .expect("send media reply");

    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("media reply request");
    let wire = wire_envelope(&request);
    assert_eq!(wire.header.kind, envelope::KIND_MEDIA);
    let sender_public = harness.vault.comm_public_key().expect("own key");
    let (_, inner) = envelope::open(&peer_key, &sender_public, &wire).expect("open");
    let parsed = envelope::parse_inner_with_meta(&inner).expect("inner");
    assert!(matches!(parsed.payload, envelope::InnerPayload::Media(_)));
    assert_eq!(
        parsed.reply_to.as_ref().map(rows::message_id_text),
        Some(target_text)
    );
}

#[tokio::test]
async fn reply_send_rejects_bad_ids_and_ineligible_targets_without_network_or_rows() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock("reply-send-invalid", true, clock.clone());
    let (peer_key, peer_address) = peer();

    let ensure_inbound_target = |id: [u8; 16]| -> String {
        let text = http::base64url_encode(&id);
        assert!(inbound_text_with_reply(
            &harness,
            &peer_key,
            &peer_address,
            id,
            "target",
            None,
            100 + u64::from(id[0]),
        ));
        text
    };

    let requests_before = harness.mock.requests().len();

    // Malformed, padded, wrong length and non-canonical reply ids.
    let canonical = ensure_inbound_target([0u8; 16]);
    assert_eq!(canonical.len(), 22);
    let mut noncanonical = canonical.clone();
    noncanonical.replace_range(21..22, "B");
    let padded_one = format!("{canonical}=");
    let padded_two = format!("{canonical}==");
    let fifteen = http::base64url_encode(&[1u8; 15]);
    let seventeen = http::base64url_encode(&[1u8; 17]);
    let illegal = format!("!{}", &canonical[1..]);
    let missing = http::base64url_encode(&[0xEEu8; 16]);
    for (label, raw) in [
        ("empty", ""),
        ("short", "short"),
        ("padding-one", padded_one.as_str()),
        ("padding-two", padded_two.as_str()),
        ("length-15", fifteen.as_str()),
        ("length-17", seventeen.as_str()),
        ("illegal-char", illegal.as_str()),
        ("noncanonical-tail", noncanonical.as_str()),
        ("missing", missing.as_str()),
    ] {
        assert_reply_rejected(
            &harness,
            &peer_address,
            &format!("bad-id-{label}"),
            Some(raw),
            label,
        )
        .await;
    }

    // Cross-peer target.
    let (peer2_key, peer2_address) = peer_with([0x33u8; 16]);
    let cross_id = [0xE2u8; 16];
    let cross_text = http::base64url_encode(&cross_id);
    assert!(inbound_text_with_reply(
        &harness,
        &peer2_key,
        &peer2_address,
        cross_id,
        "other peer target",
        None,
        100 + u64::from(cross_id[0]),
    ));
    assert_reply_rejected(&harness, &peer_address, "cross-peer", Some(&cross_text), "cross-peer")
        .await;

    // Deleted target.
    let deleted_id = ensure_inbound_target([0xE3u8; 16]);
    set_message_field(&harness, &deleted_id, "deleted_at", "1");
    assert_reply_rejected(
        &harness,
        &peer_address,
        "deleted",
        Some(&deleted_id),
        "deleted",
    )
    .await;

    // Past and exact-now expiry, plus Expired status with no/future expiry.
    let past_id = ensure_inbound_target([0xE4u8; 16]);
    let now_ms = 1_700_000_000_000u64;
    set_message_expire_at(&harness, &past_id, Some(now_ms as i64 - 1));
    assert_reply_rejected(
        &harness,
        &peer_address,
        "past-expiry",
        Some(&past_id),
        "past expiry",
    )
    .await;
    let now_id = ensure_inbound_target([0xE5u8; 16]);
    set_message_expire_at(&harness, &now_id, Some(now_ms as i64));
    assert_reply_rejected(
        &harness,
        &peer_address,
        "now-expiry",
        Some(&now_id),
        "expire_at == now",
    )
    .await;
    let expired_null_id = ensure_inbound_target([0xE6u8; 16]);
    set_message_status(&harness, &expired_null_id, "expired");
    set_message_expire_at(&harness, &expired_null_id, None);
    assert_reply_rejected(
        &harness,
        &peer_address,
        "expired-null",
        Some(&expired_null_id),
        "expired null expiry",
    )
    .await;
    let expired_future_id = ensure_inbound_target([0xE7u8; 16]);
    set_message_status(&harness, &expired_future_id, "expired");
    set_message_expire_at(
        &harness,
        &expired_future_id,
        Some(now_ms as i64 + 10_000),
    );
    assert_reply_rejected(
        &harness,
        &peer_address,
        "expired-future",
        Some(&expired_future_id),
        "expired future expiry",
    )
    .await;

    // Placeholder row.
    let poison_id = [0xE8u8; 16];
    let poison_text = http::base64url_encode(&poison_id);
    let poison = seal_poison_inbound(&harness, &peer_key, &peer_address, poison_id);
    harness
        .service
        .apply_inbound(&poison, 100 + u64::from(poison_id[0]))
        .expect("poison apply");
    assert_reply_rejected(
        &harness,
        &peer_address,
        "placeholder",
        Some(&poison_text),
        "placeholder",
    )
    .await;

    // Non-placeholder row whose envelope cannot be opened.
    let undecryptable_id = [0xE9u8; 16];
    let undecryptable_text = http::base64url_encode(&undecryptable_id);
    let poison = seal_poison_inbound(&harness, &peer_key, &peer_address, undecryptable_id);
    harness
        .service
        .apply_inbound(&poison, 100 + u64::from(undecryptable_id[0]))
        .expect("undecryptable apply");
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "UPDATE messages SET inbound_placeholder = NULL WHERE id = ?1",
                [undecryptable_text.as_str()],
            )?;
            Ok(())
        })
        .expect("clear placeholder");
    assert_reply_rejected(
        &harness,
        &peer_address,
        "undecryptable",
        Some(&undecryptable_text),
        "undecryptable target",
    )
    .await;

    // Unsupported inner kind.
    let unknown_id = [0xEAu8; 16];
    let unknown_text = http::base64url_encode(&unknown_id);
    let unknown = seal_unsupported_inbound(&harness, &peer_key, &peer_address, unknown_id);
    harness
        .service
        .apply_inbound(&unknown, 100 + u64::from(unknown_id[0]))
        .expect("unknown apply");
    assert_reply_rejected(
        &harness,
        &peer_address,
        "unknown-inner",
        Some(&unknown_text),
        "unknown inner",
    )
    .await;

    // Outer row kind not text/media.
    let wrong_outer_id = ensure_inbound_target([0xEBu8; 16]);
    set_message_field(&harness, &wrong_outer_id, "kind", "3");
    assert_reply_rejected(
        &harness,
        &peer_address,
        "wrong-outer-kind",
        Some(&wrong_outer_id),
        "outer kind",
    )
    .await;

    // Outer text + inner media mismatch (row kind mutated to text).
    let media_bytes = inbound_media_object_for(&harness, "media-mismatch", 0xEC);
    harness
        .service
        .apply_inbound(&media_bytes.0, 100 + 0xEC)
        .expect("media mismatch apply");
    let media_id = http::base64url_encode(&[0xECu8; 16]);
    set_message_field(&harness, &media_id, "kind", "1");
    assert_reply_rejected(
        &harness,
        &peer_address,
        "text-outer-media-inner",
        Some(&media_id),
        "text/media mismatch",
    )
    .await;

    // Outer media + inner text mismatch.
    let mismatch_id = [0xEDu8; 16];
    let mismatch_text = http::base64url_encode(&mismatch_id);
    let mismatch = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        mismatch_id,
        envelope::KIND_MEDIA,
        &envelope::text_inner("text in media shell"),
    );
    harness
        .service
        .apply_inbound(&mismatch, 100 + u64::from(mismatch_id[0]))
        .expect("outer media inner text apply");
    assert_reply_rejected(
        &harness,
        &peer_address,
        "media-outer-text-inner",
        Some(&mismatch_text),
        "media/text mismatch",
    )
    .await;

    // Every rejection happened before any network request.
    assert_eq!(harness.mock.requests().len(), requests_before);
}

#[tokio::test]
async fn reply_send_offline_returns_network_before_target_validation() {
    let harness = harness("reply-send-offline", false);
    let (_, peer_address) = peer();
    let error = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "offline-client",
            "offline",
            Some("not-a-valid-id"),
        ))
        .await
        .expect_err("offline");
    assert_eq!(error.code, ErrorCode::Network);
    assert!(harness.mock.requests().is_empty());
}

#[tokio::test]
async fn reply_send_is_idempotent_before_target_validation() {
    let harness = harness("reply-send-idempotent", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let target = [0xF1u8; 16];
    let target_text = http::base64url_encode(&target);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target,
        "target",
        None,
        300,
    ));
    harness.mock.push_fn(accepted(301));
    let first = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "repeat-client",
            "original reply",
            Some(&target_text),
        ))
        .await
        .expect("first send");
    let requests_after_first = harness.mock.requests().len();
    let repeated = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "repeat-client",
            "different body",
            Some("not-a-target"),
        ))
        .await
        .expect("idempotent repeat must not revalidate reply_to");
    assert_eq!(repeated.id, first.id);
    assert_eq!(repeated.status, first.status);
    assert_eq!(harness.mock.requests().len(), requests_after_first);
}

#[tokio::test]
async fn failed_reply_retry_preserves_stored_r_without_revalidating_target() {
    let harness = harness("reply-send-retry", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");

    // Repeated clientId: failed row is resent in place with its stored inner.
    let target_a = [0xF2u8; 16];
    let target_a_text = http::base64url_encode(&target_a);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target_a,
        "target A",
        None,
        310,
    ));
    harness.mock.push_error(unanswered_timeout());
    let failed = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "failed-repeat-client",
            "reply A retry",
            Some(&target_a_text),
        ))
        .await
        .expect_err("network failure");
    assert_eq!(failed.code, ErrorCode::Network);
    let row_a = outbound_id_for_client(&harness, &peer_address, "failed-repeat-client");
    set_message_field(&harness, &target_a_text, "deleted_at", "1");
    harness.mock.push_fn(accepted(311));
    let repeated = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "failed-repeat-client",
            "new body ignored",
            Some("not-a-target"),
        ))
        .await
        .expect("failed repeat resend");
    assert_eq!(repeated.id, row_a);
    assert_eq!(repeated.status, MessageStatus::Sent);
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("resend request");
    let parsed = open_text_inner(&harness, &request);
    assert_eq!(parsed.payload, envelope::InnerPayload::Text("reply A retry".into()));
    assert_eq!(parsed.reply_to, Some(target_a));

    // Explicit message_retry uses the same stored inner and skips target checks.
    let target_b = [0xF3u8; 16];
    let target_b_text = http::base64url_encode(&target_b);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target_b,
        "target B",
        None,
        312,
    ));
    harness.mock.push_error(unanswered_timeout());
    let failed = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "failed-retry-client",
            "reply B retry",
            Some(&target_b_text),
        ))
        .await
        .expect_err("network failure B");
    assert_eq!(failed.code, ErrorCode::Network);
    let row_b = outbound_id_for_client(&harness, &peer_address, "failed-retry-client");
    set_message_field(&harness, &target_b_text, "deleted_at", "1");
    harness.mock.push_fn(accepted(313));
    let retried = harness
        .service
        .message_retry(MessageRetryRequest { id: row_b.clone() })
        .await
        .expect("message_retry");
    assert_eq!(retried.id, row_b);
    assert_eq!(retried.status, MessageStatus::Sent);
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("message_retry request");
    let parsed = open_text_inner(&harness, &request);
    assert_eq!(parsed.payload, envelope::InnerPayload::Text("reply B retry".into()));
    assert_eq!(parsed.reply_to, Some(target_b));
}

#[tokio::test]
async fn first_request_cap_counts_the_reply_field() {
    let harness = harness("reply-first-request-cap", true);
    let (peer_key, peer_address) = peer();
    let target = [0xF4u8; 16];
    let target_text = http::base64url_encode(&target);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target,
        "cap target",
        None,
        320,
    ));
    let (text, _) = (3500usize..3900)
        .find_map(|len| {
            let text = "x".repeat(len);
            let base = envelope::text_inner(&text).len();
            let with_reply =
                envelope::text_inner_with_reply(&text, None, None, Some(&target)).len();
            (super::messages::first_request_fits(base)
                && !super::messages::first_request_fits(with_reply))
            .then_some((text, with_reply))
        })
        .expect("a text length where r crosses the 4 KiB first-request cap");
    let error = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "cap-client",
            &text,
            Some(&target_text),
        ))
        .await
        .expect_err("reply field must count toward the cap");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(
        error
            .message
            .as_deref()
            .is_some_and(|message| message.contains("首条请求上限")),
        "{error:?}"
    );
    assert!(harness.mock.requests().is_empty());
    let created: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COUNT(*) FROM messages WHERE client_id = ?1",
                ["cap-client"],
                |row| row.get(0),
            )?)
        })
        .expect("count cap");
    assert_eq!(created, 0);
}

/// Raw CBOR `{b:"hi", r:h'11...'(15 bytes), t:1}`: a malformed reply field
/// that must not reject the text body.
fn malformed_reply_text_inner() -> Vec<u8> {
    let mut bytes = vec![0xA3, 0x61, b'b', 0x62, b'h', b'i', 0x61, b'r', 0x4F];
    bytes.extend_from_slice(&[0x11u8; 15]);
    bytes.extend_from_slice(&[0x61, b't', 0x01]);
    bytes
}

#[tokio::test]
async fn message_list_and_reveal_expose_reply_to_with_sealed_and_placeholder_rules() {
    let harness = harness("reply-list-reveal", false);
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let target = [0xC0u8; 16];
    let target_text = http::base64url_encode(&target);
    let reply_text = [0xC1u8; 16];
    let reply_text_id = http::base64url_encode(&reply_text);
    let plain_text = [0xC2u8; 16];
    let plain_text_id = http::base64url_encode(&plain_text);
    let malformed_id = [0xC3u8; 16];
    let malformed_text_id = http::base64url_encode(&malformed_id);
    let media_id = [0xC4u8; 16];
    let media_text_id = http::base64url_encode(&media_id);
    let unknown_id = [0xC5u8; 16];
    let unknown_text_id = http::base64url_encode(&unknown_id);
    let poison_id = [0xC6u8; 16];
    let poison_text_id = http::base64url_encode(&poison_id);

    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target,
        "target text",
        None,
        400,
    ));
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        reply_text,
        "reply body",
        Some(&target),
        401,
    ));
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        plain_text,
        "plain body",
        None,
        402,
    ));
    let malformed = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        malformed_id,
        envelope::KIND_TEXT,
        &malformed_reply_text_inner(),
    );
    harness
        .service
        .apply_inbound(&malformed, 403)
        .expect("malformed reply frame");
    let media_reply = inbound_media_with_reply(&harness, "media-reply", 0xC4, target);
    harness
        .service
        .apply_inbound(&media_reply, 404)
        .expect("media reply frame");
    let unknown = seal_unsupported_inbound(&harness, &peer_key, &peer_address, unknown_id);
    harness
        .service
        .apply_inbound(&unknown, 405)
        .expect("unknown frame");
    let poison = seal_poison_inbound(&harness, &peer_key, &peer_address, poison_id);
    harness
        .service
        .apply_inbound(&poison, 406)
        .expect("placeholder frame");

    // Auto-decrypt on: content and valid replyTo are exposed; malformed r,
    // unknown inner and placeholder omit replyTo.
    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 50,
        })
        .expect("list enabled");
    let by_id: std::collections::HashMap<_, _> = listed
        .messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();
    let reply = by_id[reply_text_id.as_str()];
    assert_eq!(reply.text.as_deref(), Some("reply body"));
    assert_eq!(reply.reply_to.as_deref(), Some(target_text.as_str()));
    assert_eq!(
        serde_json::to_value(reply).expect("json")["replyTo"],
        json!(target_text)
    );
    let plain = by_id[plain_text_id.as_str()];
    assert_eq!(plain.text.as_deref(), Some("plain body"));
    assert_eq!(plain.reply_to, None);
    assert!(
        serde_json::to_value(plain)
            .expect("json")
            .get("replyTo")
            .is_none()
    );
    let target_message = by_id[target_text.as_str()];
    assert_eq!(target_message.reply_to, None);
    let malformed_message = by_id[malformed_text_id.as_str()];
    assert_eq!(malformed_message.text.as_deref(), Some("hi"));
    assert_eq!(malformed_message.reply_to, None);
    let media = by_id[media_text_id.as_str()];
    assert_eq!(media.kind, MessageKind::Media);
    assert_eq!(media.text.as_deref(), Some("reply media"));
    assert!(media.attachments.as_ref().is_some_and(|items| items.len() == 1));
    assert_eq!(media.reply_to.as_deref(), Some(target_text.as_str()));
    let unknown_message = by_id[unknown_text_id.as_str()];
    assert_eq!(
        unknown_message.kind,
        MessageKind::Unknown { inner_kind: 99 }
    );
    assert_eq!(unknown_message.reply_to, None);
    let placeholder = by_id[poison_text_id.as_str()];
    assert_eq!(placeholder.undecodable, Some(true));
    assert_eq!(placeholder.kind, MessageKind::Text);
    assert_eq!(placeholder.text, None);
    assert_eq!(placeholder.reply_to, None);

    // Sealed list: no content and no replyTo; placeholder keeps its outer kind
    // and stays a system row.
    set_auto_decrypt_messages(&harness, false);
    let sealed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 50,
        })
        .expect("list sealed");
    let sealed_by_id: std::collections::HashMap<_, _> = sealed
        .messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();
    for (id, expected_kind) in [
        (reply_text_id.as_str(), MessageKind::Text),
        (media_text_id.as_str(), MessageKind::Media),
        (target_text.as_str(), MessageKind::Text),
    ] {
        let message = sealed_by_id[id];
        assert_eq!(message.sealed, Some(true), "{id}");
        assert_eq!(message.kind, expected_kind, "{id}");
        assert_eq!(message.text, None, "{id}");
        assert_eq!(message.attachments, None, "{id}");
        assert_eq!(message.reply_to, None, "{id}");
        let json = serde_json::to_value(message).expect("sealed json");
        for forbidden in ["replyTo", "text", "attachments"] {
            assert!(json.get(forbidden).is_none(), "{id}: {forbidden} leaked");
        }
    }
    let sealed_placeholder = sealed_by_id[poison_text_id.as_str()];
    assert_eq!(sealed_placeholder.sealed, None);
    assert_eq!(sealed_placeholder.undecodable, Some(true));
    assert_eq!(sealed_placeholder.kind, MessageKind::Text);
    assert_eq!(sealed_placeholder.reply_to, None);

    // Reveal works while auto-decrypt is off and returns the valid replyTo on
    // accepted text/media rows; malformed r and unknown rows stay omitted.
    let revealed = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: reply_text_id.clone(),
        })
        .expect("reveal reply text");
    assert_eq!(revealed.text.as_deref(), Some("reply body"));
    assert_eq!(revealed.reply_to.as_deref(), Some(target_text.as_str()));
    let revealed_media = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: media_text_id.clone(),
        })
        .expect("reveal reply media");
    assert_eq!(revealed_media.kind, MessageKind::Media);
    assert_eq!(revealed_media.reply_to.as_deref(), Some(target_text.as_str()));
    assert!(
        revealed_media
            .attachments
            .as_ref()
            .is_some_and(|items| items.len() == 1)
    );
    let revealed_malformed = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: malformed_text_id,
        })
        .expect("reveal malformed r");
    assert_eq!(revealed_malformed.text.as_deref(), Some("hi"));
    assert_eq!(revealed_malformed.reply_to, None);
    let revealed_unknown = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: unknown_text_id,
        })
        .expect("reveal unknown");
    assert_eq!(revealed_unknown.reply_to, None);
    assert_eq!(
        revealed_unknown.kind,
        MessageKind::Unknown { inner_kind: 99 }
    );
    assert_eq!(
        harness
            .service
            .message_reveal(MessageRevealRequest {
                address: peer_address,
                message_id: poison_text_id,
            })
            .expect_err("reveal placeholder")
            .code,
        ErrorCode::NotFound
    );

    // Requested preview path carries replyTo too.
    let (peer2_key, peer2_address) = peer_with([0x44u8; 16]);
    harness
        .service
        .set_relation(&peer2_address, "requested", None, None)
        .expect("requested relation");
    let preview_reply_id = [0xC7u8; 16];
    let preview_reply_text = http::base64url_encode(&preview_reply_id);
    assert!(inbound_text_with_reply(
        &harness,
        &peer2_key,
        &peer2_address,
        preview_reply_id,
        "preview reply",
        Some(&target),
        407,
    ));
    let preview = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer2_address,
            message_id: preview_reply_text,
        })
        .expect("requested preview reveal");
    assert_eq!(preview.text.as_deref(), Some("preview reply"));
    assert_eq!(preview.reply_to.as_deref(), Some(target_text.as_str()));
}

async fn assert_media_reply_rejected(
    harness: &Harness,
    peer_address: &str,
    client_id: &str,
    reply_to: &str,
    label: &str,
) {
    let request = MessageSendRequest {
        to: peer_address.to_owned(),
        client_id: client_id.to_owned(),
        kind: MessageKind::Media,
        text: Some("caption".into()),
        attachments: Some(vec![MessageAttachment {
            attachment_id: "att-1".into(),
            kind: MediaKind::Image,
            mime: "image/jpeg".into(),
            plaintext_size: 3,
            media_id: "media-1".into(),
            preview_media_id: None,
            filename: None,
            duration_ms: None,
            width: Some(1),
            height: Some(1),
        }]),
        reply_to: Some(reply_to.to_owned()),
    };
    let error = harness
        .service
        .message_send(request)
        .await
        .expect_err(&format!("{label} must be rejected"));
    assert_eq!(error.code, ErrorCode::InvalidInput, "{label}: {error:?}");
    let created: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT COUNT(*) FROM messages WHERE client_id = ?1",
                [client_id],
                |row| row.get(0),
            )?)
        })
        .expect("count media outbound");
    assert_eq!(created, 0, "{label} must not insert a row");
}

#[tokio::test]
async fn outbound_message_list_and_reveal_expose_lsk_reply_to() {
    let harness = harness("reply-outbound-list-reveal", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let target = [0xB1u8; 16];
    let target_text = http::base64url_encode(&target);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target,
        "outbound target",
        None,
        410,
    ));
    harness.mock.push_fn(accepted(411));
    let sent = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "outbound-reply-client",
            "outbound reply body",
            Some(&target_text),
        ))
        .await
        .expect("send outbound reply");

    let listed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 20,
        })
        .expect("list outbound");
    let outbound = listed
        .messages
        .iter()
        .find(|message| message.id == sent.id)
        .expect("outbound row");
    assert_eq!(outbound.direction, MessageDirection::Out);
    assert_eq!(outbound.text.as_deref(), Some("outbound reply body"));
    assert_eq!(outbound.reply_to.as_deref(), Some(target_text.as_str()));
    assert_eq!(
        serde_json::to_value(outbound).expect("outbound json")["replyTo"],
        json!(target_text)
    );

    set_auto_decrypt_messages(&harness, false);
    let sealed = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 20,
        })
        .expect("list sealed outbound");
    let sealed_outbound = sealed
        .messages
        .iter()
        .find(|message| message.id == sent.id)
        .expect("sealed outbound row");
    assert_eq!(sealed_outbound.sealed, Some(true));
    assert_eq!(sealed_outbound.text, None);
    assert_eq!(sealed_outbound.attachments, None);
    assert_eq!(sealed_outbound.reply_to, None);
    let sealed_json = serde_json::to_value(sealed_outbound).expect("sealed json");
    assert!(sealed_json.get("replyTo").is_none());

    let revealed = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address,
            message_id: sent.id,
        })
        .expect("reveal outbound reply");
    assert_eq!(revealed.kind, MessageKind::Text);
    assert_eq!(revealed.text.as_deref(), Some("outbound reply body"));
    assert_eq!(revealed.reply_to.as_deref(), Some(target_text.as_str()));
}

#[tokio::test]
async fn reply_send_accepts_noncanonical_peer_spelling_with_canonical_target() {
    let harness = harness("reply-noncanonical-peer", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    let noncanonical = peer_address.to_uppercase();
    assert_ne!(noncanonical, peer_address);
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let target = [0xB2u8; 16];
    let target_text = http::base64url_encode(&target);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target,
        "canonical target",
        None,
        420,
    ));
    harness.mock.push_fn(accepted(421));
    let sent = harness
        .service
        .message_send(send_request_with_reply(
            &noncanonical,
            "noncanonical-peer-client",
            "reply via uppercase peer",
            Some(&target_text),
        ))
        .await
        .expect("noncanonical peer spelling must canonicalize");
    assert_eq!(sent.status, MessageStatus::Sent);
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("noncanonical peer request");
    let parsed = open_text_inner(&harness, &request);
    assert_eq!(
        parsed.reply_to.as_ref().map(rows::message_id_text),
        Some(target_text)
    );
}

#[tokio::test]
async fn reply_send_accepts_target_that_already_has_a_reply() {
    let harness = harness("reply-target-has-reply", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let original = [0xB3u8; 16];
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        original,
        "original",
        None,
        430,
    ));
    let target = [0xB4u8; 16];
    let target_text = http::base64url_encode(&target);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target,
        "target already replies",
        Some(&original),
        431,
    ));
    harness.mock.push_fn(accepted(432));
    harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "reply-to-replying-target",
            "reply to target with reply",
            Some(&target_text),
        ))
        .await
        .expect("target with existing reply must be allowed");
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("target-with-reply request");
    let parsed = open_text_inner(&harness, &request);
    assert_eq!(
        parsed.reply_to.as_ref().map(rows::message_id_text),
        Some(target_text)
    );
}

#[tokio::test]
async fn media_reply_send_rejects_ineligible_targets_with_same_error_path() {
    let clock = ManualClock::new(1_700_000_000_000);
    let harness = harness_with_clock("reply-media-invalid-targets", true, clock);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    // A real upload and accepted relation make every non-reply check pass;
    // the INVALID_INPUT below can only come from reply-target validation.
    harness.mock.push_fn(upload_accepted);
    harness
        .service
        .media_upload(media_upload_request(&peer_address))
        .await
        .expect("media upload");
    let requests_after_upload = harness.mock.requests().len();
    let now_ms = 1_700_000_000_000u64;

    // Control target for the same fixture; used after the rejection matrix.
    let control = [0xA6u8; 16];
    let control_text = http::base64url_encode(&control);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        control,
        "valid media reply target",
        None,
        606,
    ));

    // Cross-peer target.
    let (peer2_key, peer2_address) = peer_with([0x33u8; 16]);
    let cross = [0x81u8; 16];
    let cross_text = http::base64url_encode(&cross);
    assert!(inbound_text_with_reply(
        &harness,
        &peer2_key,
        &peer2_address,
        cross,
        "other peer",
        None,
        600,
    ));
    assert_media_reply_rejected(
        &harness,
        &peer_address,
        "media-cross-peer",
        &cross_text,
        "cross peer",
    )
    .await;

    // Deleted target.
    let deleted = [0x82u8; 16];
    let deleted_text = http::base64url_encode(&deleted);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        deleted,
        "deleted target",
        None,
        601,
    ));
    set_message_field(&harness, &deleted_text, "deleted_at", "1");
    assert_media_reply_rejected(
        &harness,
        &peer_address,
        "media-deleted",
        &deleted_text,
        "deleted",
    )
    .await;

    // Past expiry target.
    let expired_past = [0x83u8; 16];
    let expired_past_text = http::base64url_encode(&expired_past);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        expired_past,
        "past expiry",
        None,
        602,
    ));
    set_message_expire_at(&harness, &expired_past_text, Some(now_ms as i64 - 1));
    assert_media_reply_rejected(
        &harness,
        &peer_address,
        "media-expired-past",
        &expired_past_text,
        "past expiry",
    )
    .await;

    // Expired status target (with NULL expiry).
    let expired_status = [0x84u8; 16];
    let expired_status_text = http::base64url_encode(&expired_status);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        expired_status,
        "expired status",
        None,
        603,
    ));
    set_message_status(&harness, &expired_status_text, "expired");
    set_message_expire_at(&harness, &expired_status_text, None);
    assert_media_reply_rejected(
        &harness,
        &peer_address,
        "media-expired-status",
        &expired_status_text,
        "Expired status",
    )
    .await;

    // Outer media + inner text mismatch.
    let mismatch_outer_media = [0x85u8; 16];
    let mismatch_outer_media_text = http::base64url_encode(&mismatch_outer_media);
    let mismatch = seal_with_inner(
        &harness,
        &peer_key,
        &peer_address,
        mismatch_outer_media,
        envelope::KIND_MEDIA,
        &envelope::text_inner("text inside media shell"),
    );
    harness
        .service
        .apply_inbound(&mismatch, 604)
        .expect("outer media mismatch apply");
    assert_media_reply_rejected(
        &harness,
        &peer_address,
        "media-outer-text-inner",
        &mismatch_outer_media_text,
        "outer media inner text",
    )
    .await;

    // Outer text + inner media mismatch.
    let media_bytes = inbound_media_object_for(&harness, "media-invalid-target", 0x86);
    harness
        .service
        .apply_inbound(&media_bytes.0, 605)
        .expect("media target apply");
    let mismatch_outer_text = http::base64url_encode(&[0x86u8; 16]);
    set_message_field(&harness, &mismatch_outer_text, "kind", "1");
    assert_media_reply_rejected(
        &harness,
        &peer_address,
        "media-text-outer-media-inner",
        &mismatch_outer_text,
        "outer text inner media",
    )
    .await;

    assert_eq!(
        harness.mock.requests().len(),
        requests_after_upload,
        "rejected media replies must not reach the upload/delivery network path"
    );

    // Same fixture, valid reply target: the media request succeeds and carries r.
    harness.mock.push_fn(accepted(607));
    let sent = harness
        .service
        .message_send(MessageSendRequest {
            to: peer_address.clone(),
            client_id: "media-valid-control".into(),
            kind: MessageKind::Media,
            text: Some("caption".into()),
            attachments: Some(vec![MessageAttachment {
                attachment_id: "att-1".into(),
                kind: MediaKind::Image,
                mime: "image/jpeg".into(),
                plaintext_size: 3,
                media_id: "media-1".into(),
                preview_media_id: None,
                filename: None,
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
            reply_to: Some(control_text.clone()),
        })
        .await
        .expect("valid media reply control must succeed");
    assert_eq!(sent.status, MessageStatus::Sent);
    assert_eq!(
        harness.mock.requests().len(),
        requests_after_upload + 1,
        "control media send must make exactly one /v1/messages request"
    );
    let request = harness
        .mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.url.ends_with("/v1/messages"))
        .expect("control media request");
    let wire = wire_envelope(&request);
    assert_eq!(wire.header.kind, envelope::KIND_MEDIA);
    let sender_public = harness.vault.comm_public_key().expect("own key");
    let (_, inner) = envelope::open(&peer_key, &sender_public, &wire).expect("open");
    let parsed = envelope::parse_inner_with_meta(&inner).expect("inner");
    assert!(matches!(parsed.payload, envelope::InnerPayload::Media(_)));
    assert_eq!(
        parsed.reply_to.as_ref().map(rows::message_id_text),
        Some(control_text)
    );
}

#[tokio::test]
async fn reply_flow_does_not_log_reply_ids_or_body() {
    struct Restore(Option<keel_core::log::LogSink>);
    impl Drop for Restore {
        fn drop(&mut self) {
            match self.0.take() {
                Some(sink) => {
                    keel_core::log::set_sink(sink);
                }
                None => {
                    keel_core::log::clear_sink();
                }
            }
        }
    }

    let _serial = super::LOG_SINK_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let harness = harness("reply-log-sink", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept");
    let target = [0xB5u8; 16];
    let target_text = http::base64url_encode(&target);
    assert!(inbound_text_with_reply(
        &harness,
        &peer_key,
        &peer_address,
        target,
        "log target secret body",
        None,
        440,
    ));

    let observed = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let sink_observed = Arc::clone(&observed);
    let previous = keel_core::log::set_sink(Arc::new(move |line: &str| {
        sink_observed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(line.to_owned());
    }));
    let _restore = Restore(previous);

    // Prove the sink is live in this test process before checking the reply flow.
    keel_core::log::write(format_args!("reply-log-sink-probe"));
    harness.mock.push_fn(accepted(441));
    let sent = harness
        .service
        .message_send(send_request_with_reply(
            &peer_address,
            "log-client",
            "log reply secret body",
            Some(&target_text),
        ))
        .await
        .expect("log send");
    let _ = harness
        .service
        .message_list(MessageListRequest {
            address: peer_address.clone(),
            before_seq: None,
            limit: 10,
        })
        .expect("log list");
    let _ = harness
        .service
        .message_reveal(MessageRevealRequest {
            address: peer_address.clone(),
            message_id: sent.id.clone(),
        })
        .expect("log reveal");

    let lines = observed
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    assert!(!lines.is_empty(), "log sink must capture the probe line");
    assert!(
        lines.iter().any(|line| line == "reply-log-sink-probe"),
        "probe line missing from sink: {lines:?}"
    );
    for line in &lines {
        for forbidden in [
            target_text.as_str(),
            sent.id.as_str(),
            "log target secret body",
            "log reply secret body",
            peer_address.as_str(),
        ] {
            assert!(!line.contains(forbidden), "sensitive log line: {line}");
        }
    }
}
