//! Local cache stats and cleanup DTOs (S7).
//!
//! Only regenerable artifacts are cache: decrypted view copies, derived
//! thumbnails, logs and orphan temp files. Messages, received media
//! ciphertext, drafts and attachment keys are user data and never reported or
//! cleared here.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum CacheCategory {
    ViewCache,
    Thumbnails,
    Logs,
    OrphanTemp,
    Other,
}

/// Wire values of [`CacheCategory`], in declaration order. Kept in sync with
/// the enum by `cache_category_list_matches_enum`.
pub const CACHE_CATEGORIES: [&str; 5] = ["viewCache", "thumbnails", "logs", "orphanTemp", "other"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheCategoryStats {
    pub id: CacheCategory,
    pub bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_count: Option<u64>,
}

/// User data is reported but never cleared by the cache commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheUserDataStats {
    /// Message database files (main file plus WAL/SHM).
    pub database_bytes: u64,
    /// Protected media ciphertext store (`media-objects/`); 0 when unavailable.
    #[serde(default)]
    pub media_objects_bytes: u64,
    /// Shell-measured drafts; 0 when unavailable.
    pub draft_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStatsResponse {
    /// Sum of the cache categories only, never user data.
    pub total_bytes: u64,
    pub categories: Vec<CacheCategoryStats>,
    pub user_data: CacheUserDataStats,
    /// False when any measured subtree could not be sized exactly.
    pub precise: bool,
    /// Unix milliseconds.
    pub measured_at: u64,
}

/// Absent `scopes` clears every cache category.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheClearRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<CacheCategory>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheCategoryResult {
    pub id: CacheCategory,
    pub freed_bytes: u64,
    pub file_count: u64,
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheClearResponse {
    pub freed_bytes: u64,
    pub results: Vec<CacheCategoryResult>,
    /// Files skipped because a transfer or view still uses them.
    pub skipped_active: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cache_category_list_matches_enum() {
        let variants = [
            CacheCategory::ViewCache,
            CacheCategory::Thumbnails,
            CacheCategory::Logs,
            CacheCategory::OrphanTemp,
            CacheCategory::Other,
        ];
        assert_eq!(variants.len(), CACHE_CATEGORIES.len());
        for (category, wire) in variants.iter().zip(CACHE_CATEGORIES) {
            assert_eq!(
                serde_json::to_value(category).expect("serialize"),
                json!(wire)
            );
            assert_eq!(
                serde_json::from_value::<CacheCategory>(json!(wire)).expect("deserialize"),
                *category
            );
        }
    }

    #[test]
    fn stats_response_round_trips() {
        let response = CacheStatsResponse {
            total_bytes: 4096,
            categories: vec![CacheCategoryStats {
                id: CacheCategory::ViewCache,
                bytes: 3072,
                file_count: Some(2),
            }],
            user_data: CacheUserDataStats {
                database_bytes: 1_048_576,
                media_objects_bytes: 4096,
                draft_bytes: 0,
            },
            precise: true,
            measured_at: 7,
        };
        let value = serde_json::to_value(&response).expect("serialize");
        assert_eq!(value["categories"][0]["id"], "viewCache");
        assert_eq!(value["userData"]["databaseBytes"], 1_048_576);
        assert_eq!(value["userData"]["mediaObjectsBytes"], 4096);
        assert_eq!(
            serde_json::from_value::<CacheStatsResponse>(value).expect("deserialize"),
            response
        );
    }

    #[test]
    fn user_data_without_media_bytes_deserializes_as_zero() {
        let stats: CacheUserDataStats =
            serde_json::from_value(json!({"databaseBytes": 1, "draftBytes": 2}))
                .expect("deserialize");
        assert_eq!(stats.media_objects_bytes, 0);
    }

    #[test]
    fn clear_request_defaults_to_every_category() {
        let empty: CacheClearRequest = serde_json::from_value(json!({})).expect("deserialize");
        assert_eq!(empty.scopes, None);
        let scoped: CacheClearRequest =
            serde_json::from_value(json!({"scopes": ["viewCache", "logs"]})).expect("deserialize");
        assert_eq!(
            scoped.scopes,
            Some(vec![CacheCategory::ViewCache, CacheCategory::Logs])
        );
        assert!(serde_json::from_value::<CacheClearRequest>(json!({"scopes": ["mail"]})).is_err());
    }
}
