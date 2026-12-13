use std::fmt;

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

/// Media kind supported in the first phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MediaKind {
    Image,
    Voice,
}

/// Whether an upload is the main media object or its preview image.
/// The preview variant is reserved for compatibility; this client only
/// uploads `Media` and never references `Preview`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MediaVariant {
    Media,
    Preview,
}

/// Phase reported by a media upload/download task.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MediaTaskPhase {
    Running,
    Completed,
    Failed,
    Cancelled,
}

/// What a running media task is doing. Older shells omit it, so the UI must
/// fall back to the phase and byte counts alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MediaTaskStage {
    Encrypting,
    Uploading,
    Downloading,
    Decrypting,
    Writing,
}

/// Local plaintext source; the core reads and encrypts it, the UI never sees
/// the content key.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum MediaPlaintextSource {
    Bytes { bytes: Vec<u8> },
    Handle { handle: String, size: u64 },
}

impl fmt::Debug for MediaPlaintextSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Bytes { bytes } => f.debug_struct("Bytes").field("len", &bytes.len()).finish(),
            Self::Handle { size, .. } => f
                .debug_struct("Handle")
                .field("handle", &"<redacted>")
                .field("size", size)
                .finish(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaExtraMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct MediaUploadRequest {
    pub task_id: String,
    pub upload_id: String,
    pub message_id: String,
    pub attachment_id: String,
    /// Recipient address; travels to the server as `X-Keel-To`.
    pub to: String,
    #[zeroize(skip)]
    pub variant: MediaVariant,
    #[zeroize(skip)]
    pub kind: MediaKind,
    pub mime: String,
    #[zeroize(skip)]
    pub plaintext_size: u64,
    pub plaintext: MediaPlaintextSource,
    #[zeroize(skip)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra_meta: Option<MediaExtraMeta>,
}

impl fmt::Debug for MediaUploadRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MediaUploadRequest")
            .field("task_id", &self.task_id)
            .field("upload_id", &self.upload_id)
            .field("message_id", &self.message_id)
            .field("attachment_id", &self.attachment_id)
            .field("to", &"<redacted>")
            .field("variant", &self.variant)
            .field("kind", &self.kind)
            .field("mime", &self.mime)
            .field("plaintext_size", &self.plaintext_size)
            .field("plaintext", &"<redacted>")
            .field("extra_meta", &self.extra_meta)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaUploadResponse {
    pub task_id: String,
    pub upload_id: String,
    pub media_id: String,
    pub attachment_id: String,
    pub variant: MediaVariant,
    pub accepted_at: u64,
    pub expires_at: u64,
    pub ciphertext_size: u64,
    pub ciphertext_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDownloadRequest {
    pub task_id: String,
    pub media_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaMeta {
    pub kind: MediaKind,
    pub mime: String,
    pub plaintext_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

/// Decrypted media returned to the UI. Large payloads should use a protected
/// temporary-file handle; inline bytes are only for small files.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum MediaPayload {
    Handle { handle: String },
    Bytes { bytes: Vec<u8> },
}

impl fmt::Debug for MediaPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Handle { .. } => f
                .debug_struct("Handle")
                .field("handle", &"<redacted>")
                .finish(),
            Self::Bytes { bytes } => f.debug_struct("Bytes").field("len", &bytes.len()).finish(),
        }
    }
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct MediaDownloadResponse {
    #[zeroize(skip)]
    pub task_id: String,
    #[zeroize(skip)]
    pub media_id: String,
    #[zeroize(skip)]
    pub meta: MediaMeta,
    pub payload: MediaPayload,
    #[zeroize(skip)]
    pub ciphertext_size: u64,
    #[zeroize(skip)]
    pub ciphertext_sha256: String,
    #[zeroize(skip)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plaintext_sha256: Option<String>,
    #[zeroize(skip)]
    pub expires_at: u64,
}

impl fmt::Debug for MediaDownloadResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MediaDownloadResponse")
            .field("task_id", &self.task_id)
            .field("media_id", &self.media_id)
            .field("meta", &self.meta)
            .field("payload", &self.payload)
            .field("ciphertext_size", &self.ciphertext_size)
            .field("ciphertext_sha256", &self.ciphertext_sha256)
            .field("plaintext_sha256", &self.plaintext_sha256)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaAckRequest {
    pub media_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaAckResponse {
    pub media_id: String,
    pub acked_at: Option<u64>,
    pub already_acked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCancelRequest {
    pub task_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCancelResponse {
    pub task_id: String,
    pub cancelled: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn assert_zeroize_on_drop<T: ZeroizeOnDrop>() {}

    #[test]
    fn secret_media_dtos_are_zeroize_on_drop() {
        assert_zeroize_on_drop::<MediaUploadRequest>();
        assert_zeroize_on_drop::<MediaDownloadResponse>();
        assert_zeroize_on_drop::<MediaPlaintextSource>();
        assert_zeroize_on_drop::<MediaPayload>();
    }

    #[test]
    fn plaintext_bytes_serialize_as_number_array() {
        let source = MediaPlaintextSource::Bytes {
            bytes: vec![0, 127, 255],
        };
        assert_eq!(
            serde_json::to_value(&source).unwrap(),
            json!({"kind": "bytes", "bytes": [0, 127, 255]})
        );

        let payload = MediaPayload::Bytes { bytes: vec![7, 8] };
        assert_eq!(
            serde_json::to_value(&payload).unwrap(),
            json!({"kind": "bytes", "bytes": [7, 8]})
        );
    }

    #[test]
    fn upload_request_uses_camel_case_and_redacts_plaintext() {
        let request = MediaUploadRequest {
            task_id: "task-1".into(),
            upload_id: "upload-1".into(),
            message_id: "msg-1".into(),
            attachment_id: "att-1".into(),
            to: "keel1recipient".into(),
            variant: MediaVariant::Media,
            kind: MediaKind::Image,
            mime: "image/jpeg".into(),
            plaintext_size: 12,
            plaintext: MediaPlaintextSource::Handle {
                handle: "/tmp/secret".into(),
                size: 12,
            },
            extra_meta: Some(MediaExtraMeta {
                duration_ms: None,
                width: Some(640),
                height: Some(480),
            }),
        };

        let value = serde_json::to_value(&request).unwrap();
        assert_eq!(value["taskId"], json!("task-1"));
        assert_eq!(value["to"], json!("keel1recipient"));
        assert_eq!(value["variant"], json!("media"));
        assert_eq!(value["kind"], json!("image"));
        assert_eq!(value["plaintext"]["kind"], json!("handle"));

        let debug = format!("{request:?}");
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("/tmp/secret"));
        assert!(!debug.contains("keel1recipient"));

        let without_meta = MediaUploadRequest {
            task_id: "task-1".into(),
            upload_id: "upload-1".into(),
            message_id: "msg-1".into(),
            attachment_id: "att-1".into(),
            to: "keel1recipient".into(),
            variant: MediaVariant::Media,
            kind: MediaKind::Image,
            mime: "image/jpeg".into(),
            plaintext_size: 12,
            plaintext: MediaPlaintextSource::Handle {
                handle: "/tmp/secret".into(),
                size: 12,
            },
            extra_meta: None,
        };
        let value = serde_json::to_value(&without_meta).unwrap();
        assert!(value.get("extraMeta").is_none());
    }

    #[test]
    fn download_response_redacts_payload() {
        let response = MediaDownloadResponse {
            task_id: "task-1".into(),
            media_id: "media-1".into(),
            meta: MediaMeta {
                kind: MediaKind::Voice,
                mime: "audio/mp4".into(),
                plaintext_size: 3,
                duration_ms: Some(1200),
                width: None,
                height: None,
            },
            payload: MediaPayload::Bytes {
                bytes: vec![1, 2, 3],
            },
            ciphertext_size: 32,
            ciphertext_sha256: "ab".into(),
            plaintext_sha256: None,
            expires_at: 1000,
        };

        let debug = format!("{response:?}");
        assert!(debug.contains("len"));
        assert!(!debug.contains("[1, 2, 3]"));

        let value = serde_json::to_value(&response).unwrap();
        assert_eq!(value["meta"]["durationMs"], json!(1200));
        assert_eq!(value["payload"]["kind"], json!("bytes"));
        assert!(value.get("plaintextSha256").is_none());
    }

    #[test]
    fn task_phase_serializes_camel_case() {
        assert_eq!(
            serde_json::to_value(MediaTaskPhase::Cancelled).unwrap(),
            json!("cancelled")
        );
    }
}
