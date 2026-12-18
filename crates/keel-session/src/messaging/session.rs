//! Login, token refresh, and login state (contract §1, §3).
//!
//! Access tokens live only in memory; the refresh token goes through
//! [`RefreshTokenStore`](super::tokens::RefreshTokenStore). Every outbound call
//! first checks the kernel network gate and re-checks it after the response, so
//! a lock that lands mid-request discards the result and closes the session.
//!
//! The `session_login` request is empty: only the kernel holds the key and the
//! HTTP client, so it fetches the challenge, signs it, and verifies it itself.
//! Nothing caller-supplied is ever trusted.

use std::sync::atomic::Ordering;
use std::time::Duration;

use keel_contracts::error::CommandError;
use keel_contracts::events::SessionUpdatedPayload;
use keel_contracts::messaging::{
    ConnectionError, SessionLoginRequest, SessionLogoutResponse, SessionStatus,
};
use serde::Deserialize;
use serde_json::json;
use zeroize::Zeroizing;

use super::error::TransportError;
use super::events::MessagingEvent;
use super::http;
use super::tokens::{AccessToken, CredentialState, RefreshCredential, decode};
use super::transport::{HttpMethod, RequestClass};
use super::{MessagingService, auth_failed, internal_error};

/// Access tokens this close to expiry are refreshed before use.
const ACCESS_SKEW_MS: u64 = 30_000;

/// Login state; cleared by logout and by the kernel lock hook.
#[derive(Default)]
pub(crate) struct SessionState {
    access: Option<AccessToken>,
    address: Option<String>,
    refresh_expires_at: Option<u64>,
    /// Set by a terminal 4400 close; cleared when a connection authenticates.
    connection_error: Option<ConnectionError>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChallengeResponse {
    challenge_id: String,
    challenge: String,
    iat: u64,
    purpose: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialsResponse {
    address: String,
    access_token: String,
    access_expires_at: u64,
    refresh_token: String,
    refresh_expires_at: u64,
    #[serde(default)]
    #[allow(dead_code)]
    is_new_account: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteChallengeResponse {
    challenge_id: String,
    challenge: String,
    purpose: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteAcceptedResponse {
    task_id: String,
    accepted_at: u64,
    #[serde(default)]
    already_accepted: Option<bool>,
}

/// A 2xx `POST /v1/account/delete` acceptance. The local erase may only run
/// after this value exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountDeleteAccepted {
    pub task_id: String,
    pub accepted_at: u64,
    pub already_accepted: Option<bool>,
}

impl MessagingService {
    pub fn session_status(&self) -> Result<SessionStatus, CommandError> {
        // The vault lock is the first gate: without the vault address the
        // binding cannot be verified, and the platform store may refuse reads
        // while locked (errSecInteractionNotAllowed), which must not turn into
        // INTERNAL. Locked therefore reports logged_out without touching the
        // stored credential.
        let vault_address = self.vault.chat_address().ok();
        let mut logged_in = false;
        let mut refresh_expires_at = None;
        if let Some(expected) = vault_address.as_deref()
            && let Some(encoded) = self.tokens.load().map_err(|_| internal_error())?
        {
            match decode(encoded.as_str()) {
                CredentialState::Valid(credential) => {
                    refresh_expires_at = Some(credential.refresh_expires_at);
                    if credential.address != expected {
                        // Bound to another identity: never usable here. Clear
                        // it best-effort; the exact comparison above is what
                        // keeps `logged_in` false even if clearing fails.
                        let _ = self.tokens.clear();
                    } else if credential.refresh_expires_at > self.clock.now_ms() {
                        logged_in = true;
                    }
                    // Expired: report false and keep the value; the next
                    // refresh gets a server 401 and clears it then.
                }
                CredentialState::Legacy => {
                    // A bare pre-versioning token cannot be verified: fail
                    // closed and drop it once.
                    let _ = self.tokens.clear();
                }
                CredentialState::Unsupported => {
                    // Newer format, older build: unusable, but never erased.
                }
            }
        }
        // Taken before the session lock: `chat_address` takes the vault lock,
        // and command code must never take that while holding a messaging lock.
        let state = self.state();
        Ok(SessionStatus {
            // After a restart the in-memory session is empty; while the vault
            // is unlocked it still knows the account address.
            address: state.address.clone().or(vault_address),
            logged_in,
            access_expires_at: state.access.as_ref().map(AccessToken::expires_at_ms),
            refresh_expires_at: refresh_expires_at.or(state.refresh_expires_at),
            connection_error: state.connection_error,
            // Latest snapshot written by the supervisor before each
            // `ws-status` emit; a cold read starts from the same value.
            connection: self.ws_status(),
        })
    }

    /// Runs the whole login flow: fetch a challenge, sign it with the
    /// communication key, verify, and store the tokens.
    ///
    /// Holds `refresh_guard` for the entire flow — the same mutex every refresh
    /// takes before it reads and commits a rotated credential — so a refresh
    /// response that was in flight before this login can never commit after
    /// its credentials. The login is the last writer. A logout attempted while
    /// a login holds the guard fails closed with INTERNAL, exactly as it does
    /// while a refresh holds it (see `session_logout`); retrying after the
    /// flow settles is the intended recovery.
    pub async fn session_login(
        &self,
        _request: SessionLoginRequest,
    ) -> Result<SessionStatus, CommandError> {
        // Capture before waiting for the guard: a clear that lands while this
        // login is queued must still invalidate it in `apply_credentials`.
        let started_epoch = self.session_epoch();
        self.require_network()?;
        let _guard = self.refresh_guard.lock().await;
        // A clear may have landed while this login was queued behind a refresh.
        // Standing down here saves a challenge/verify the server would sign for
        // a session that is already gone; nothing was written, so no store
        // cleanup is owed.
        if self.session_epoch() != started_epoch {
            return Err(auth_failed());
        }
        let public_key = self.vault.comm_public_key()?;

        let challenge_body = json!({ "pk": http::base64url_encode(&public_key) });
        let bytes = http::request_json(
            &*self.http,
            HttpMethod::Post,
            self.url("/v1/auth/challenge"),
            None,
            Some(&challenge_body),
        )
        .await
        .map_err(CommandError::from)?;
        let challenge: ChallengeResponse = http::decode_json(&bytes).map_err(CommandError::from)?;
        if challenge.purpose != "login" {
            return Err(internal_error());
        }
        let challenge_bytes =
            http::base64url_decode(&challenge.challenge).ok_or_else(internal_error)?;
        let signature = self.vault.sign_login(&challenge_bytes, challenge.iat)?;

        // A lock may have landed while the challenge was in flight.
        self.require_network()?;
        let verify_body = json!({
            "challengeId": challenge.challenge_id,
            "sig": http::base64url_encode(&signature),
        });
        let bytes = http::request_json(
            &*self.http,
            HttpMethod::Post,
            self.url("/v1/auth/verify"),
            None,
            Some(&verify_body),
        )
        .await
        .map_err(CommandError::from)?;
        let credentials: CredentialsResponse =
            http::decode_json(&bytes).map_err(CommandError::from)?;
        self.require_network()?;
        self.apply_credentials(credentials, started_epoch, None)?;
        drop(_guard);
        let push_store = self.vault.push_store();
        push_store.set_registered(false);
        // Verify clears every push token for this address server-side and the
        // in-memory dedupe must not hide the fresh registration that follows.
        push_store.clear_last_success();
        self.sync_push_registration().await;
        self.session_status()
    }

    /// Runs the G3 server-deletion flow: fetch a `purpose=delete` challenge,
    /// sign `{act:"delete",pk,ch,nonce}` with the communication key, submit
    /// `POST /v1/account/delete`, and return the 2xx acceptance.
    ///
    /// Any transport failure (including NETWORK) is returned as-is. The caller
    /// must only erase local data after an `Ok` value and must never downgrade
    /// a failed request to a local-only delete.
    pub async fn delete_account(&self) -> Result<AccountDeleteAccepted, CommandError> {
        self.require_network()?;
        let public_key = self.vault.comm_public_key()?;
        let challenge_body = json!({
            "pk": http::base64url_encode(&public_key),
            "purpose": "delete",
        });
        let bytes = http::request_json(
            &*self.http,
            HttpMethod::Post,
            self.url("/v1/auth/challenge"),
            None,
            Some(&challenge_body),
        )
        .await
        .map_err(CommandError::from)?;
        let challenge: DeleteChallengeResponse =
            http::decode_json(&bytes).map_err(CommandError::from)?;
        if challenge.purpose != "delete" {
            return Err(internal_error());
        }
        let challenge_bytes =
            http::base64url_decode(&challenge.challenge).ok_or_else(internal_error)?;
        if challenge_bytes.len() != 32 {
            return Err(internal_error());
        }
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).map_err(|_| internal_error())?;
        let signature = self.vault.sign_account_delete(&challenge_bytes, &nonce)?;

        // A lock may have landed while the challenge was in flight.
        self.require_network()?;
        let delete_body = json!({
            "challengeId": challenge.challenge_id,
            "nonce": http::base64url_encode(&nonce),
            "sig": http::base64url_encode(&signature),
        });
        let bytes = self
            .authorized_json(HttpMethod::Post, "/v1/account/delete", Some(&delete_body))
            .await?;
        let accepted: DeleteAcceptedResponse =
            http::decode_json(&bytes).map_err(CommandError::from)?;
        Ok(AccountDeleteAccepted {
            task_id: accepted.task_id,
            accepted_at: accepted.accepted_at,
            already_accepted: accepted.already_accepted,
        })
    }

    /// Local-only logout: the contract has no logout endpoint; the server
    /// revokes the family on the next login or password change.
    ///
    /// The refresh token must leave the platform store before the session is
    /// reported as logged out; a store failure surfaces as an error and leaves
    /// the session intact so the user can retry.
    ///
    /// The clear holds `refresh_guard`, the same mutex every refresh takes
    /// before it reads the credential and commits a rotated one. A busy guard
    /// fails closed (INTERNAL) rather than clearing underneath a refresh whose
    /// 200 is about to land: that response would write a fresh token back and
    /// flip the session to logged-in after the user saw a logged-out result.
    /// Retrying after the refresh settles gives the same last-writer-wins
    /// outcome the user asked for, without the resurrection window.
    pub fn session_logout(&self) -> Result<SessionLogoutResponse, CommandError> {
        let _guard = self
            .refresh_guard
            .try_lock()
            .map_err(|_| internal_error())?;
        self.push_unregister_before_logout();
        self.clear_session()?;
        // Only the regenerable decrypted views go; persisted messages, media
        // ciphertext and drafts stay with the device.
        self.clear_media_temp();
        // Best effort: a closed database (locked vault) or a fence refusal
        // (`EpochChanged`, `EraseLatched`) must not make logout fail; the
        // frames stay encrypted at rest and the next build purges them.
        let _ = self.db.clear_quarantine(self.gate(), self.storage_epoch());
        Ok(SessionLogoutResponse { logged_out: true })
    }

    /// Erases in-memory credentials and decrypted media for account deletion:
    /// cancels in-flight media tasks, drops the temp files and handles, clears
    /// the refresh token and the login state. The shell owns the WS supervisor
    /// and persisted data; it calls this before dropping the service. Best
    /// effort and idempotent: a token-store failure is only logged by the
    /// caller's own explicit Keychain clear.
    pub fn erase_credentials(&self) {
        // Bump before any credential change: a writer committing after the
        // token clear must already see the new epoch.
        self.session_epoch.fetch_add(1, Ordering::SeqCst);
        {
            let mut tasks = self
                .media_tasks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for flag in tasks.values() {
                flag.store(true, Ordering::SeqCst);
            }
            tasks.clear();
        }
        // Also clears the handle map and the kernel temp directory.
        self.clear_media_temp();
        let _ = self.tokens.clear();
        self.forget_session();
    }

    /// A fresh access token for the WS handshake, refreshing if needed.
    pub(crate) async fn access_token_for_ws(&self) -> Result<Zeroizing<String>, CommandError> {
        self.require_network()?;
        if let Some((token, expires_at_ms)) = self.current_access()
            && self.access_is_fresh(expires_at_ms)
        {
            return Ok(token);
        }
        self.refresh_inner(false).await?;
        match self.current_access() {
            Some((token, expires_at_ms)) if self.access_is_fresh(expires_at_ms) => Ok(token),
            _ => Err(internal_error()),
        }
    }

    /// One forced refresh for a 4401 close; the caller logs out on failure.
    pub(crate) async fn recover_auth(&self) -> Result<(), CommandError> {
        self.refresh_inner(true).await.map(|_| ())
    }

    /// Drops the login state without touching local message or media data.
    /// Best effort: used where the credential is already dead (4401, 401) or
    /// the vault locked mid-flight, so a storage failure cannot be surfaced to
    /// anyone.
    pub(crate) fn end_session(&self) {
        // Bump before the token clear: a refresh committing between the clear
        // and the state reset must already be rejected. `forget_session` bumps
        // again below; the counter is monotonic, so the extra step is benign.
        self.session_epoch.fetch_add(1, Ordering::SeqCst);
        let _ = self.tokens.clear();
        // A forced end survives the process: decrypted temp media must not.
        self.clear_media_temp();
        // Best effort and deliberately swallowed: a lock/erase that won the
        // race (`EpochChanged`) or a closed database must not surface a failed
        // forced end.
        let _ = self.db.clear_quarantine(self.gate(), self.storage_epoch());
        self.forget_session();
    }

    /// Deletes every decrypted media temp file and forgets the handles; core
    /// stays the only creator and deleter of this directory (§2.4).
    ///
    /// Delete-only and leaseless by design: it never creates anything, so it
    /// is safe on the erase path (a no-op once the deletion segment removed
    /// the tree) and is not one of the 23 fenced write points.
    ///
    /// Known older race (B1-1 review, kept by design): this path does not take
    /// the storage gate read side or `media_ops`, unlike the new fenced
    /// materialization/cleanup paths (lock order gate -> media_ops -> DB). A
    /// concurrent materialization may therefore write and register a temp
    /// view after this directory scan has finished, leaving an orphan
    /// plaintext until the next lock hook, startup prepare, or cache clear.
    /// That view is regenerable with no durable state change, and the lock
    /// hook/erase deletion segment still removes the directory, so unifying the
    /// lock order here is not required for correctness.
    fn clear_media_temp(&self) {
        super::media::clear_temp_dir(&self.media_temp_dir);
        self.media_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    /// Sends an authenticated request, refreshing once on a 401 and replaying.
    pub(crate) async fn authorized_json(
        &self,
        method: HttpMethod,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<Vec<u8>, CommandError> {
        self.authorized_json_with_deadline(method, path, body, None)
            .await
    }

    /// Sends one authenticated JSON request using only the current fresh
    /// access token, never refreshing. Used by logout push unregistration
    /// while `refresh_guard` is held: a missing/near-expiry token or a 401
    /// gives up immediately instead of waiting on the guard the caller owns.
    pub(crate) async fn authorized_json_no_refresh(
        &self,
        method: HttpMethod,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<Vec<u8>, CommandError> {
        self.require_network()?;
        let Some((token, expires_at_ms)) = self.current_access() else {
            return Err(auth_failed());
        };
        if !self.access_is_fresh(expires_at_ms) {
            return Err(auth_failed());
        }
        let result = http::request_json(
            &*self.http,
            method,
            self.url(path),
            Some(token.as_str()),
            body,
        )
        .await;
        match result {
            Ok(bytes) => {
                self.require_network()?;
                Ok(bytes)
            }
            Err(error) => Err(error.into()),
        }
    }

    /// [`Self::authorized_json`] with a whole-request deadline override; the
    /// receipt status poll uses this so it never waits the full JSON deadline.
    pub(crate) async fn authorized_json_with_deadline(
        &self,
        method: HttpMethod,
        path: &str,
        body: Option<&serde_json::Value>,
        deadline: Option<Duration>,
    ) -> Result<Vec<u8>, CommandError> {
        self.require_network()?;
        let mut refreshed = false;
        loop {
            let token = match self.current_access() {
                Some((token, expires_at_ms)) if self.access_is_fresh(expires_at_ms) => token,
                _ => {
                    self.refresh_inner(false).await?;
                    match self.current_access() {
                        Some((token, expires_at_ms)) if self.access_is_fresh(expires_at_ms) => {
                            token
                        }
                        _ => return Err(internal_error()),
                    }
                }
            };
            let result = match deadline {
                Some(deadline) => {
                    http::request_json_with_deadline(
                        &*self.http,
                        method,
                        self.url(path),
                        Some(token.as_str()),
                        body,
                        deadline,
                    )
                    .await
                }
                None => {
                    http::request_json(
                        &*self.http,
                        method,
                        self.url(path),
                        Some(token.as_str()),
                        body,
                    )
                    .await
                }
            };
            match result {
                Ok(bytes) => {
                    // Discard a response that raced a lock.
                    self.require_network()?;
                    return Ok(bytes);
                }
                Err(TransportError::Server { status: 401, .. }) if !refreshed => {
                    refreshed = true;
                    self.refresh_inner(true).await?;
                }
                Err(error) => return Err(error.into()),
            }
        }
    }

    /// Sends an authenticated raw request, refreshing once on a 401 and
    /// replaying. Used by media upload/ack, whose body is not JSON.
    pub(crate) async fn authorized_raw(
        &self,
        method: HttpMethod,
        path: &str,
        body: Option<Vec<u8>>,
        headers: Vec<(String, String)>,
        content_type: Option<String>,
        class: RequestClass,
    ) -> Result<Vec<u8>, CommandError> {
        self.require_network()?;
        let mut refreshed = false;
        loop {
            let token = match self.current_access() {
                Some((token, expires_at_ms)) if self.access_is_fresh(expires_at_ms) => token,
                _ => {
                    self.refresh_inner(false).await?;
                    match self.current_access() {
                        Some((token, expires_at_ms)) if self.access_is_fresh(expires_at_ms) => {
                            token
                        }
                        _ => return Err(internal_error()),
                    }
                }
            };
            let result = http::request_raw(
                &*self.http,
                method,
                self.url(path),
                Some(token.as_str()),
                body.clone(),
                headers.clone(),
                content_type.clone(),
                class,
            )
            .await;
            match result {
                Ok(bytes) => {
                    self.require_network()?;
                    return Ok(bytes);
                }
                Err(TransportError::Server { status: 401, .. }) if !refreshed => {
                    refreshed = true;
                    self.refresh_inner(true).await?;
                }
                Err(error) => return Err(error.into()),
            }
        }
    }

    async fn refresh_inner(&self, force: bool) -> Result<SessionStatus, CommandError> {
        let started_epoch = self.session_epoch();
        self.require_network()?;
        let _guard = self.refresh_guard.lock().await;

        // Another task may have refreshed while this one waited for the guard.
        if !force
            && let Some((_, expires_at_ms)) = self.current_access()
            && self.access_is_fresh(expires_at_ms)
        {
            return self.session_status();
        }

        // Validate the persisted credential before any network call: a value
        // that is legacy, bound to another identity or expired is cleared here
        // (fail closed) so it is never sent to the server.
        let expected = match self.vault.chat_address() {
            Ok(address) => address,
            Err(_) => return Err(auth_failed()),
        };
        let encoded = match self.tokens.load() {
            Ok(Some(encoded)) => encoded,
            Ok(None) => return Err(auth_failed()),
            Err(_) => return Err(internal_error()),
        };
        let credential = match decode(encoded.as_str()) {
            CredentialState::Valid(credential) => credential,
            CredentialState::Legacy => {
                let _ = self.tokens.clear();
                return Err(auth_failed());
            }
            CredentialState::Unsupported => return Err(auth_failed()),
        };
        if credential.address != expected || credential.refresh_expires_at <= self.clock.now_ms() {
            let _ = self.tokens.clear();
            return Err(auth_failed());
        }
        let refresh_token = credential.token;
        let body = json!({ "refreshToken": refresh_token.as_str() });
        let bytes = match http::request_json(
            &*self.http,
            HttpMethod::Post,
            self.url("/v1/auth/refresh"),
            None,
            Some(&body),
        )
        .await
        {
            Ok(bytes) => bytes,
            Err(TransportError::Server { status: 401, .. }) => {
                self.end_session();
                return Err(auth_failed());
            }
            Err(error) => return Err(error.into()),
        };
        let credentials: CredentialsResponse =
            http::decode_json(&bytes).map_err(CommandError::from)?;
        // A refresh that completed after a lock must not resurrect the session.
        if let Err(error) = self.require_network() {
            self.end_session();
            return Err(error);
        }
        self.apply_credentials(credentials, started_epoch, Some(&encoded))?;
        self.session_status()
    }

    fn apply_credentials(
        &self,
        credentials: CredentialsResponse,
        started_epoch: u64,
        prior: Option<&Zeroizing<String>>,
    ) -> Result<(), CommandError> {
        // A clear that landed while this response was in flight wins: drop the
        // credentials instead of resurrecting the session.
        if self.credential_writer_is_stale(started_epoch, prior) {
            return Err(auth_failed());
        }
        // Bind the server's answer to the unlocked vault before persisting
        // anything. A refresh token left in the Keychain by another install or
        // another account must not silently resurrect a different identity.
        // A rejection is a "logout + drop the invalid token": only credentials
        // are cleared. Local messages, media, drafts and the quarantine area
        // stay; sending resumes only after a fresh login.
        let expected = match self.vault.chat_address() {
            Ok(address) => address,
            Err(_) => {
                self.forget_session();
                let _ = self.tokens.clear();
                return Err(auth_failed());
            }
        };
        // Both sides are canonical lowercase `kl1…`; compare exactly. Do not
        // add trim/uppercase tolerance, or two identities could compare equal.
        if credentials.address != expected {
            self.forget_session();
            let _ = self.tokens.clear();
            return Err(auth_failed());
        }
        // Persist the credential together with the identity it was verified
        // against (`expected`, the vault's own address, not the server echo)
        // and its refresh expiry, in one versioned value.
        let credential = RefreshCredential {
            token: Zeroizing::new(credentials.refresh_token),
            address: expected,
            refresh_expires_at: credentials.refresh_expires_at,
        };
        // Re-check immediately before the store: the epoch can move between the
        // entry check and here — a forced end that cleared the token is exactly
        // that window. Same treatment as the entry check: discard, AUTH_FAILED.
        if self.credential_writer_is_stale(started_epoch, prior) {
            return Err(auth_failed());
        }
        self.tokens
            .store(&credential.encode())
            .map_err(|_| internal_error())?;
        let access_expires_at = credentials.access_expires_at;
        let mut state = self.state();
        state.access = Some(AccessToken::new(
            credentials.access_token,
            credentials.access_expires_at,
        ));
        state.address = Some(credentials.address);
        state.refresh_expires_at = Some(credentials.refresh_expires_at);
        state.connection_error = None;
        drop(state);
        self.emit(MessagingEvent::SessionUpdated(SessionUpdatedPayload {
            logged_in: true,
            access_expires_at: Some(access_expires_at),
        }));
        Ok(())
    }

    /// True when a credential writer that started at `started_epoch` must stand
    /// down: some clear/forced end has moved the epoch since. The store is only
    /// cleared when it still holds exactly the value this attempt started from;
    /// a newer login may already own the slot, and erasing that token would log
    /// the user out for real.
    fn credential_writer_is_stale(
        &self,
        started_epoch: u64,
        prior: Option<&Zeroizing<String>>,
    ) -> bool {
        if self.session_epoch() == started_epoch {
            return false;
        }
        if let Some(prior) = prior
            && matches!(
                self.tokens.load(),
                Ok(Some(current)) if current.as_str() == prior.as_str()
            )
        {
            let _ = self.tokens.clear();
        }
        true
    }

    /// Clears the refresh token, then the in-memory session; a store failure
    /// leaves the login state untouched and fails closed.
    fn clear_session(&self) -> Result<(), CommandError> {
        self.tokens.clear().map_err(|_| internal_error())?;
        self.forget_session();
        Ok(())
    }

    fn forget_session(&self) {
        // Bump before the state reset: a credential writer that captured the
        // old epoch must see the change even if it checks right after this.
        self.session_epoch.fetch_add(1, Ordering::SeqCst);
        *self.state() = SessionState::default();
        let push_store = self.vault.push_store();
        push_store.clear_last_success();
        push_store.set_registered(false);
        // No session, no stale connection: a cold read must not report the live
        // status of a session that just ended. A terminal `Stopped` is kept so
        // it still matches the event the stop paths emitted first.
        self.forget_ws_status();
        self.emit(MessagingEvent::SessionUpdated(SessionUpdatedPayload {
            logged_in: false,
            access_expires_at: None,
        }));
    }

    fn session_epoch(&self) -> u64 {
        self.session_epoch.load(Ordering::SeqCst)
    }

    fn current_access(&self) -> Option<(Zeroizing<String>, u64)> {
        let state = self.state();
        state.access.as_ref().map(|token| {
            (
                Zeroizing::new(token.value().to_owned()),
                token.expires_at_ms(),
            )
        })
    }

    pub(crate) fn access_is_fresh(&self, expires_at_ms: u64) -> bool {
        expires_at_ms > self.clock.now_ms().saturating_add(ACCESS_SKEW_MS)
    }

    fn state(&self) -> std::sync::MutexGuard<'_, SessionState> {
        self.session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Records a terminal connection failure without ending the session: the
    /// address, tokens and local data all stay, and a later foreground,
    /// unlock or login may start a fresh supervisor run.
    pub(crate) fn record_connection_error(&self, close_code: u16) {
        let error = ConnectionError {
            close_code,
            at: self.clock.now_ms(),
        };
        self.state().connection_error = Some(error);
        self.emit(MessagingEvent::ConnectionError(error));
    }

    /// A connection authenticated again, so the recorded failure no longer
    /// applies.
    pub(crate) fn clear_connection_error(&self) {
        self.state().connection_error = None;
    }

    pub(crate) fn url(&self, path: &str) -> String {
        http::url_join(self.base_url(), path)
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use keel_contracts::error::ErrorCode;
    use keel_contracts::events::{WsConnectionState, WsStatusPayload};
    use keel_contracts::messaging::DirectoryLookupRequest;
    use keel_contracts::push::{NotificationPermission, PushState};
    use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
    use keel_core::Mnemonic;
    use serde_json::{Value, json};

    use super::*;
    use crate::StorageGate;
    use crate::messaging::ReadyOrigin;
    use crate::messaging::clock::SystemClock;
    use crate::messaging::error::NotSentStage;
    use crate::messaging::tokens::{MemoryTokenStore, RefreshTokenStore, TokenError};
    use crate::messaging::transport::{
        HttpFuture, HttpRequest, HttpResponse, HttpTransport, MockHttp,
    };
    use crate::store::FileStore;
    use crate::{BiometricSnapshot, SessionEnv, VaultSession};

    const PASSWORD: &str = "correct horse battery staple";
    const CHALLENGE: [u8; 32] = [0x5A; 32];
    const IAT: u64 = 1_700_000_000;
    const FAR_FUTURE: u64 = 4_000_000_000_000;
    /// Canonical address from the keel-core reference vectors.
    const PEER_ADDRESS: &str = "kl1qypuucxc454zyjs8hd4fwm8rudm03p7ac8k3nle8rav6y3xqgvfwqkqkg3qd0";

    /// A valid address that belongs to no vault in these tests.
    fn foreign_address() -> String {
        let mnemonic = Mnemonic::from_entropy(&[0x11; 16]).expect("mnemonic");
        let key = keel_core::keys::comm_key(&mnemonic).expect("comm");
        keel_core::address::of_key(&key).expect("address")
    }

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

        fn push_registration(&self) -> Option<crate::PushRegistration> {
            None
        }

        fn delete_biometric(&self, _blob_ref: &str) -> bool {
            true
        }
    }

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("keel-msg-session-{}-{name}", std::process::id()));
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

    /// Per-test storage fence. Restart helpers reuse the same instance: a
    /// fresh gate would be a different generation than the data on disk.
    fn storage_gate(dir: &TestDir) -> Arc<StorageGate> {
        Arc::new(StorageGate::new(dir.path().join("storage")))
    }

    struct Harness {
        vault: Arc<VaultSession>,
        service: MessagingService,
        mock: Arc<MockHttp>,
        address: String,
        _dir: TestDir,
    }

    fn harness(name: &str, enable_network: bool) -> Harness {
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
        if enable_network {
            assert!(vault.network_enable().expect("enable").enabled);
        }
        let address = vault.chat_address().expect("address");
        let mock = Arc::new(MockHttp::new());
        let service = MessagingService::open_ready(
            Arc::clone(&vault),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::clone(&mock) as Arc<dyn crate::messaging::transport::HttpTransport>,
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            storage_gate(&dir),
            ReadyOrigin::CommitOrImport,
            crate::messaging::LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");
        Harness {
            vault,
            service,
            mock,
            address,
            _dir: dir,
        }
    }

    fn challenge_body() -> Vec<u8> {
        json!({
            "challengeId": "challenge-1",
            "challenge": http::base64url_encode(&CHALLENGE),
            "iat": IAT,
            "expiresAt": FAR_FUTURE,
            "purpose": "login",
        })
        .to_string()
        .into_bytes()
    }

    fn credentials_body(address: &str, access: &str, refresh: &str) -> Vec<u8> {
        json!({
            "address": address,
            "accessToken": access,
            "accessExpiresAt": FAR_FUTURE,
            "refreshToken": refresh,
            "refreshExpiresAt": FAR_FUTURE,
            "isNewAccount": false,
        })
        .to_string()
        .into_bytes()
    }

    fn login_request() -> SessionLoginRequest {
        SessionLoginRequest {}
    }

    fn stored_credential(service: &MessagingService) -> RefreshCredential {
        let encoded = service
            .tokens()
            .load()
            .expect("load")
            .expect("stored credential");
        match decode(encoded.as_str()) {
            CredentialState::Valid(credential) => credential,
            _ => panic!("stored value must be a valid credential"),
        }
    }

    struct StoreHarness {
        _dir: TestDir,
        vault: Arc<VaultSession>,
        store: Arc<MemoryTokenStore>,
        mock: Arc<MockHttp>,
        address: String,
        db_path: PathBuf,
        gate: Arc<StorageGate>,
    }

    fn store_harness(name: &str) -> StoreHarness {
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
        assert!(vault.network_enable().expect("enable").enabled);
        let address = vault.chat_address().expect("address");
        StoreHarness {
            gate: storage_gate(&dir),
            db_path: dir.path().join("messages.db"),
            _dir: dir,
            vault,
            store: Arc::new(MemoryTokenStore::new()),
            mock: Arc::new(MockHttp::new()),
            address,
        }
    }

    impl StoreHarness {
        fn service(&self) -> MessagingService {
            MessagingService::open_ready(
                Arc::clone(&self.vault),
                self.db_path.clone(),
                "https://api.test",
                Arc::clone(&self.mock) as Arc<dyn crate::messaging::transport::HttpTransport>,
                Arc::clone(&self.store) as Arc<dyn RefreshTokenStore>,
                Arc::new(SystemClock::new()),
                Arc::clone(&self.gate),
                ReadyOrigin::CommitOrImport,
                crate::messaging::LoginBoundary::Resume,
                Arc::new(
                    crate::SettingsStore::open(self.db_path.with_file_name("settings.json"), 60)
                        .expect("settings"),
                ),
                Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
            )
            .expect("service")
        }

        async fn login(&self, service: &MessagingService) {
            self.mock.push(200, challenge_body());
            self.mock.push(
                200,
                credentials_body(&self.address, "access-1", "refresh-1"),
            );
            service.session_login(login_request()).await.expect("login");
        }
    }

    fn bearer(request: &HttpRequest) -> Option<String> {
        request
            .bearer
            .as_ref()
            .map(|token| token.as_str().to_owned())
    }

    #[tokio::test]
    async fn login_fetches_the_challenge_signs_it_and_stores_tokens() {
        let harness = harness("login", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );

        let status = harness
            .service
            .session_login(login_request())
            .await
            .expect("login");
        assert!(status.logged_in);
        assert_eq!(status.address.as_deref(), Some(harness.address.as_str()));
        assert_eq!(status.access_expires_at, Some(FAR_FUTURE));
        assert_eq!(status.refresh_expires_at, Some(FAR_FUTURE));

        let requests = harness.mock.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].url, "https://api.test/v1/auth/challenge");
        assert!(requests[0].bearer.is_none());
        let body: Value = serde_json::from_slice(requests[0].body.as_deref().expect("body"))
            .expect("challenge json");
        let public_key = harness.vault.comm_public_key().expect("key");
        assert_eq!(
            body["pk"].as_str(),
            Some(http::base64url_encode(&public_key).as_str())
        );

        assert_eq!(requests[1].url, "https://api.test/v1/auth/verify");
        let body: Value = serde_json::from_slice(requests[1].body.as_deref().expect("body"))
            .expect("verify json");
        assert_eq!(body["challengeId"].as_str(), Some("challenge-1"));
        let signature = http::base64url_decode(body["sig"].as_str().expect("sig")).expect("decode");
        let signature: [u8; 64] = signature.try_into().expect("64 bytes");
        assert!(keel_core::sign::verify_login(
            &public_key,
            &CHALLENGE,
            IAT,
            &signature
        ));

        let stored = stored_credential(&harness.service);
        assert_eq!(stored.token.as_str(), "refresh-1");
        assert_eq!(stored.address, harness.address);
    }

    #[tokio::test]
    async fn a_foreign_credentials_address_fails_closed() {
        let harness = harness("login-address-mismatch", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&foreign_address(), "access-1", "refresh-1"),
        );

        let error = harness
            .service
            .session_login(login_request())
            .await
            .expect_err("a foreign address must be rejected");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(harness.service.tokens().load().expect("load").is_none());
        let status = harness.service.session_status().expect("status");
        assert!(!status.logged_in);
        assert!(status.access_expires_at.is_none());
    }

    #[tokio::test]
    async fn a_mismatched_refresh_clears_the_existing_token_first() {
        let harness = harness("refresh-address-mismatch", true);
        harness
            .service
            .tokens()
            .store("stale-refresh")
            .expect("store stale token");

        let error = harness
            .service
            .apply_credentials(
                CredentialsResponse {
                    address: foreign_address(),
                    access_token: "access-x".into(),
                    access_expires_at: FAR_FUTURE,
                    refresh_token: "foreign-refresh".into(),
                    refresh_expires_at: FAR_FUTURE,
                    is_new_account: None,
                },
                harness.service.session_epoch(),
                None,
            )
            .expect_err("a foreign address must be rejected");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        // The stale token is gone and the rejected one was never stored.
        assert!(harness.service.tokens().load().expect("load").is_none());
        assert!(!harness.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn credentials_are_rejected_when_the_vault_is_locked() {
        let harness = harness("credentials-locked", true);
        harness
            .service
            .tokens()
            .store("stale-refresh")
            .expect("store stale token");
        harness.vault.lock().expect("lock");

        let error = harness
            .service
            .apply_credentials(
                CredentialsResponse {
                    address: harness.address.clone(),
                    access_token: "access-x".into(),
                    access_expires_at: FAR_FUTURE,
                    refresh_token: "foreign-refresh".into(),
                    refresh_expires_at: FAR_FUTURE,
                    is_new_account: None,
                },
                harness.service.session_epoch(),
                None,
            )
            .expect_err("a locked vault must not accept credentials");
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(harness.service.tokens().load().expect("load").is_none());
    }

    #[tokio::test]
    async fn login_signs_the_challenge_the_server_returned() {
        // The request is empty; the kernel must sign the challenge it fetched
        // itself, never a caller-supplied one.
        let harness = harness("login-untrusted", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        let request = SessionLoginRequest {};
        harness.service.session_login(request).await.expect("login");
        let body: Value =
            serde_json::from_slice(harness.mock.requests()[1].body.as_deref().expect("body"))
                .expect("verify json");
        assert_eq!(body["challengeId"].as_str(), Some("challenge-1"));
    }

    #[tokio::test]
    async fn delete_account_signs_the_delete_challenge_and_returns_acceptance() {
        let harness = harness("delete-account", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");
        let public_key = harness.vault.comm_public_key().expect("key");

        let delete_challenge = json!({
            "challengeId": "delete-1",
            "challenge": http::base64url_encode(&CHALLENGE),
            "expiresAt": FAR_FUTURE,
            "purpose": "delete",
        })
        .to_string()
        .into_bytes();
        harness.mock.push(200, delete_challenge);
        harness.mock.push(
            200,
            json!({"taskId": "task-1", "acceptedAt": 123})
                .to_string()
                .into_bytes(),
        );

        let accepted = harness.service.delete_account().await.expect("delete");
        assert_eq!(
            accepted,
            AccountDeleteAccepted {
                task_id: "task-1".into(),
                accepted_at: 123,
                already_accepted: None,
            }
        );

        let requests = harness.mock.requests();
        assert_eq!(requests.len(), 4);
        let challenge_request: Value =
            serde_json::from_slice(requests[2].body.as_deref().expect("body"))
                .expect("delete challenge json");
        assert_eq!(challenge_request["purpose"].as_str(), Some("delete"));

        assert_eq!(requests[3].url, "https://api.test/v1/account/delete");
        assert_eq!(bearer(&requests[3]).as_deref(), Some("access-1"));
        let body: Value = serde_json::from_slice(requests[3].body.as_deref().expect("body"))
            .expect("delete json");
        assert_eq!(body["challengeId"].as_str(), Some("delete-1"));
        let nonce = http::base64url_decode(body["nonce"].as_str().expect("nonce")).expect("nonce");
        assert_eq!(nonce.len(), 16);
        let signature = http::base64url_decode(body["sig"].as_str().expect("sig")).expect("sig");
        let signature: [u8; 64] = signature.try_into().expect("64 bytes");
        assert!(keel_core::sign::verify_account_delete(
            &public_key,
            &CHALLENGE,
            &nonce,
            &signature
        ));
    }

    #[tokio::test]
    async fn delete_account_network_failure_returns_network_and_keeps_the_session() {
        let harness = harness("delete-network", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");
        let delete_challenge = json!({
            "challengeId": "delete-1",
            "challenge": http::base64url_encode(&CHALLENGE),
            "expiresAt": FAR_FUTURE,
            "purpose": "delete",
        })
        .to_string()
        .into_bytes();
        harness.mock.push(200, delete_challenge);
        harness.mock.push_error(TransportError::NotSent {
            stage: NotSentStage::Dns,
        });

        let error = harness.service.delete_account().await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert!(
            harness.service.tokens().load().expect("load").is_some(),
            "a failed request must not clear the credentials"
        );
    }

    #[tokio::test]
    async fn network_calls_fail_closed_when_the_gate_is_closed() {
        let harness = harness("gate", false);
        let error = harness
            .service
            .session_login(login_request())
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);

        let error = harness
            .service
            .directory_lookup(DirectoryLookupRequest {
                address: PEER_ADDRESS.into(),
            })
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert!(harness.mock.requests().is_empty());
    }

    #[tokio::test]
    async fn directory_refreshes_once_after_a_401_and_replays() {
        let harness = harness("directory", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");

        harness
            .mock
            .push(401, br#"{"error":{"code":"unauthorized"}}"#.to_vec());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-2", "refresh-2"),
        );
        harness.mock.push(
            200,
            format!(r#"{{"address":"{PEER_ADDRESS}","exists":true,"suites":[1]}}"#).into_bytes(),
        );

        let response = harness
            .service
            .directory_lookup(DirectoryLookupRequest {
                address: PEER_ADDRESS.into(),
            })
            .await
            .expect("lookup");
        assert!(response.exists);
        assert_eq!(response.suites, vec![1]);

        let requests = harness.mock.requests();
        assert_eq!(requests.len(), 5);
        assert_eq!(bearer(&requests[2]).as_deref(), Some("access-1"));
        assert_eq!(requests[3].url, "https://api.test/v1/auth/refresh");
        assert!(requests[3].bearer.is_none());
        assert_eq!(
            requests[4].url,
            format!("https://api.test/v1/directory/{PEER_ADDRESS}")
        );
        assert_eq!(bearer(&requests[4]).as_deref(), Some("access-2"));
        assert_eq!(
            stored_credential(&harness.service).token.as_str(),
            "refresh-2"
        );
    }

    #[tokio::test]
    async fn a_failed_refresh_logs_out_and_clears_tokens() {
        let harness = harness("refresh-fail", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");

        harness
            .mock
            .push(401, br#"{"error":{"code":"unauthorized"}}"#.to_vec());
        let error = harness.service.refresh_inner(true).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(harness.service.tokens().load().expect("load").is_none());
        let status = harness.service.session_status().expect("status");
        assert!(!status.logged_in);
        // Signed out, but the unlocked vault still reports the account address.
        assert_eq!(
            status.address.as_deref(),
            Some(harness.vault.chat_address().expect("address").as_str())
        );
    }

    #[tokio::test]
    async fn logout_clears_the_login_state() {
        let harness = harness("logout", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");

        assert!(harness.service.session_logout().expect("logout").logged_out);
        assert!(harness.service.tokens().load().expect("load").is_none());
        let status = harness.service.session_status().expect("status");
        assert!(!status.logged_in);
        // The unlocked vault still knows the account address after logout.
        assert_eq!(
            status.address.as_deref(),
            Some(harness.vault.chat_address().expect("address").as_str())
        );
        assert!(status.access_expires_at.is_none());
    }

    #[tokio::test]
    async fn logout_clears_media_temp_files_and_keeps_token_semantics() {
        let harness = harness("logout-media", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");

        let temp = harness.service.media_temp_dir.join("media-handle");
        std::fs::write(&temp, b"decrypted").expect("write");
        assert!(temp.exists());
        let shell = harness
            .service
            .media_temp_dir
            .parent()
            .expect("media-tmp root")
            .join("shell");
        std::fs::create_dir_all(&shell).expect("shell dir");
        let draft = shell.join("draft");
        std::fs::write(&draft, b"draft").expect("write draft");

        assert!(harness.service.session_logout().expect("logout").logged_out);
        assert!(!temp.exists());
        assert!(draft.exists(), "shell drafts must survive a logout");
        assert_eq!(
            std::fs::read_dir(&harness.service.media_temp_dir)
                .expect("dir")
                .count(),
            0
        );
        // Cleanup must not change logout's token semantics.
        assert!(harness.service.tokens().load().expect("load").is_none());
    }

    /// A service whose transport parks the gated request until the test
    /// releases it, plus the channel ends that make the window explicit.
    struct GatedHarness {
        service: MessagingService,
        gate_seen: tokio::sync::oneshot::Receiver<()>,
        gate_release: tokio::sync::oneshot::Sender<()>,
        _dir: TestDir,
    }

    fn gated_harness(name: &str, gate: Gate) -> GatedHarness {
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
        assert!(vault.network_enable().expect("enable").enabled);
        let address = vault.chat_address().expect("address");

        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let http = Arc::new(GatedTransport {
            address,
            gate,
            challenges: std::sync::atomic::AtomicUsize::new(0),
            verifies: std::sync::atomic::AtomicUsize::new(0),
            gate_seen: std::sync::Mutex::new(Some(seen_tx)),
            gate_release: std::sync::Mutex::new(Some(release_rx)),
        });
        let service = MessagingService::open_ready(
            Arc::clone(&vault),
            dir.path().join("messages.db"),
            "https://api.test",
            http as Arc<dyn HttpTransport>,
            Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            storage_gate(&dir),
            ReadyOrigin::CommitOrImport,
            crate::messaging::LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");
        GatedHarness {
            service,
            gate_seen: seen_rx,
            gate_release: release_tx,
            _dir: dir,
        }
    }

    #[tokio::test]
    async fn logout_fails_closed_while_a_refresh_is_in_flight() {
        // Old code (no guard): the logout returned Ok, then the held refresh
        // response completed and wrote the rotated token back, flipping the
        // session to logged-in after the user saw logged-out. New code: the
        // clear cannot take `refresh_guard` while the refresh holds it, so the
        // first attempt fails closed and leaves the session intact; the retry
        // after the rotation lands is the last writer.
        let h = gated_harness("logout-vs-refresh", Gate::Refresh);
        h.service
            .session_login(login_request())
            .await
            .expect("login");
        // The next WS handshake must refresh.
        h.service.state().access = Some(AccessToken::new("stale".to_owned(), 1));

        let refresh = h.service.access_token_for_ws();
        tokio::pin!(refresh);
        // The gated transport is reached only after `refresh_inner` took the
        // guard, so once this resolves the refresh provably holds it.
        let mut seen = h.gate_seen;
        tokio::select! {
            seen = &mut seen => seen.expect("refresh reached the transport"),
            _ = &mut refresh => panic!("refresh finished before the gate"),
        }

        let failed = h
            .service
            .session_logout()
            .expect_err("logout must not clear under an in-flight refresh");
        assert_eq!(failed.code, ErrorCode::Internal);
        assert!(h.service.session_status().expect("status").logged_in);

        // Release the rotation; it commits normally because no clear landed.
        h.gate_release.send(()).expect("release");
        let access = refresh
            .await
            .expect("refresh commits once the guard is free");
        assert_eq!(access.as_str(), "access-2");
        assert!(h.service.session_status().expect("status").logged_in);

        // The retry is the last writer and must stay final.
        assert!(h.service.session_logout().expect("retry logout").logged_out);
        assert!(h.service.tokens().load().expect("load").is_none());
        assert!(!h.service.session_status().expect("status").logged_in);
        // A refresh attempted after the successful logout finds no credential
        // and cannot revive the session.
        let after = h.service.access_token_for_ws().await;
        assert_eq!(
            after.expect_err("no credential after logout").code,
            ErrorCode::AuthFailed
        );
        assert!(h.service.tokens().load().expect("load").is_none());
        assert!(!h.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_refresh_that_lands_after_a_forced_end_is_discarded() {
        // 4403/4409/4401 clear the session through `end_session`, which never
        // takes the refresh guard. Old code: the in-flight rotation committed
        // afterwards and resurrected the login. New code: the epoch captured by
        // the refresh no longer matches, so the response is dropped.
        let h = gated_harness("epoch-refresh", Gate::Refresh);
        h.service
            .session_login(login_request())
            .await
            .expect("login");
        h.service.state().access = Some(AccessToken::new("stale".to_owned(), 1));

        let refresh = h.service.access_token_for_ws();
        tokio::pin!(refresh);
        let mut seen = h.gate_seen;
        tokio::select! {
            seen = &mut seen => seen.expect("refresh reached the transport"),
            _ = &mut refresh => panic!("refresh finished before the gate"),
        }

        h.service.end_session();
        assert!(!h.service.session_status().expect("status").logged_in);

        h.gate_release.send(()).expect("release");
        let result = refresh.await;
        assert_eq!(
            result
                .expect_err("a stale refresh must not resurrect the session")
                .code,
            ErrorCode::AuthFailed
        );
        assert!(h.service.tokens().load().expect("load").is_none());
        assert!(!h.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_login_that_lands_after_a_forced_end_is_discarded() {
        // Same guard for the login writer: a clear that lands between the
        // verify request and its response must win.
        let h = gated_harness("epoch-login", Gate::SecondVerify);
        h.service
            .session_login(login_request())
            .await
            .expect("first login");

        let login = h.service.session_login(login_request());
        tokio::pin!(login);
        let mut seen = h.gate_seen;
        tokio::select! {
            seen = &mut seen => seen.expect("verify reached the transport"),
            _ = &mut login => panic!("login finished before the gate"),
        }

        h.service.end_session();
        assert!(!h.service.session_status().expect("status").logged_in);

        h.gate_release.send(()).expect("release");
        let result = login.await;
        assert_eq!(
            result
                .expect_err("a stale login must not resurrect the session")
                .code,
            ErrorCode::AuthFailed
        );
        assert!(h.service.tokens().load().expect("load").is_none());
        assert!(!h.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_login_cannot_commit_before_an_in_flight_refresh_settles() {
        // K2: an old refresh response used to land after a newer login's
        // commit and overwrite it with the rotated credential. The login now
        // holds `refresh_guard` for its whole flow, so while a refresh is in
        // flight it cannot even reach the network; it becomes the last writer.
        let dir = TestDir::new("login-vs-refresh");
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
        assert!(vault.network_enable().expect("enable").enabled);
        let address = vault.chat_address().expect("address");

        let (seen_tx, mut seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let http = Arc::new(GatedTransport {
            address,
            gate: Gate::Refresh,
            challenges: std::sync::atomic::AtomicUsize::new(0),
            verifies: std::sync::atomic::AtomicUsize::new(0),
            gate_seen: std::sync::Mutex::new(Some(seen_tx)),
            gate_release: std::sync::Mutex::new(Some(release_rx)),
        });
        let service = Arc::new(
            MessagingService::open_ready(
                Arc::clone(&vault),
                dir.path().join("messages.db"),
                "https://api.test",
                Arc::clone(&http) as Arc<dyn HttpTransport>,
                Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
                Arc::new(SystemClock::new()),
                storage_gate(&dir),
                ReadyOrigin::CommitOrImport,
                crate::messaging::LoginBoundary::Resume,
                Arc::new(
                    crate::SettingsStore::open(dir.path().join("settings.json"), 60)
                        .expect("settings"),
                ),
                Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
            )
            .expect("service"),
        );

        service.session_login(login_request()).await.expect("login");
        service.state().access = Some(AccessToken::new("stale".to_owned(), 1));

        let refresh = service.access_token_for_ws();
        tokio::pin!(refresh);
        tokio::select! {
            seen = &mut seen_rx => seen.expect("refresh reached the transport"),
            _ = &mut refresh => panic!("refresh finished before the gate"),
        }

        let login = tokio::spawn({
            let service = Arc::clone(&service);
            async move { service.session_login(login_request()).await }
        });
        tokio::task::yield_now().await;
        assert_eq!(
            http.challenges.load(Ordering::SeqCst),
            1,
            "a queued login must not start its network flow while a refresh holds the guard"
        );

        release_tx.send(()).expect("release refresh");
        let access = refresh.await.expect("refresh commits");
        assert_eq!(access.as_str(), "access-2");
        let status = login.await.expect("join").expect("login");
        assert!(status.logged_in);
        // The login, not the stale refresh, holds the session now.
        let state = service.state();
        assert_eq!(
            state.access.as_ref().map(AccessToken::value),
            Some("access-1")
        );
        drop(state);
        // K2 is about the storage slot, not just the in-memory access token:
        // the persisted refresh credential must be the login's, not the
        // rotation's.
        let stored = service
            .tokens()
            .load()
            .expect("load")
            .expect("a credential is stored");
        match decode(&stored) {
            CredentialState::Valid(credential) => {
                assert_eq!(credential.token.as_str(), "refresh-1")
            }
            _ => panic!("stored credential is not a valid current credential"),
        }
    }

    #[tokio::test]
    async fn a_login_queued_behind_a_refresh_stops_when_the_session_is_cleared() {
        // A forced end does not take the refresh guard, so it can land while a
        // login is queued behind a refresh. Once the guard is granted the login
        // must stand down without spending a challenge/verify the server would
        // sign for a session that is already gone.
        let dir = TestDir::new("login-queued-clear");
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
        assert!(vault.network_enable().expect("enable").enabled);
        let address = vault.chat_address().expect("address");

        let (seen_tx, mut seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let http = Arc::new(GatedTransport {
            address,
            gate: Gate::Refresh,
            challenges: std::sync::atomic::AtomicUsize::new(0),
            verifies: std::sync::atomic::AtomicUsize::new(0),
            gate_seen: std::sync::Mutex::new(Some(seen_tx)),
            gate_release: std::sync::Mutex::new(Some(release_rx)),
        });
        let service = Arc::new(
            MessagingService::open_ready(
                Arc::clone(&vault),
                dir.path().join("messages.db"),
                "https://api.test",
                Arc::clone(&http) as Arc<dyn HttpTransport>,
                Arc::new(MemoryTokenStore::new()) as Arc<dyn RefreshTokenStore>,
                Arc::new(SystemClock::new()),
                storage_gate(&dir),
                ReadyOrigin::CommitOrImport,
                crate::messaging::LoginBoundary::Resume,
                Arc::new(
                    crate::SettingsStore::open(dir.path().join("settings.json"), 60)
                        .expect("settings"),
                ),
                Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
            )
            .expect("service"),
        );

        service.session_login(login_request()).await.expect("login");
        service.state().access = Some(AccessToken::new("stale".to_owned(), 1));

        let refresh = service.access_token_for_ws();
        tokio::pin!(refresh);
        tokio::select! {
            seen = &mut seen_rx => seen.expect("refresh reached the transport"),
            _ = &mut refresh => panic!("refresh finished before the gate"),
        }

        let login = tokio::spawn({
            let service = Arc::clone(&service);
            async move { service.session_login(login_request()).await }
        });
        tokio::task::yield_now().await;
        assert_eq!(http.challenges.load(Ordering::SeqCst), 1);

        service.end_session();

        release_tx.send(()).expect("release refresh");
        assert_eq!(
            refresh
                .await
                .expect_err("the clear discards the in-flight refresh")
                .code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            login
                .await
                .expect("join")
                .expect_err("the queued login must not resurrect the session")
                .code,
            ErrorCode::AuthFailed
        );
        assert_eq!(
            http.challenges.load(Ordering::SeqCst),
            1,
            "the queued login must not run challenge/verify for a cleared session"
        );
        assert!(service.tokens().load().expect("load").is_none());
        assert!(!service.session_status().expect("status").logged_in);
    }

    /// Store whose first `clear` empties the slot, signals, then blocks, so a
    /// test can commit a writer inside the "token cleared, epoch maybe not yet
    /// bumped" window deterministically.
    struct BlockingClearStore {
        inner: MemoryTokenStore,
        cleared: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        unblock: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    }

    impl RefreshTokenStore for BlockingClearStore {
        fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError> {
            self.inner.load()
        }

        fn store(&self, token: &str) -> Result<(), TokenError> {
            self.inner.store(token)
        }

        fn clear(&self) -> Result<(), TokenError> {
            self.inner.clear()?;
            let cleared = self
                .cleared
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(cleared) = cleared {
                let _ = cleared.send(());
                // Only the first clear (the forced end) parks; later clears,
                // the stale writer's own included, must not block the runtime.
                let unblock = self
                    .unblock
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take();
                if let Some(unblock) = unblock {
                    let _ = unblock.recv();
                }
            }
            Ok(())
        }
    }

    #[tokio::test]
    async fn a_commit_racing_the_clear_inside_a_forced_end_is_discarded() {
        // The forced end clears the token and resets the session, but a
        // refresh response can land between the two. Old code bumped the epoch
        // only in `forget_session`, i.e. after the clear, so a writer that
        // committed inside that window still saw the old epoch and stored its
        // rotated token. New code bumps before touching credentials and
        // re-checks right before the store.
        let dir = TestDir::new("epoch-racing-clear");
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
        assert!(vault.network_enable().expect("enable").enabled);
        let address = vault.chat_address().expect("address");

        let (seen_tx, mut seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let http = Arc::new(GatedTransport {
            address,
            gate: Gate::Refresh,
            challenges: std::sync::atomic::AtomicUsize::new(0),
            verifies: std::sync::atomic::AtomicUsize::new(0),
            gate_seen: std::sync::Mutex::new(Some(seen_tx)),
            gate_release: std::sync::Mutex::new(Some(release_rx)),
        });
        let (cleared_tx, cleared_rx) = tokio::sync::oneshot::channel::<()>();
        let (unblock_tx, unblock_rx) = std::sync::mpsc::channel::<()>();
        let store = Arc::new(BlockingClearStore {
            inner: MemoryTokenStore::new(),
            cleared: std::sync::Mutex::new(Some(cleared_tx)),
            unblock: std::sync::Mutex::new(Some(unblock_rx)),
        });
        let service = Arc::new(
            MessagingService::open_ready(
                Arc::clone(&vault),
                dir.path().join("messages.db"),
                "https://api.test",
                http as Arc<dyn HttpTransport>,
                Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
                Arc::new(SystemClock::new()),
                storage_gate(&dir),
                ReadyOrigin::CommitOrImport,
                crate::messaging::LoginBoundary::Resume,
                Arc::new(
                    crate::SettingsStore::open(dir.path().join("settings.json"), 60)
                        .expect("settings"),
                ),
                Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
            )
            .expect("service"),
        );

        service.session_login(login_request()).await.expect("login");
        service.state().access = Some(AccessToken::new("stale".to_owned(), 1));

        let refresh = service.access_token_for_ws();
        tokio::pin!(refresh);
        tokio::select! {
            seen = &mut seen_rx => seen.expect("refresh reached the transport"),
            _ = &mut refresh => panic!("refresh finished before the gate"),
        }

        let closer = {
            let service = Arc::clone(&service);
            tokio::task::spawn_blocking(move || service.end_session())
        };
        // The token is now gone and the forced end is parked before its epoch
        // bump (old code) / just after it (new code).
        cleared_rx
            .await
            .expect("forced end reached the token clear");
        assert!(service.tokens().load().expect("load").is_none());

        release_tx.send(()).expect("release refresh");
        let result = refresh.await;
        unblock_tx.send(()).expect("unblock clear");
        closer.await.expect("forced end finished");

        assert_eq!(
            result
                .expect_err("a commit inside the clear window must be discarded")
                .code,
            ErrorCode::AuthFailed
        );
        assert!(service.tokens().load().expect("load").is_none());
        assert!(!service.session_status().expect("status").logged_in);
    }

    /// Which request the transport parks until the test releases it.
    #[derive(Clone, Copy)]
    enum Gate {
        Refresh,
        /// The second verify request (the first login has already succeeded).
        SecondVerify,
    }

    /// Answers the login pair and parks the gated request, so "a response in
    /// flight while the session is cleared" is an explicit, race-free window
    /// instead of a timing guess.
    struct GatedTransport {
        address: String,
        gate: Gate,
        challenges: std::sync::atomic::AtomicUsize,
        verifies: std::sync::atomic::AtomicUsize,
        gate_seen: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        gate_release: std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    }

    impl GatedTransport {
        async fn park(&self) {
            let seen = self
                .gate_seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(seen) = seen {
                let _ = seen.send(());
            }
            let release = self
                .gate_release
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(release) = release {
                let _ = release.await;
            }
        }
    }

    impl HttpTransport for GatedTransport {
        fn send<'a>(&'a self, request: HttpRequest) -> HttpFuture<'a> {
            Box::pin(async move {
                if request.url.ends_with("/v1/auth/challenge") {
                    self.challenges.fetch_add(1, Ordering::SeqCst);
                    return Ok(HttpResponse {
                        status: 200,
                        body: challenge_body(),
                        retry_after_ms: None,
                    });
                }
                if request.url.ends_with("/v1/auth/verify") {
                    if matches!(self.gate, Gate::SecondVerify)
                        && self.verifies.fetch_add(1, Ordering::SeqCst) == 1
                    {
                        self.park().await;
                    }
                    return Ok(HttpResponse {
                        status: 200,
                        body: credentials_body(&self.address, "access-1", "refresh-1"),
                        retry_after_ms: None,
                    });
                }
                if request.url.ends_with("/v1/auth/refresh") {
                    if matches!(self.gate, Gate::Refresh) {
                        self.park().await;
                    }
                    return Ok(HttpResponse {
                        status: 200,
                        body: credentials_body(&self.address, "access-2", "refresh-2"),
                        retry_after_ms: None,
                    });
                }
                Err(TransportError::Offline)
            })
        }
    }

    #[tokio::test]
    async fn forced_session_end_clears_media_temp_files() {
        let harness = harness("end-media", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");

        let temp = harness.service.media_temp_dir.join("media-handle");
        std::fs::write(&temp, b"decrypted").expect("write");
        let shell = harness
            .service
            .media_temp_dir
            .parent()
            .expect("media-tmp root")
            .join("shell");
        std::fs::create_dir_all(&shell).expect("shell dir");
        let draft = shell.join("draft");
        std::fs::write(&draft, b"draft").expect("write draft");

        harness.service.end_session();
        assert!(!temp.exists());
        assert!(draft.exists(), "shell drafts must survive a forced end");
        assert_eq!(
            std::fs::read_dir(&harness.service.media_temp_dir)
                .expect("dir")
                .count(),
            0
        );
        assert!(harness.service.tokens().load().expect("load").is_none());
    }

    #[tokio::test]
    async fn logout_forgets_the_connection_snapshot() {
        // A logged-out shell must not seed the UI with the connection state of
        // the session it just dropped.
        let harness = harness("logout-ws-status", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");
        harness.service.record_ws_status(WsStatusPayload {
            state: WsConnectionState::Connected,
            attempt: None,
            retry_in_ms: None,
            close_code: None,
        });
        assert_eq!(
            harness
                .service
                .session_status()
                .expect("status")
                .connection
                .map(|status| status.state),
            Some(WsConnectionState::Connected)
        );

        assert!(harness.service.session_logout().expect("logout").logged_out);
        assert!(
            harness
                .service
                .session_status()
                .expect("status")
                .connection
                .is_none(),
            "a logged-out session must not report a live connection"
        );
    }

    #[tokio::test]
    async fn a_terminal_stop_survives_the_forced_end() {
        // The 4403/4409/4401 paths publish `Stopped` right before
        // `end_session`; the cold read the UI may take after the logout event
        // must still report that stop instead of an empty connection.
        let harness = harness("stop-ws-status", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");
        let stopped = WsStatusPayload {
            state: WsConnectionState::Stopped,
            attempt: None,
            retry_in_ms: None,
            close_code: Some(4403),
        };
        harness.service.record_ws_status(stopped);

        harness.service.end_session();
        let status = harness.service.session_status().expect("status");
        assert!(!status.logged_in);
        assert_eq!(status.connection, Some(stopped));
    }

    #[tokio::test]
    async fn a_supervisor_shutdown_forgets_the_connection_snapshot() {
        // The run exits before the next connection when the gate is closed
        // (lock-driven stop). Nothing is published on that path, but the
        // snapshot must not outlive the run.
        let harness = harness("shutdown-ws-status", true);
        harness.service.record_ws_status(WsStatusPayload {
            state: WsConnectionState::Connected,
            attempt: None,
            retry_in_ms: None,
            close_code: None,
        });
        let (_sender, shutdown) = tokio::sync::watch::channel(false);
        harness.vault.lock().expect("lock");

        harness.service.run_websocket(shutdown).await;
        assert!(harness.service.ws_status().is_none());
    }

    /// Store whose `clear` fails until the test flips the flag.
    struct FlakyClearStore {
        inner: MemoryTokenStore,
        fail_clear: AtomicBool,
    }

    impl FlakyClearStore {
        fn new() -> Self {
            Self {
                inner: MemoryTokenStore::new(),
                fail_clear: AtomicBool::new(true),
            }
        }
    }

    impl RefreshTokenStore for FlakyClearStore {
        fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError> {
            self.inner.load()
        }

        fn store(&self, token: &str) -> Result<(), TokenError> {
            self.inner.store(token)
        }

        fn clear(&self) -> Result<(), TokenError> {
            if self.fail_clear.load(Ordering::SeqCst) {
                return Err(TokenError::Storage);
            }
            self.inner.clear()
        }
    }

    #[tokio::test]
    async fn a_failed_token_clear_keeps_the_session_and_reports_the_error() {
        let dir = TestDir::new("logout-storage");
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
        assert!(vault.network_enable().expect("enable").enabled);

        let mock = Arc::new(MockHttp::new());
        let store = Arc::new(FlakyClearStore::new());
        let service = MessagingService::open_ready(
            Arc::clone(&vault),
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::clone(&mock) as Arc<dyn crate::messaging::transport::HttpTransport>,
            Arc::clone(&store) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            storage_gate(&dir),
            ReadyOrigin::CommitOrImport,
            crate::messaging::LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");

        mock.push(200, challenge_body());
        let address = vault.chat_address().expect("address");
        mock.push(200, credentials_body(&address, "access-1", "refresh-1"));
        service.session_login(login_request()).await.expect("login");

        let error = match service.session_logout() {
            Ok(_) => panic!("logout must fail when the token store refuses"),
            Err(error) => error,
        };
        assert_eq!(error.code, ErrorCode::Internal);
        // The session stays usable: the refresh token never left the store, so
        // reporting a successful logout would be a lie.
        let status = service.session_status().expect("status");
        assert!(status.logged_in);
        assert!(status.access_expires_at.is_some());
        assert!(service.tokens().load().expect("load").is_some());

        // Once the store recovers, the same call completes the logout.
        store.fail_clear.store(false, Ordering::SeqCst);
        assert!(service.session_logout().expect("logout").logged_out);
        assert!(service.tokens().load().expect("load").is_none());
        assert!(!service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_locked_vault_closes_the_session() {
        let harness = harness("lock-session", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(
            200,
            credentials_body(&harness.address, "access-1", "refresh-1"),
        );
        harness
            .service
            .session_login(login_request())
            .await
            .expect("login");

        harness.vault.lock().expect("lock");
        let error = harness
            .service
            .directory_lookup(DirectoryLookupRequest {
                address: PEER_ADDRESS.into(),
            })
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        let status = harness.service.session_status().expect("status");
        // A lock keeps the persisted credential but the vault address is
        // unavailable, so status fails closed; this is the intended change.
        assert!(!status.logged_in);
        assert!(
            harness.service.tokens().load().expect("load").is_some(),
            "the credential survives a lock"
        );
        assert!(status.access_expires_at.is_none());
        assert!(status.address.is_none());
    }

    #[tokio::test]
    async fn a_malformed_verify_response_stores_nothing() {
        let harness = harness("malformed", true);
        harness.mock.push(200, challenge_body());
        harness.mock.push(200, br#"{"unexpected":true}"#.to_vec());
        let error = harness
            .service
            .session_login(login_request())
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal);
        assert!(harness.service.tokens().load().expect("load").is_none());
        assert!(!harness.service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_persisted_credential_survives_a_restart_without_network() {
        let harness = store_harness("cold-start");
        let service = harness.service();
        harness.login(&service).await;
        drop(service);

        let requests_before = harness.mock.requests().len();
        let restarted = harness.service();
        let status = restarted.session_status().expect("status");
        assert!(status.logged_in);
        assert_eq!(status.address.as_deref(), Some(harness.address.as_str()));
        assert_eq!(status.refresh_expires_at, Some(FAR_FUTURE));
        assert!(
            status.access_expires_at.is_none(),
            "the access token only lives in memory"
        );
        assert_eq!(
            harness.mock.requests().len(),
            requests_before,
            "status must not touch the network"
        );
    }

    #[tokio::test]
    async fn a_lock_reports_logged_out_and_unlock_recovers_offline() {
        let harness = store_harness("lock-recover");
        let service = harness.service();
        harness.login(&service).await;

        harness.vault.lock().expect("lock");
        let locked = service.session_status().expect("status");
        assert!(
            !locked.logged_in,
            "a locked vault cannot verify the binding"
        );
        assert!(
            harness.store.load().expect("load").is_some(),
            "the lock keeps the credential"
        );

        let requests_before = harness.mock.requests().len();
        harness.vault.unlock(PASSWORD).expect("unlock");
        let restarted = harness.service();
        let status = restarted.session_status().expect("status");
        assert!(status.logged_in, "an unlocked vault verifies offline");
        assert_eq!(
            harness.mock.requests().len(),
            requests_before,
            "the recovery must not touch the network"
        );
    }

    #[tokio::test]
    async fn a_bare_legacy_token_fails_closed_and_is_cleared() {
        let harness = store_harness("legacy");
        let service = harness.service();
        harness.store.store("refresh-1").expect("store");

        let status = service.session_status().expect("status");
        assert!(!status.logged_in);
        assert!(
            harness.store.load().expect("load").is_none(),
            "a bare legacy token is dropped"
        );

        harness.store.store("refresh-1").expect("store");
        let error = service.access_token_for_ws().await.unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(harness.store.load().expect("load").is_none());
        assert!(
            harness.mock.requests().is_empty(),
            "an unusable credential is never sent"
        );
    }

    #[tokio::test]
    async fn a_credential_bound_to_another_identity_reports_logged_out() {
        let harness = store_harness("foreign-binding");
        let service = harness.service();
        let foreign = RefreshCredential {
            token: Zeroizing::new("refresh-1".to_owned()),
            address: foreign_address(),
            refresh_expires_at: FAR_FUTURE,
        };
        harness.store.store(&foreign.encode()).expect("store");

        let status = service.session_status().expect("status");
        assert!(!status.logged_in);
        assert!(
            harness.store.load().expect("load").is_none(),
            "a foreign binding is cleared best-effort"
        );
    }

    #[tokio::test]
    async fn a_foreign_binding_is_cleared_before_the_refresh_request() {
        let harness = store_harness("refresh-foreign-binding");
        let service = harness.service();
        let foreign = RefreshCredential {
            token: Zeroizing::new("refresh-1".to_owned()),
            address: foreign_address(),
            refresh_expires_at: FAR_FUTURE,
        };
        harness.store.store(&foreign.encode()).expect("store");

        let error = service.access_token_for_ws().await.unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(harness.store.load().expect("load").is_none());
        assert!(
            harness.mock.requests().is_empty(),
            "an unusable credential never leaves the device"
        );
    }

    #[tokio::test]
    async fn an_expired_credential_is_cleared_by_the_refresh_precheck() {
        let harness = store_harness("refresh-expired-precheck");
        let service = harness.service();
        let expired = RefreshCredential {
            token: Zeroizing::new("refresh-1".to_owned()),
            address: harness.address.clone(),
            refresh_expires_at: 1,
        };
        harness.store.store(&expired.encode()).expect("store");

        let error = service.access_token_for_ws().await.unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(
            harness.store.load().expect("load").is_none(),
            "the refresh precheck clears an expired credential"
        );
        assert!(harness.mock.requests().is_empty());
    }

    #[tokio::test]
    async fn an_expired_credential_reports_logged_out_without_clearing() {
        let harness = store_harness("expired");
        let service = harness.service();
        let expired = RefreshCredential {
            token: Zeroizing::new("refresh-1".to_owned()),
            address: harness.address.clone(),
            refresh_expires_at: 1,
        };
        harness.store.store(&expired.encode()).expect("store");

        let status = service.session_status().expect("status");
        assert!(!status.logged_in);
        assert!(
            harness.store.load().expect("load").is_some(),
            "the read path never clears an expired credential"
        );

        // Access expiry does not decide the session: a stale access token with
        // a valid persisted credential still reports logged_in.
        harness.login(&service).await;
        service.state().access = Some(AccessToken::new("stale".to_owned(), 1));
        assert!(service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_refresh_rotation_updates_the_persisted_expiry() {
        let harness = store_harness("rotation");
        let service = harness.service();
        harness.login(&service).await;
        service.state().access = Some(AccessToken::new("stale".to_owned(), 1));
        let rotated_expiry = FAR_FUTURE + 1;
        harness.mock.push(
            200,
            json!({
                "address": harness.address,
                "accessToken": "access-2",
                "accessExpiresAt": FAR_FUTURE,
                "refreshToken": "refresh-2",
                "refreshExpiresAt": rotated_expiry,
                "isNewAccount": false,
            })
            .to_string()
            .into_bytes(),
        );

        service.access_token_for_ws().await.expect("refresh");
        let stored = stored_credential(&service);
        assert_eq!(stored.token.as_str(), "refresh-2");
        assert_eq!(stored.refresh_expires_at, rotated_expiry);
        assert_eq!(
            service.session_status().expect("status").refresh_expires_at,
            Some(rotated_expiry)
        );
    }

    #[tokio::test]
    async fn a_transient_refresh_failure_keeps_the_credential() {
        let harness = store_harness("refresh-transient");
        let service = harness.service();
        harness.login(&service).await;
        let before = stored_credential(&service);

        // Transport failure: the credential is unreachable, not invalid.
        service.state().access = Some(AccessToken::new("stale".to_owned(), 1));
        harness.mock.push_error(TransportError::NotSent {
            stage: NotSentStage::Dns,
        });
        let error = service.access_token_for_ws().await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);

        // A server-side 500 is equally transient for credential purposes.
        service.state().access = Some(AccessToken::new("stale".to_owned(), 1));
        harness
            .mock
            .push(500, br#"{"error":{"code":"internal"}}"#.to_vec());
        let error = service.access_token_for_ws().await.unwrap_err();
        assert_ne!(error.code, ErrorCode::AuthFailed);

        let after = stored_credential(&service);
        assert_eq!(after.token.as_str(), before.token.as_str());
        assert_eq!(after.refresh_expires_at, before.refresh_expires_at);
        assert!(service.session_status().expect("status").logged_in);
    }

    #[tokio::test]
    async fn a_future_format_is_unusable_but_never_erased() {
        let harness = store_harness("future-format");
        let service = harness.service();
        harness
            .store
            .store(r#"{"v":2,"token":"refresh-1","address":"x","refreshExpiresAt":1}"#)
            .expect("store");

        let status = service.session_status().expect("status");
        assert!(!status.logged_in);
        assert!(
            harness.store.load().expect("load").is_some(),
            "a newer format must survive a downgrade"
        );

        let error = service.access_token_for_ws().await.unwrap_err();
        assert_eq!(error.code, ErrorCode::AuthFailed);
        assert!(harness.store.load().expect("load").is_some());
    }

    /// Store that always fails; only used to prove a locked vault never reads it.
    struct FailingStore;

    impl RefreshTokenStore for FailingStore {
        fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError> {
            Err(TokenError::Storage)
        }

        fn store(&self, _token: &str) -> Result<(), TokenError> {
            Err(TokenError::Storage)
        }

        fn clear(&self) -> Result<(), TokenError> {
            Err(TokenError::Storage)
        }
    }

    #[test]
    fn a_locked_vault_never_reads_the_token_store() {
        let harness = store_harness("locked-store");
        // Build while unlocked (`open_ready` refuses a locked vault), then
        // lock: the status path must still never consult the token store.
        let service = MessagingService::open_ready(
            Arc::clone(&harness.vault),
            harness.db_path.clone(),
            "https://api.test",
            Arc::clone(&harness.mock) as Arc<dyn crate::messaging::transport::HttpTransport>,
            Arc::new(FailingStore) as Arc<dyn RefreshTokenStore>,
            Arc::new(SystemClock::new()),
            Arc::clone(&harness.gate),
            ReadyOrigin::CommitOrImport,
            crate::messaging::LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(harness.db_path.with_file_name("settings.json"), 60)
                    .expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink) as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");
        harness.vault.lock().expect("lock");

        let status = service.session_status().expect("status must not fail");
        assert!(!status.logged_in);
        assert!(
            status.access_expires_at.is_none(),
            "no in-memory session while locked"
        );
    }
}
