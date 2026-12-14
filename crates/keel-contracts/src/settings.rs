use serde::{Deserialize, Serialize};

pub const LOCK_TIMEOUT_OPTIONS: [u32; 4] = [300, 3600, 86400, 604800];

pub const fn is_valid_lock_timeout(value: u32) -> bool {
    matches!(value, 300 | 3600 | 86400 | 604800)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum CacheCleanupInterval {
    #[default]
    Daily,
    Weekly,
    Monthly,
}

/// Wire values of [`CacheCleanupInterval`], in declaration order. Kept in sync
/// with the enum by `cache_interval_list_matches_enum`.
pub const CACHE_CLEANUP_INTERVALS: [&str; 3] = ["daily", "weekly", "monthly"];

/// Returned by [`CacheCleanupInterval::parse`] for values outside the
/// whitelist; the core maps this to `INVALID_INPUT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidCacheCleanupInterval;

impl CacheCleanupInterval {
    pub fn parse(value: &str) -> Result<Self, InvalidCacheCleanupInterval> {
        match value {
            "daily" => Ok(Self::Daily),
            "weekly" => Ok(Self::Weekly),
            "monthly" => Ok(Self::Monthly),
            _ => Err(InvalidCacheCleanupInterval),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub auto_decrypt: bool,
    pub lock_timeout_secs: u32,
    pub message_expiry_secs: Option<u64>,
    #[serde(default)]
    pub cache_cleanup_interval: CacheCleanupInterval,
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
    /// Wire-wide on input: any string deserializes; the core must call
    /// [`CacheCleanupInterval::parse`] and map `Err` to `INVALID_INPUT`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_cleanup_interval: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsUpdateRequest {
    pub patch: SettingsPatch,
}

pub(crate) fn deserialize_some<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cache_interval_list_matches_enum() {
        let variants = [
            CacheCleanupInterval::Daily,
            CacheCleanupInterval::Weekly,
            CacheCleanupInterval::Monthly,
        ];
        assert_eq!(variants.len(), CACHE_CLEANUP_INTERVALS.len());
        for (interval, wire) in variants.iter().zip(CACHE_CLEANUP_INTERVALS) {
            assert_eq!(
                serde_json::to_value(interval).expect("serialize"),
                json!(wire)
            );
            assert_eq!(CacheCleanupInterval::parse(wire), Ok(*interval));
        }
    }

    #[test]
    fn cache_interval_parse_rejects_values_outside_the_whitelist() {
        assert_eq!(
            CacheCleanupInterval::parse("yearly"),
            Err(InvalidCacheCleanupInterval)
        );
        assert_eq!(
            CacheCleanupInterval::parse(""),
            Err(InvalidCacheCleanupInterval)
        );
        assert_eq!(
            CacheCleanupInterval::parse("Daily"),
            Err(InvalidCacheCleanupInterval)
        );
    }

    #[test]
    fn cache_interval_is_lowercase_and_defaults_to_daily() {
        for (interval, wire) in [
            (CacheCleanupInterval::Daily, "daily"),
            (CacheCleanupInterval::Weekly, "weekly"),
            (CacheCleanupInterval::Monthly, "monthly"),
        ] {
            assert_eq!(
                serde_json::to_value(interval).expect("serialize"),
                json!(wire)
            );
        }
        let legacy: Settings = serde_json::from_value(json!({
            "autoDecrypt": false,
            "lockTimeoutSecs": 3600,
            "messageExpirySecs": null
        }))
        .expect("legacy settings");
        assert_eq!(legacy.cache_cleanup_interval, CacheCleanupInterval::Daily);
        let patch: SettingsPatch =
            serde_json::from_value(json!({"cacheCleanupInterval": "yearly"}))
                .expect("patch accepts any string");
        assert_eq!(patch.cache_cleanup_interval.as_deref(), Some("yearly"));
        assert_eq!(
            CacheCleanupInterval::parse(patch.cache_cleanup_interval.as_deref().unwrap()),
            Err(InvalidCacheCleanupInterval)
        );
    }
}
