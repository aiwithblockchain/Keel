use std::fmt;

use serde::{Deserialize, Serialize};

use crate::error::ErrorCode;
use crate::media::MediaTaskPhase;
use crate::vault::VaultLockReason;

pub const PUSH_WAKE_EVENT: &str = "push-wake";
pub const BIO_INVALIDATED_EVENT: &str = "bio-invalidated";
pub const APP_LOCKED_EVENT: &str = "app-locked";
pub const SOFT_LOCKED_EVENT: &str = "soft-locked";
pub const MEDIA_UPLOAD_PROGRESS_EVENT: &str = "media-upload-progress";
pub const MEDIA_DOWNLOAD_PROGRESS_EVENT: &str = "media-download-progress";

pub const UI_EVENTS: [&str; 6] = [
    PUSH_WAKE_EVENT,
    BIO_INVALIDATED_EVENT,
    APP_LOCKED_EVENT,
    SOFT_LOCKED_EVENT,
    MEDIA_UPLOAD_PROGRESS_EVENT,
    MEDIA_DOWNLOAD_PROGRESS_EVENT,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushWakePayload {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftLockedPayload {}

/// Why the OS-protected biometric key can no longer be used.
///
/// Serialized with the same stable string as the matching command error code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum BioInvalidatedCode {
    KeyInvalidated,
}

impl BioInvalidatedCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::KeyInvalidated => ErrorCode::BiometricKeyInvalidated.as_str(),
        }
    }
}

const BIO_INVALIDATED_CODE_VARIANTS: [&str; 1] = [ErrorCode::BiometricKeyInvalidated.as_str()];

impl Serialize for BioInvalidatedCode {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for BioInvalidatedCode {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = String::deserialize(deserializer)?;
        if value == Self::KeyInvalidated.as_str() {
            Ok(Self::KeyInvalidated)
        } else {
            Err(serde::de::Error::unknown_variant(
                &value,
                &BIO_INVALIDATED_CODE_VARIANTS,
            ))
        }
    }
}

impl fmt::Display for BioInvalidatedCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BioInvalidatedPayload {
    pub code: BioInvalidatedCode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLockedPayload {
    pub reason: VaultLockReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaUploadProgressPayload {
    pub task_id: String,
    pub upload_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    pub phase: MediaTaskPhase,
    pub uploaded_bytes: u64,
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<crate::error::CommandError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDownloadProgressPayload {
    pub task_id: String,
    pub media_id: String,
    pub phase: MediaTaskPhase,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<crate::error::CommandError>,
}
