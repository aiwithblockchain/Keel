use serde::{Deserialize, Serialize};

use crate::push::PushState;
use crate::vault::VaultStatus;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreInitRequest {
    pub locale: String,
    pub app_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreInitResponse {
    pub contract_version: u32,
    pub vault: VaultStatus,
    pub push: PushState,
}
