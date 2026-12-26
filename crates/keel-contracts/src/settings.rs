use serde::{Deserialize, Serialize};

/// Hard-lock thresholds offered in Settings, in minutes. Soft lock is fixed and
/// not configurable.
pub const AUTO_LOCK_MINUTES_OPTIONS: [u32; 3] = [15, 60, 240];

/// One hour, matching the hard-lock default in `keel-platform`.
pub const DEFAULT_AUTO_LOCK_MINUTES: u32 = 60;

pub const DEFAULT_AUTO_DECRYPT_MESSAGES: bool = true;

pub const fn is_valid_auto_lock_minutes(value: u32) -> bool {
    matches!(value, 15 | 60 | 240)
}

/// Special expiry setting value for "clear local messages at next sign-in".
pub const MESSAGE_EXPIRY_NEXT_LOGIN: u64 = 0;

/// Three-day expiry setting value, in seconds.
pub const MESSAGE_EXPIRY_3D_SECS: u64 = 259_200;

/// Disappearing-message policy whitelist: Off (`None`), next sign-in (`0`),
/// 1 day, 3 days, or 7 days.
pub const fn is_valid_message_expiry_secs(value: Option<u64>) -> bool {
    matches!(value, None | Some(0 | 86_400 | 259_200 | 604_800))
}

/// Outbound inner `exp` whitelist: 1 day, 3 days, or 7 days. The
/// next-sign-in sentinel (`0`) is local-only and never goes into an inner.
pub const fn is_transmissible_message_expiry_secs(secs: u64) -> bool {
    matches!(secs, 86_400 | 259_200 | 604_800)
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
    pub auto_decrypt_messages: bool,
    pub auto_lock_minutes: u32,
    pub message_expiry_secs: Option<u64>,
    #[serde(default)]
    pub cache_cleanup_interval: CacheCleanupInterval,
}

/// Partial update: absent = unchanged, `null` = clear, value = set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    /// Explicit `null` is rejected at parse time (`INVALID_INPUT`); omit the
    /// field to leave the value unchanged.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_bool"
    )]
    pub auto_decrypt_messages: Option<bool>,
    /// Accepted as-is by serde; the core must reject values for which
    /// [`is_valid_auto_lock_minutes`] returns false with `INVALID_INPUT`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_lock_minutes: Option<u32>,
    /// Accepted as-is by serde; the core must reject values for which
    /// [`is_valid_message_expiry_secs`] returns false with `INVALID_INPUT`.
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

fn deserialize_present_bool<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    bool::deserialize(deserializer).map(Some)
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
    fn message_expiry_whitelist_covers_next_login_and_1_3_7_days() {
        assert_eq!(MESSAGE_EXPIRY_NEXT_LOGIN, 0);
        assert_eq!(MESSAGE_EXPIRY_3D_SECS, 259_200);
        for valid in [
            None,
            Some(MESSAGE_EXPIRY_NEXT_LOGIN),
            Some(86_400),
            Some(MESSAGE_EXPIRY_3D_SECS),
            Some(604_800),
        ] {
            assert!(is_valid_message_expiry_secs(valid), "{valid:?}");
        }
        for invalid in [
            Some(1),
            Some(3_600),
            Some(60_480),
            Some(86_401),
            Some(259_199),
            Some(259_201),
            Some(604_801),
            Some(u64::MAX),
        ] {
            assert!(!is_valid_message_expiry_secs(invalid), "{invalid:?}");
        }
    }

    #[test]
    fn transmissible_message_expiry_excludes_next_login_sentinel() {
        assert!(!is_transmissible_message_expiry_secs(
            MESSAGE_EXPIRY_NEXT_LOGIN
        ));
        for invalid in [0, 1, 3_600, 86_399, 86_401, 259_199, 259_201, 604_801] {
            assert!(!is_transmissible_message_expiry_secs(invalid), "{invalid}");
        }
        for valid in [86_400, MESSAGE_EXPIRY_3D_SECS, 604_800] {
            assert!(is_transmissible_message_expiry_secs(valid), "{valid}");
        }
    }

    #[test]
    fn auto_lock_minutes_use_camel_case_and_the_default_is_one_hour() {
        assert_eq!(DEFAULT_AUTO_LOCK_MINUTES, 60);
        assert_eq!(AUTO_LOCK_MINUTES_OPTIONS, [15, 60, 240]);

        let settings = Settings {
            auto_decrypt_messages: DEFAULT_AUTO_DECRYPT_MESSAGES,
            auto_lock_minutes: DEFAULT_AUTO_LOCK_MINUTES,
            message_expiry_secs: None,
            cache_cleanup_interval: CacheCleanupInterval::Daily,
        };
        let value = serde_json::to_value(&settings).expect("serialize");
        assert_eq!(value["autoDecryptMessages"], json!(true));
        assert!(value.get("autoDecrypt").is_none());
        assert_eq!(value["autoLockMinutes"], json!(60));
        assert!(value.get("lockTimeoutSecs").is_none());

        let patch: SettingsPatch =
            serde_json::from_value(json!({"autoLockMinutes": 15})).expect("patch");
        assert_eq!(patch.auto_lock_minutes, Some(15));

        let absent_auto: SettingsPatch = serde_json::from_value(json!({})).expect("absent");
        assert_eq!(absent_auto.auto_decrypt_messages, None);
        let set_auto: SettingsPatch =
            serde_json::from_value(json!({"autoDecryptMessages": false})).expect("set auto");
        assert_eq!(set_auto.auto_decrypt_messages, Some(false));
        assert!(
            serde_json::from_value::<SettingsPatch>(json!({"autoDecryptMessages": null}))
                .is_err(),
            "explicit null is not a valid patch value"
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
        let parsed: Settings = serde_json::from_value(json!({
            "autoDecryptMessages": false,
            "autoLockMinutes": 60,
            "messageExpirySecs": null
        }))
        .expect("settings without cache interval");
        assert_eq!(parsed.cache_cleanup_interval, CacheCleanupInterval::Daily);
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
