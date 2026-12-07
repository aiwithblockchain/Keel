use serde::{Deserialize, Serialize};

pub const LOCK_TIMEOUT_OPTIONS: [u32; 4] = [300, 3600, 86400, 604800];

pub const fn is_valid_lock_timeout(value: u32) -> bool {
    matches!(value, 300 | 3600 | 86400 | 604800)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub auto_decrypt: bool,
    pub lock_timeout_secs: u32,
    pub message_expiry_secs: Option<u64>,
}

/// Partial update: absent = unchanged, `null` = clear, value = set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_decrypt: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    /// Accepted as-is by serde; the core must reject values for which
    /// [`is_valid_lock_timeout`] returns false with `INVALID_INPUT`.
    pub lock_timeout_secs: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_some"
    )]
    pub message_expiry_secs: Option<Option<u64>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsUpdateRequest {
    pub patch: SettingsPatch,
}

fn deserialize_some<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}
