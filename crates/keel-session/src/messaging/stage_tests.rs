//! S2-4 tests: sending, retry, inbound apply, pagination, sync, requests,
//! blocks, and receipts. Mock transport only.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use keel_contracts::error::ErrorCode;
use keel_contracts::messaging::{
    BlockListResponse, BlockRequest, ConversationListResponse, DeliveryStatus, MessageAckRequest,
    MessageDirection, MessageKind, MessageListRequest, MessageRetryRequest, MessageSendRequest,
    MessageStatus, RequestAcceptRequest, RequestListResponse, RequestRejectRequest,
    SyncPullRequest,
};
use keel_contracts::push::{NotificationPermission, PushState};
use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
use keel_core::keys::comm_key;
use keel_core::{KeyPair, Mnemonic, envelope};
use serde_json::{Value, json};

use super::MessagingService;
use super::error::TransportError;
use super::events::{MessagingEvent, MessagingEventSink};
use super::http;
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
        text: text.to_owned(),
    }
}

fn wire_envelope(request: &HttpRequest) -> envelope::Envelope {
    let body: Value = serde_json::from_slice(request.body.as_deref().expect("body")).expect("json");
    let wire =
        http::base64url_decode(body["envelope"].as_str().expect("envelope")).expect("base64url");
    envelope::decode(&wire).expect("decode")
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
    assert_eq!(requests.len(), 4);
    let envelope = wire_envelope(&requests[3]);
    assert_eq!(http::base64url_encode(&envelope.header.id), id);
    let sender_public = harness.vault.comm_public_key().expect("own key");
    let (_, inner) = envelope::open(&peer_key, &sender_public, &envelope).expect("open");
    assert_eq!(
        envelope::parse_inner(&inner).expect("inner"),
        envelope::InnerPayload::Text("retry me".into())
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
    assert_eq!(listed.messages.len(), 1);
    assert_eq!(listed.messages[0].direction, MessageDirection::In);
    assert_eq!(listed.messages[0].text.as_deref(), Some("hi"));
    assert_eq!(listed.messages[0].status, MessageStatus::Delivered);

    // An inbound request is not a conversation until it is accepted.
    let conversations: ConversationListResponse =
        harness.service.conversation_list().expect("conversations");
    assert!(conversations.conversations.is_empty());

    harness
        .service
        .set_relation(&peer_address, "accepted", None, None)
        .expect("accept locally");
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
async fn receipt_poll_persists_expiry_once_and_marks_the_conversation() {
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

    let conversations = harness
        .service
        .conversation_list()
        .expect("list")
        .conversations;
    assert_eq!(conversations.len(), 1);
    assert_eq!(
        conversations[0].last_message_status,
        Some(MessageStatus::Expired)
    );
    // Expiry settles the message, not the relationship.
    assert_eq!(
        conversations[0].relation,
        keel_contracts::messaging::Relation::Requested
    );

    // The row is terminal now, so it is no longer polled or re-emitted.
    assert!(harness.service.recover_missed_receipts().await);
    assert_eq!(expired_events(&harness.events.events()), 1);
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
async fn delivered_promotes_a_pending_request_but_undelivered_does_not() {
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

    // A rejection stays invisible: the relation must not move. `peer()` is
    // deterministic, so a second distinct address needs its own entropy.
    let (_, other) = peer_with([0x42; 16]);
    harness.mock.push_fn(accepted(6));
    let rejected = harness
        .service
        .message_send(send_request(&other, "client-2", "hello again"))
        .await
        .expect("send");
    assert_eq!(
        harness.service.relation_of(&other).expect("relation"),
        keel_contracts::messaging::Relation::Requested
    );
    harness.mock.push(
        200,
        json!({"statuses": [{"id": rejected.id, "status": "undelivered"}]})
            .to_string()
            .into_bytes(),
    );
    harness
        .service
        .refresh_receipts(std::slice::from_ref(&rejected.id))
        .await
        .expect("receipts");
    assert_eq!(
        harness.service.relation_of(&other).expect("relation"),
        keel_contracts::messaging::Relation::Requested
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
        .push(401, br#"{"code":"unauthorized"}"#.to_vec());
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
