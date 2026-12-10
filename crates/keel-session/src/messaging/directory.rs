//! Address directory lookup (`GET /v1/directory/{addr}`, contract §1).
//!
//! The address is validated and re-encoded locally before it becomes a path
//! segment, so a malformed or mixed-case input cannot smuggle URL syntax into
//! the request.

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::messaging::{DirectoryLookupRequest, DirectoryLookupResponse};

use super::http;
use super::transport::HttpMethod;
use super::{MessagingService, internal_error};

impl MessagingService {
    pub async fn directory_lookup(
        &self,
        request: DirectoryLookupRequest,
    ) -> Result<DirectoryLookupResponse, CommandError> {
        self.require_network()?;
        let decoded = keel_core::address::decode(&request.address)
            .map_err(|_| CommandError::new(ErrorCode::InvalidInput))?;
        let canonical =
            keel_core::address::encode(&decoded.public_key).map_err(|_| internal_error())?;

        let bytes = self
            .authorized_json(HttpMethod::Get, &format!("/v1/directory/{canonical}"), None)
            .await?;
        http::decode_json::<DirectoryLookupResponse>(&bytes).map_err(CommandError::from)
    }
}
