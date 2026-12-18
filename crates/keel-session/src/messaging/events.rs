//! The messaging events the kernel emits; the shell turns them into
//! platform events. Events are wake-up signals only: correctness never depends
//! on them (a reconnect resumes from the cursor and lists are refetched).

use keel_contracts::events::{
    CONNECTION_ERROR_EVENT, ConnectionErrorPayload, MEDIA_DOWNLOAD_PROGRESS_EVENT,
    MEDIA_UPLOAD_PROGRESS_EVENT, MESSAGE_RECEIVED_EVENT, MESSAGES_EXPIRED_EVENT,
    MediaDownloadProgressPayload, MediaUploadProgressPayload, MessageReceivedPayload,
    MessagesExpiredPayload, RECEIPT_UPDATED_EVENT, RELATION_UPDATED_EVENT, REQUEST_UPDATED_EVENT,
    ReceiptUpdatedPayload, RelationUpdatedPayload, RequestUpdatedPayload, SESSION_UPDATED_EVENT,
    SessionUpdatedPayload, WS_STATUS_EVENT, WsStatusPayload,
};

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum MessagingEvent {
    MessageReceived(MessageReceivedPayload),
    RequestUpdated(RequestUpdatedPayload),
    ReceiptUpdated(ReceiptUpdatedPayload),
    RelationUpdated(RelationUpdatedPayload),
    SessionUpdated(SessionUpdatedPayload),
    MediaUploadProgress(MediaUploadProgressPayload),
    MediaDownloadProgress(MediaDownloadProgressPayload),
    ConnectionError(ConnectionErrorPayload),
    WsStatus(WsStatusPayload),
    MessagesExpired(MessagesExpiredPayload),
}

impl MessagingEvent {
    /// Contract event name the shell emits.
    pub fn name(&self) -> &'static str {
        match self {
            Self::MessageReceived(_) => MESSAGE_RECEIVED_EVENT,
            Self::RequestUpdated(_) => REQUEST_UPDATED_EVENT,
            Self::ReceiptUpdated(_) => RECEIPT_UPDATED_EVENT,
            Self::RelationUpdated(_) => RELATION_UPDATED_EVENT,
            Self::SessionUpdated(_) => SESSION_UPDATED_EVENT,
            Self::MediaUploadProgress(_) => MEDIA_UPLOAD_PROGRESS_EVENT,
            Self::MediaDownloadProgress(_) => MEDIA_DOWNLOAD_PROGRESS_EVENT,
            Self::ConnectionError(_) => CONNECTION_ERROR_EVENT,
            Self::WsStatus(_) => WS_STATUS_EVENT,
            Self::MessagesExpired(_) => MESSAGES_EXPIRED_EVENT,
        }
    }
}

pub trait MessagingEventSink: Send + Sync {
    /// Must not block: the messaging loop calls this while it owns its state.
    fn emit(&self, event: MessagingEvent);
}

/// Used until the shell registers its platform emitter, and in tests without
/// event assertions.
#[allow(dead_code)]
pub(crate) struct NoopSink;

impl MessagingEventSink for NoopSink {
    fn emit(&self, _event: MessagingEvent) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_match_the_contract_constants() {
        assert_eq!(
            MessagingEvent::MessageReceived(MessageReceivedPayload {
                message_id: "id".into(),
                server_seq: 1,
                unread_count: None,
            })
            .name(),
            "message-received"
        );
        assert_eq!(
            MessagingEvent::RequestUpdated(RequestUpdatedPayload { pending_count: 0 }).name(),
            "request-updated"
        );
        assert_eq!(
            MessagingEvent::RelationUpdated(RelationUpdatedPayload { blocked_count: 0 }).name(),
            "relation-updated"
        );
        assert_eq!(
            MessagingEvent::SessionUpdated(SessionUpdatedPayload {
                logged_in: false,
                access_expires_at: None,
            })
            .name(),
            "session-updated"
        );
        assert_eq!(
            MessagingEvent::ConnectionError(ConnectionErrorPayload {
                close_code: 4400,
                at: 1,
            })
            .name(),
            "connection-error"
        );
        assert_eq!(
            MessagingEvent::MessagesExpired(MessagesExpiredPayload {
                message_ids: vec!["m".into()],
                media_ids: Vec::new(),
            })
            .name(),
            "messages-expired"
        );
        assert_eq!(
            MessagingEvent::WsStatus(keel_contracts::events::WsStatusPayload {
                state: keel_contracts::events::WsConnectionState::Connected,
                attempt: None,
                retry_in_ms: None,
                close_code: None,
            })
            .name(),
            "ws-status"
        );
    }
}
