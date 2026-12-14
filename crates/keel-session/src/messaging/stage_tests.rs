//! S2-4 tests: sending, retry, inbound apply, pagination, sync, requests,
//! blocks, and receipts. Mock transport only.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use keel_contracts::error::ErrorCode;
use keel_contracts::messaging::{
    AvatarSource, BlockListResponse, BlockRequest, ConversationListResponse, DeliveryStatus,
    MessageAckRequest, MessageDirection, MessageKind, MessageListRequest, MessageRetryRequest,
    MessageSendRequest, MessageStatus, PeerProfileGetRequest, ProfileSetRequest, Relation,
    RelationsSyncRequest, RequestAcceptRequest, RequestListResponse, RequestRejectRequest,
    SyncPullRequest,
};
use keel_contracts::push::{NotificationPermission, PushState};
use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
use keel_core::keys::comm_key;
use keel_core::{KeyPair, Mnemonic, envelope};
use serde_json::{Value, json};

use super::MessagingService;
use super::error::{TransportError, UnansweredKind};
use super::events::{MessagingEvent, MessagingEventSink};
use super::http;
use super::messages::{InboundFailure, TerminalReason};
use super::transport::{HttpRequest, HttpResponse, HttpTransport, MockHttp};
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
    service: MessagingService,
    mock: Arc<MockHttp>,
    events: Arc<Collector>,
    _dir: TestDir,
}

fn harness(name: &str, network: bool) -> Harness {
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
    let service = MessagingService::with_transport(
        Arc::clone(&vault),
        dir.path().join("messages.db"),
        "https://api.test",
        Arc::clone(&mock) as Arc<dyn HttpTransport>,
    )
    .expect("service")
    .with_event_sink(Arc::clone(&events) as Arc<dyn MessagingEventSink>);
    Harness {
        vault,
        service,
        mock,
        events,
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

async fn login(harness: &Harness) {
    let challenge = json!({
        "challengeId": "challenge-1",
        "challenge": http::base64url_encode(&[0x5A; 32]),
        "iat": 1_700_000_000u64,
        "expiresAt": FAR_FUTURE,
        "purpose": "login",
    });
    let credentials = json!({
        "address": own_address(harness),
        "accessToken": "access-1",
        "accessExpiresAt": FAR_FUTURE,
        "refreshToken": "refresh-1",
        "refreshExpiresAt": FAR_FUTURE,
        "isNewAccount": false,
    });
    harness.mock.push(200, challenge.to_string().into_bytes());
    harness.mock.push(200, credentials.to_string().into_bytes());
    harness
        .service
        .session_login(keel_contracts::messaging::SessionLoginRequest {})
        .await
        .expect("login");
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
    }
}

fn unanswered_timeout() -> TransportError {
    TransportError::Unanswered {
        kind: UnansweredKind::Timeout,
    }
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
            .expect("relation"),
        keel_contracts::messaging::Relation::Blocked
    );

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

    harness.mock.push(
        200,
        json!({"blocks": [{"address": peer_address, "blockedAt": 111u64}]})
            .to_string()
            .into_bytes(),
    );
    let blocks: BlockListResponse = harness.service.block_list().await.expect("block list");
    assert_eq!(blocks.blocks.len(), 1);

    harness.mock.push(
        200,
        json!({"unblockedAt": 222u64, "cooldownUntil": 333u64})
            .to_string()
            .into_bytes(),
    );
    let removed = harness
        .service
        .block_remove(BlockRequest {
            address: peer_address.clone(),
        })
        .await
        .expect("unblock");
    assert_eq!(removed.unblocked_at, Some(222));
    assert_eq!(removed.cooldown_until, Some(333));
    assert_eq!(
        harness
            .service
            .relation_of(&peer_address)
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
        harness
            .service
            .set_relation(&peer_address, relation, None, None)
            .expect("relation");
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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

    harness.mock.push(
        200,
        json!({"unblockedAt": 222u64, "cooldownUntil": 333u64})
            .to_string()
            .into_bytes(),
    );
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
    // Unblock resets the relationship, so inbound is no longer readable; the
    // user-initiated thread survives through its outbound message.
    assert_eq!(conversations[0].unread, 0);
    assert_eq!(conversations[0].last_preview.as_deref(), Some("mine"));
    assert_eq!(
        conversations[0].last_message_status,
        Some(MessageStatus::Sent)
    );
}

#[tokio::test]
async fn unblocking_keeps_a_pure_inbound_conversation_hidden() {
    // Decision pin: unblock resets the relationship (the server deletes it
    // too), so a peer-initiated thread stays out of the list until the peer
    // re-requests after its cooldown. Restoring it locally would fabricate a
    // writable conversation the server no longer accepts.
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

    harness.mock.push(
        200,
        json!({"unblockedAt": 222u64, "cooldownUntil": 333u64})
            .to_string()
            .into_bytes(),
    );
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
            .relation_of(&peer_address)
            .expect("relation"),
        Relation::None
    );
    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert!(
        conversations.is_empty(),
        "unblocking resets the relationship; the peer must re-request"
    );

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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
            .relation_of(&peer_address)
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
    match harness.events.events().last() {
        Some(MessagingEvent::SessionUpdated(payload)) => assert!(!payload.logged_in),
        other => panic!("expected logged-out session-updated, got {other:?}"),
    }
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
                duration_ms: None,
                width: Some(1),
                height: Some(1),
            }]),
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
    let restarted = MessagingService::with_transport(
        Arc::clone(&harness.vault),
        harness._dir.path().join("messages.db"),
        "https://api.test",
        Arc::clone(&harness.mock) as Arc<dyn HttpTransport>,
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
    let stats =
        super::sweep_media_objects(&db, &super::media_files::MediaFiles::new(db.path()), now_ms)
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
        super::sweep_media_objects(&db, &files, now_ms).is_none(),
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
                duration_ms: None,
                width: None,
                height: None,
            }]),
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

fn inbound_text(harness: &Harness, id: [u8; 16], text: &str) {
    let own = own_address(harness);
    let own_public = harness.vault.comm_public_key().expect("own key");
    let (peer_key, peer_address) = peer();
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &own,
        &own_public,
        id,
        1_700_000_111_000,
        envelope::KIND_TEXT,
        &envelope::text_inner(text),
    )
    .expect("seal");
    let bytes = envelope::encode(&sealed);
    harness.service.apply_inbound(&bytes, 5).expect("apply");
}

#[tokio::test]
async fn report_message_target_carries_evidence_and_no_plaintext() {
    let harness = harness("report-message", true);
    login(&harness).await;
    let id = [0x51u8; 16];
    inbound_text(&harness, id, "report me");
    let id_text = http::base64url_encode(&id);

    harness.mock.push(
        200,
        json!({"reportId": "r-1", "receivedAt": 1_700_000_000_123u64})
            .to_string()
            .into_bytes(),
    );
    let response = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message {
                message_id: id_text.clone(),
            },
            category: keel_contracts::report::ReportCategory::Harassment,
            include_plaintext: false,
        })
        .await
        .expect("report");
    assert_eq!(response.report_id, "r-1");
    assert_eq!(response.received_at, 1_700_000_000_123);

    let requests = harness.mock.requests();
    assert_eq!(requests.len(), 3, "login plus exactly one report request");
    let request = &requests[2];
    assert_eq!(request.method, super::transport::HttpMethod::Post);
    assert!(request.url.ends_with("/v1/report"));
    let body = report_body(&requests);
    assert_eq!(
        keys_of(&body),
        ["category", "target"]
            .iter()
            .map(|key| (*key).to_owned())
            .collect()
    );
    assert_eq!(body["category"], json!("harassment"));
    let target = &body["target"];
    assert_eq!(
        keys_of(target),
        ["envelope", "messageId", "sentAt"]
            .iter()
            .map(|key| (*key).to_owned())
            .collect()
    );
    assert_eq!(target["messageId"], json!(id_text));
    let local_sent_at: i64 = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT sent_at FROM messages WHERE id = ?1",
                [id_text.as_str()],
                |row| row.get(0),
            )?)
        })
        .expect("sent_at");
    assert_eq!(
        target["sentAt"],
        json!(local_sent_at),
        "sentAt is the local row value verbatim, no unit conversion"
    );
    let evidence =
        http::base64url_decode(target["envelope"].as_str().expect("envelope")).expect("base64url");
    let stored: Option<Vec<u8>> = harness
        .service
        .db()
        .with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT envelope FROM messages WHERE id = ?1",
                [id_text.as_str()],
                |row| row.get(0),
            )?)
        })
        .expect("stored");
    assert_eq!(
        Some(evidence),
        stored,
        "the stored outer envelope is the evidence"
    );
    assert!(body.get("plaintext").is_none());
    assert!(body.get("includePlaintext").is_none());
}

#[tokio::test]
async fn report_plaintext_requires_opt_in_and_a_text_row() {
    let harness = harness("report-plaintext", true);
    login(&harness).await;
    let id = [0x52u8; 16];
    inbound_text(&harness, id, "report me");
    let id_text = http::base64url_encode(&id);

    harness.mock.push(
        200,
        json!({"reportId": "r-2", "receivedAt": 1_700_000_000_200u64})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message {
                message_id: id_text.clone(),
            },
            category: keel_contracts::report::ReportCategory::Csam,
            include_plaintext: true,
        })
        .await
        .expect("report");
    let body = report_body(&harness.mock.requests());
    assert_eq!(
        keys_of(&body),
        ["category", "includePlaintext", "plaintext", "target"]
            .iter()
            .map(|key| (*key).to_owned())
            .collect()
    );
    assert_eq!(body["includePlaintext"], json!(true));
    let plaintext =
        http::base64url_decode(body["plaintext"].as_str().expect("plaintext")).expect("base64url");
    assert_eq!(plaintext, b"report me");

    // A media row can never carry plaintext: invalid input, no request.
    let media_id = [0x53u8; 16];
    let media_text = http::base64url_encode(&media_id);
    let (_, peer_address) = peer();
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq) \
                 VALUES (?1, 1, ?2, 2, 'delivered', 1234, 1234, 9)",
                rusqlite::params![media_text, peer_address],
            )?;
            Ok(())
        })
        .expect("seed media row");
    let before = harness.mock.requests().len();
    let error = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message {
                message_id: media_text,
            },
            category: keel_contracts::report::ReportCategory::Spam,
            include_plaintext: true,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "no request for media plaintext"
    );
}

#[tokio::test]
async fn report_peer_target_has_exactly_one_target_key() {
    let harness = harness("report-peer", true);
    login(&harness).await;
    let (_, peer_address) = peer();
    harness.mock.push(
        200,
        json!({"reportId": "r-3", "receivedAt": 1_700_000_000_300u64})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Peer {
                peer: peer_address.clone(),
            },
            category: keel_contracts::report::ReportCategory::Spam,
            include_plaintext: false,
        })
        .await
        .expect("report");
    let body = report_body(&harness.mock.requests());
    assert_eq!(
        keys_of(&body),
        ["category", "target"]
            .iter()
            .map(|key| (*key).to_owned())
            .collect()
    );
    assert_eq!(body["category"], json!("spam"));
    assert_eq!(
        keys_of(&body["target"]),
        ["peer"].iter().map(|key| (*key).to_owned()).collect()
    );
    assert_eq!(body["target"]["peer"], json!(peer_address));

    // `includePlaintext` with a peer target is rejected locally, and the key
    // never reaches the wire (the server 400s on it).
    let before = harness.mock.requests().len();
    let error = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Peer { peer: peer_address },
            category: keel_contracts::report::ReportCategory::Spam,
            include_plaintext: true,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(harness.mock.requests().len(), before);
}

#[tokio::test]
async fn report_unknown_or_outbound_message_is_not_found_without_a_request() {
    let harness = harness("report-not-found", true);
    login(&harness).await;
    let before = harness.mock.requests().len();
    let error = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message {
                message_id: http::base64url_encode(&[0x54u8; 16]),
            },
            category: keel_contracts::report::ReportCategory::Spam,
            include_plaintext: false,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::NotFound);

    // An outbound row is not something this address received; the server
    // would reject it, so the kernel does not ask.
    let id = http::base64url_encode(&[0x55u8; 16]);
    let (_, peer_address) = peer();
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq) \
                 VALUES (?1, 2, ?2, 1, 'sent', 1234, 1234, 10)",
                rusqlite::params![id, peer_address],
            )?;
            Ok(())
        })
        .expect("seed outbound row");
    let error = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message { message_id: id },
            category: keel_contracts::report::ReportCategory::Spam,
            include_plaintext: false,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::NotFound);
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "no request for either refusal"
    );
}

#[tokio::test]
async fn report_network_failure_leaves_no_local_state() {
    let harness = harness("report-offline", true);
    login(&harness).await;
    let id = [0x56u8; 16];
    inbound_text(&harness, id, "report me");
    harness
        .mock
        .push_error(super::error::TransportError::Offline);

    let rows_before = row_count(&harness);
    let error = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message {
                message_id: http::base64url_encode(&id),
            },
            category: keel_contracts::report::ReportCategory::Other,
            include_plaintext: false,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Network);
    assert_eq!(row_count(&harness), rows_before);
}

#[tokio::test]
async fn report_without_a_local_envelope_fails_closed() {
    let harness = harness("report-no-envelope", true);
    login(&harness).await;
    // An inbound row with no stored outer envelope cannot supply evidence; the
    // kernel must refuse locally instead of sending a degraded target.
    let id = http::base64url_encode(&[0x57u8; 16]);
    let (_, peer_address) = peer();
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq) \
                 VALUES (?1, 1, ?2, 1, 'delivered', 1234, 1234, 11)",
                rusqlite::params![id, peer_address],
            )?;
            Ok(())
        })
        .expect("seed inbound row without envelope");
    let before = harness.mock.requests().len();
    let error = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message { message_id: id },
            category: keel_contracts::report::ReportCategory::Spam,
            include_plaintext: false,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(
        harness.mock.requests().len(),
        before,
        "no request without evidence"
    );
}

#[tokio::test]
async fn report_oversized_plaintext_is_rejected_without_a_request() {
    let harness = harness("report-oversized", true);
    login(&harness).await;
    let id = [0x58u8; 16];
    inbound_text(&harness, id, &"a".repeat(17 * 1024));
    let before = harness.mock.requests().len();
    let error = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message {
                message_id: http::base64url_encode(&id),
            },
            category: keel_contracts::report::ReportCategory::Spam,
            include_plaintext: true,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(harness.mock.requests().len(), before);
}

#[tokio::test]
async fn report_undecryptable_text_is_rejected_without_a_request() {
    let harness = harness("report-undecryptable", true);
    login(&harness).await;
    let (peer_key, peer_address) = peer();
    // Sealed from the peer to itself, then stored as if it were inbound: the
    // row is well formed but this vault cannot open it.
    let sealed = envelope::seal(
        &peer_key,
        &peer_address,
        &peer_address,
        peer_key.public_key(),
        [0x59u8; 16],
        1_700_000_222_000,
        envelope::KIND_TEXT,
        &envelope::text_inner("not for us"),
    )
    .expect("seal");
    let bytes = envelope::encode(&sealed);
    let id_text = http::base64url_encode(&[0x59u8; 16]);
    harness
        .service
        .db()
        .with_connection(|connection| {
            connection.execute(
                "INSERT INTO messages \
                 (id, direction, peer, kind, status, sent_at, created_at, local_seq, envelope) \
                 VALUES (?1, 1, ?2, 1, 'delivered', 1700000222000, 1700000222000, 12, ?3)",
                rusqlite::params![id_text, peer_address, bytes],
            )?;
            Ok(())
        })
        .expect("seed undecryptable row");
    let before = harness.mock.requests().len();
    let error = harness
        .service
        .report_submit(keel_contracts::report::ReportSubmitRequest {
            target: keel_contracts::report::ReportTarget::Message {
                message_id: id_text,
            },
            category: keel_contracts::report::ReportCategory::Spam,
            include_plaintext: true,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(harness.mock.requests().len(), before);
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
        .set_relation(&blocked_peer, "blocked", Some(1), None)
        .expect("block");
    harness
        .service
        .set_relation(&accepted_peer, "accepted", None, None)
        .expect("accept");
    harness
        .service
        .set_relation(&requested_peer, "requested", None, None)
        .expect("request");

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
    assert_eq!(response.updated, 3, "only the three absent peers change");
    assert!(response.next.is_none());

    let relation = |peer: &str| harness.service.relation_of(peer).expect("relation");
    assert_eq!(relation(&blocked_peer), Relation::Blocked, "blocked wins");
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
    harness
        .service
        .set_relation(&blocked_peer, "blocked", Some(1), None)
        .expect("block");

    harness.mock.push_error(TransportError::Offline);
    let error = harness
        .service
        .relations_sync(RelationsSyncRequest { cursor: None })
        .await
        .expect_err("offline");
    assert_eq!(error.code, ErrorCode::Network);
    assert_eq!(
        harness.service.relation_of(&peer_a).expect("relation"),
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
        harness.service.relation_of(&peer_a).expect("relation"),
        Relation::None,
        "the valid row in the failed page is not applied"
    );
    assert_eq!(
        harness
            .service
            .relation_of(&blocked_peer)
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
                    duration_ms: None,
                    width: Some(1),
                    height: Some(1),
                }]),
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
        assert!(!super::messages::first_request_fits(MAX_TEXT_BYTES_FOR_TEST));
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

