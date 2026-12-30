//! Local profile storage and the four profile commands (design §3/§4).
//!
//! Own nickname/avatar live in the single-row `profile` table; a peer's
//! last-seen nickname/avatar (uploaded by their messages) live in
//! `peer_profiles`; the strictly local note lives in `contact_notes`. All keys
//! are canonical lowercase addresses. The kernel is authoritative for
//! validation and for the default avatar derivation; nothing here logs a
//! nickname or note in the clear.

use keel_contracts::error::{CommandError, ErrorCode};
use keel_contracts::messaging::{
    AVATAR_POOL_SIZE, AvatarSource, ContactNoteSetRequest, ContactNoteSetResponse,
    PeerProfileGetRequest, PeerProfileGetResponse, ProfileGetResponse, ProfileSetRequest,
    ProfileSetResponse,
};
use keel_core::envelope::ProfileFields;

use super::MessagingService;
use super::conversations::derived_avatar_id;
use super::db::guarded_db_error;
use super::rows;

fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

/// A stored avatar id only counts as "set" when it is inside the current pool.
/// Anything else (including legacy out-of-range rows) falls back to derived.
fn read_avatar(raw: Option<i64>) -> Option<u32> {
    raw.and_then(|value| u32::try_from(value).ok())
        .filter(|id| *id < AVATAR_POOL_SIZE)
}

/// Resolve what the UI should render (design §2): the stored selection when it
/// is valid, otherwise the id derived from the canonical lowercase address.
pub(crate) fn effective_avatar(stored: Option<u32>, address: &str) -> (u32, AvatarSource) {
    match stored {
        Some(id) if id < AVATAR_POOL_SIZE => (id, AvatarSource::Set),
        _ => (derived_avatar_id(address), AvatarSource::Derived),
    }
}

/// Whether `c` is a Unicode format character (general category `Cf`) the
/// nickname rule forbids. ZWJ (U+200D) is explicitly allowed; everything else
/// in `Cf` — bidi controls, zero-width marks, the tag block, and so on — is
/// rejected. Variation selectors are `Mn`, not `Cf`, so they pass.
fn is_disallowed_format(c: char) -> bool {
    match c as u32 {
        0x200D => false, // ZWJ (design §1)
        0x00AD | 0x061C | 0x06DD | 0x070F | 0x08E2 | 0x180E | 0xFEFF | 0x110BD | 0x110CD
        | 0xE0001 => true,
        0x0600..=0x0605
        | 0x0890..=0x0891
        | 0x13430..=0x1343F
        | 0x1BCA0..=0x1BCA3
        | 0x1D173..=0x1D17A
        | 0x200B..=0x200C
        | 0x200E..=0x200F
        | 0x202A..=0x202E
        | 0x2060..=0x2064
        | 0x2066..=0x206F
        | 0xFFF9..=0xFFFB
        | 0xE0020..=0xE007F => true,
        _ => false,
    }
}

/// Nickname validation (design §1): trimmed length 1–24 Unicode scalars, at
/// least one non-whitespace, no Cc/C1, no line or paragraph separators, and no
/// `Cf` except ZWJ. No NFC normalization; the trimmed UTF-8 is stored verbatim.
pub(crate) fn validate_nickname(raw: &str) -> Result<String, CommandError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 24 {
        return Err(invalid_input());
    }
    let mut visible = false;
    for c in trimmed.chars() {
        if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') || is_disallowed_format(c) {
            return Err(invalid_input());
        }
        if !c.is_whitespace() {
            visible = true;
        }
    }
    if !visible {
        return Err(invalid_input());
    }
    Ok(trimmed.to_owned())
}

/// Note validation (design §3): trimmed length 1–64 Unicode scalars on one
/// line, no Cc (so no newline or tab). Empty or whitespace-only input is
/// handled by the caller as a delete and never reaches here. The trimmed text
/// is stored, mirroring the UI rule in `packages/ui/src/note.ts`.
fn validate_note(raw: &str) -> Result<String, CommandError> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > 64 {
        return Err(invalid_input());
    }
    for c in trimmed.chars() {
        if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') {
            return Err(invalid_input());
        }
    }
    Ok(trimmed.to_owned())
}

/// The stored, peer-supplied profile plus the local note for one peer. Fields
/// are deliberately not `Debug`-printable on their own; callers build the
/// redacted contract DTOs.
pub(crate) struct PeerProfileSnapshot {
    pub nickname: Option<String>,
    pub avatar_id: Option<u32>,
    pub note: Option<String>,
}

impl MessagingService {
    /// This device's own profile with the effective avatar/source resolved.
    pub fn profile_get(&self) -> Result<ProfileGetResponse, CommandError> {
        let own = self.vault.chat_address()?;
        let row: Option<(Option<String>, Option<i64>, i64)> = self
            .db
            .with_connection(|connection| {
                use rusqlite::OptionalExtension;
                Ok(connection
                    .query_row(
                        "SELECT nickname, avatar_id, updated_at FROM profile WHERE id = 1",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()?)
            })
            .map_err(CommandError::from)?;

        Ok(match row {
            Some((nickname, avatar_raw, updated_at)) => {
                let avatar_id = read_avatar(avatar_raw);
                let (effective_avatar_id, avatar_source) = effective_avatar(avatar_id, &own);
                ProfileGetResponse {
                    nickname,
                    avatar_id,
                    effective_avatar_id,
                    avatar_source,
                    updated_at: u64::try_from(updated_at).ok(),
                }
            }
            None => {
                let (effective_avatar_id, avatar_source) = effective_avatar(None, &own);
                ProfileGetResponse {
                    nickname: None,
                    avatar_id: None,
                    effective_avatar_id,
                    avatar_source,
                    updated_at: None,
                }
            }
        })
    }

    /// Applies a partial profile update: an absent key leaves the field alone,
    /// an explicit `null` clears it, a value sets it. Only an actual change to
    /// the stored row writes and bumps `updated_at`; otherwise this is a no-op.
    pub fn profile_set(&self, req: ProfileSetRequest) -> Result<ProfileSetResponse, CommandError> {
        // Validate explicit values first: an out-of-range avatar or an illegal
        // nickname is `INVALID_INPUT` even when it would not change the row.
        let requested_nickname = match req.nickname {
            None => None,
            Some(None) => Some(None),
            Some(Some(raw)) => Some(Some(validate_nickname(&raw)?)),
        };
        let requested_avatar = match req.avatar_id {
            None => None,
            Some(None) => Some(None),
            Some(Some(id)) => {
                if id >= AVATAR_POOL_SIZE {
                    return Err(invalid_input());
                }
                Some(Some(id))
            }
        };

        let now = self.clock.now_ms();
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                use rusqlite::OptionalExtension;
                let current: Option<(Option<String>, Option<i64>)> = connection
                    .query_row(
                        "SELECT nickname, avatar_id FROM profile WHERE id = 1",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                let (current_nickname, current_avatar_raw) = current.unwrap_or((None, None));
                let current_avatar = read_avatar(current_avatar_raw);

                let final_nickname = match &requested_nickname {
                    None => current_nickname.clone(),
                    Some(value) => value.clone(),
                };
                let final_avatar = match &requested_avatar {
                    None => current_avatar,
                    Some(value) => *value,
                };

                if final_nickname == current_nickname && final_avatar == current_avatar {
                    return Ok(());
                }

                connection.execute(
                    "INSERT INTO profile (id, nickname, avatar_id, updated_at) \
                     VALUES (1, ?1, ?2, ?3) \
                     ON CONFLICT(id) DO UPDATE SET nickname = excluded.nickname, \
                     avatar_id = excluded.avatar_id, updated_at = excluded.updated_at",
                    rusqlite::params![final_nickname, final_avatar.map(i64::from), now as i64],
                )?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("profile_set", error))?;
        self.profile_get()
    }

    /// The stored profile and local note for `peer`, keyed by its canonical
    /// address. An invalid address is `INVALID_INPUT`.
    pub fn peer_profile_get(
        &self,
        req: PeerProfileGetRequest,
    ) -> Result<PeerProfileGetResponse, CommandError> {
        let (_, peer) = rows::peer_key(&req.peer)?;
        let snapshot = self.peer_profile_snapshot(&peer)?;
        let (effective_avatar_id, avatar_source) = effective_avatar(snapshot.avatar_id, &peer);
        Ok(PeerProfileGetResponse {
            nickname: snapshot.nickname,
            avatar_id: snapshot.avatar_id,
            effective_avatar_id,
            avatar_source,
            note: snapshot.note,
        })
    }

    /// Sets or clears the local note for `peer`. An absent key leaves it
    /// untouched; `null` or an empty/whitespace-only string deletes the row.
    /// The response reports the resulting note and, when written, `updated_at`.
    pub fn contact_note_set(
        &self,
        req: ContactNoteSetRequest,
    ) -> Result<ContactNoteSetResponse, CommandError> {
        let (_, peer) = rows::peer_key(&req.peer)?;
        match req.note {
            None => {
                // Absent key: leave the stored note untouched and report it.
                let current: Option<(String, i64)> = self
                    .db
                    .with_connection(|connection| {
                        use rusqlite::OptionalExtension;
                        Ok(connection
                            .query_row(
                                "SELECT note, updated_at FROM contact_notes WHERE peer = ?1",
                                [&peer],
                                |row| Ok((row.get(0)?, row.get(1)?)),
                            )
                            .optional()?)
                    })
                    .map_err(CommandError::from)?;
                Ok(match current {
                    Some((note, updated_at)) => ContactNoteSetResponse {
                        peer,
                        note: Some(note),
                        updated_at: u64::try_from(updated_at).ok(),
                    },
                    None => ContactNoteSetResponse {
                        peer,
                        note: None,
                        updated_at: None,
                    },
                })
            }
            Some(None) => {
                self.delete_note(&peer)?;
                Ok(ContactNoteSetResponse {
                    peer,
                    note: None,
                    updated_at: None,
                })
            }
            Some(Some(raw)) => {
                if raw.trim().is_empty() {
                    self.delete_note(&peer)?;
                    return Ok(ContactNoteSetResponse {
                        peer,
                        note: None,
                        updated_at: None,
                    });
                }
                let note = validate_note(&raw)?;
                let now = self.clock.now_ms();
                let epoch = self.storage_epoch();
                self.db
                    .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                        connection.execute(
                            "INSERT INTO contact_notes (peer, note, updated_at) \
                             VALUES (?1, ?2, ?3) \
                             ON CONFLICT(peer) DO UPDATE SET note = excluded.note, \
                             updated_at = excluded.updated_at",
                            rusqlite::params![peer, note, now as i64],
                        )?;
                        Ok(())
                    })
                    .map_err(|error| guarded_db_error("contact_note_set", error))?;
                Ok(ContactNoteSetResponse {
                    peer,
                    note: Some(note),
                    updated_at: Some(now),
                })
            }
        }
    }

    /// Reads a peer's stored nickname/avatar and local note in one pass. Used
    /// by `peer_profile_get` and by the conversation list.
    pub(crate) fn peer_profile_snapshot(
        &self,
        peer: &str,
    ) -> Result<PeerProfileSnapshot, CommandError> {
        self.db
            .with_connection(|connection| {
                use rusqlite::OptionalExtension;
                let (nickname, avatar_raw): (Option<String>, Option<i64>) = connection
                    .query_row(
                        "SELECT nickname, avatar_id FROM peer_profiles WHERE peer = ?1",
                        [peer],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?
                    .unwrap_or((None, None));
                let note: Option<String> = connection
                    .query_row(
                        "SELECT note FROM contact_notes WHERE peer = ?1",
                        [peer],
                        |row| row.get(0),
                    )
                    .optional()?;
                Ok(PeerProfileSnapshot {
                    nickname,
                    avatar_id: read_avatar(avatar_raw),
                    note,
                })
            })
            .map_err(CommandError::from)
    }

    /// The sender profile to attach to an outgoing text/media frame (design
    /// §1): the stored nickname, re-validated and trimmed (dropped on failure
    /// or when blank), and the stored avatar id when it is still inside the
    /// pool. `None` when nothing would be attached, so no `n`/`a` keys are
    /// written. Read at send time, not at enqueue time.
    pub(crate) fn outgoing_profile_fields(&self) -> Result<Option<ProfileFields>, CommandError> {
        let row: Option<(Option<String>, Option<i64>)> = self
            .db
            .with_connection(|connection| {
                use rusqlite::OptionalExtension;
                Ok(connection
                    .query_row(
                        "SELECT nickname, avatar_id FROM profile WHERE id = 1",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?)
            })
            .map_err(CommandError::from)?;
        // A missing row or empty fields means no profile is attached.
        let Some((nickname_raw, avatar_raw)) = row else {
            return Ok(None);
        };
        let nickname = nickname_raw.and_then(|raw| {
            if raw.trim().is_empty() {
                None
            } else {
                // Re-validate at send time (design §1); a bad stored value is
                // dropped rather than failing the send.
                validate_nickname(&raw).ok()
            }
        });
        let avatar_id = read_avatar(avatar_raw);
        if nickname.is_none() && avatar_id.is_none() {
            Ok(None)
        } else {
            Ok(Some(ProfileFields {
                nickname,
                avatar_id,
            }))
        }
    }

    fn delete_note(&self, peer: &str) -> Result<(), CommandError> {
        let epoch = self.storage_epoch();
        self.db
            .with_connection_guarded(self.gate(), epoch, |connection, _guard| {
                connection.execute("DELETE FROM contact_notes WHERE peer = ?1", [peer])?;
                Ok(())
            })
            .map_err(|error| guarded_db_error("delete_note", error))
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU64, Ordering};

    use keel_contracts::error::ErrorCode;
    use keel_contracts::messaging::{
        AVATAR_POOL_SIZE, AvatarSource, ContactNoteSetRequest, PeerProfileGetRequest,
        ProfileSetRequest,
    };
    use keel_contracts::push::{NotificationPermission, PushState};
    use keel_contracts::vault::{BiometricAvailability, VaultImportRequest};
    use keel_core::Mnemonic;
    use keel_core::keys::comm_key;

    use crate::StorageGate;
    use crate::messaging::MessagingService;
    use crate::messaging::ReadyOrigin;
    use crate::messaging::clock::Clock;
    use crate::messaging::tokens::MemoryTokenStore;
    use crate::messaging::transport::{HttpTransport, MockHttp};
    use crate::store::FileStore;
    use crate::{BiometricSnapshot, SessionEnv, VaultSession};

    const PASSWORD: &str = "correct horse battery staple";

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

    struct TestClock(AtomicU64);

    impl TestClock {
        fn new(start: u64) -> Arc<Self> {
            Arc::new(Self(AtomicU64::new(start)))
        }

        fn advance(&self, delta: u64) {
            self.0.fetch_add(delta, Ordering::SeqCst);
        }
    }

    impl Clock for TestClock {
        fn now_ms(&self) -> u64 {
            self.0.load(Ordering::SeqCst)
        }

        fn monotonic_ms(&self) -> u64 {
            self.now_ms()
        }
    }

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("keel-profile-{}-{name}", std::process::id()));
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

    struct Harness {
        service: MessagingService,
        clock: Arc<TestClock>,
        _dir: TestDir,
    }

    fn harness(name: &str) -> Harness {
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
        let clock = TestClock::new(1_000);
        let gate = Arc::new(StorageGate::new(dir.path().join("storage")));
        let service = MessagingService::open_ready(
            vault,
            dir.path().join("messages.db"),
            "https://api.test",
            Arc::new(MockHttp::new()) as Arc<dyn HttpTransport>,
            Arc::new(MemoryTokenStore::new()),
            Arc::clone(&clock) as Arc<dyn Clock>,
            gate,
            ReadyOrigin::CommitOrImport,
            crate::messaging::LoginBoundary::Resume,
            Arc::new(
                crate::SettingsStore::open(dir.path().join("settings.json"), 60).expect("settings"),
            ),
            Arc::new(crate::messaging::events::NoopSink)
                as Arc<dyn crate::messaging::events::MessagingEventSink>,
        )
        .expect("service");
        Harness {
            service,
            clock,
            _dir: dir,
        }
    }

    /// A canonical peer address derived from a fixed mnemonic.
    fn peer_address() -> String {
        let key =
            comm_key(&Mnemonic::from_entropy(&[0x22; 16]).expect("mnemonic")).expect("comm key");
        keel_core::address::of_key(&key).expect("address")
    }

    fn set_nickname(nickname: Option<&str>) -> ProfileSetRequest {
        ProfileSetRequest {
            nickname: Some(nickname.map(str::to_owned)),
            avatar_id: None,
        }
    }

    #[test]
    fn profile_set_distinguishes_absent_null_and_value() {
        let harness = harness("set-semantics");

        // Absent both: no row, derived avatar, no updated_at.
        let empty = harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: None,
                avatar_id: None,
            })
            .expect("no-op");
        assert!(empty.nickname.is_none());
        assert!(empty.avatar_id.is_none());
        assert!(empty.updated_at.is_none());
        assert_eq!(empty.avatar_source, AvatarSource::Derived);

        // Set a nickname and an avatar.
        let set = harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: Some(Some("Alice".to_owned())),
                avatar_id: Some(Some(7)),
            })
            .expect("set");
        assert_eq!(set.nickname.as_deref(), Some("Alice"));
        assert_eq!(set.avatar_id, Some(7));
        assert_eq!(set.effective_avatar_id, 7);
        assert_eq!(set.avatar_source, AvatarSource::Set);
        assert_eq!(set.updated_at, Some(1_000));

        // Absent keys leave both fields unchanged.
        let unchanged = harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: None,
                avatar_id: None,
            })
            .expect("unchanged");
        assert_eq!(unchanged.nickname.as_deref(), Some("Alice"));
        assert_eq!(unchanged.avatar_id, Some(7));
        assert_eq!(unchanged.updated_at, Some(1_000));

        // Explicit null clears; advancing the clock proves a real write.
        harness.clock.advance(500);
        let cleared = harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: Some(None),
                avatar_id: Some(None),
            })
            .expect("clear");
        assert!(cleared.nickname.is_none());
        assert!(cleared.avatar_id.is_none());
        assert_eq!(cleared.avatar_source, AvatarSource::Derived);
        assert_eq!(cleared.updated_at, Some(1_500));
    }

    #[test]
    fn a_fully_absent_update_is_a_noop_and_keeps_updated_at() {
        let harness = harness("noop-timestamp");
        let first = harness
            .service
            .profile_set(set_nickname(Some("Bob")))
            .expect("set");
        assert_eq!(first.updated_at, Some(1_000));

        harness.clock.advance(9_999);
        harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: None,
                avatar_id: None,
            })
            .expect("noop");
        let after = harness.service.profile_get().expect("get");
        assert_eq!(after.nickname.as_deref(), Some("Bob"));
        assert_eq!(
            after.updated_at,
            Some(1_000),
            "absent fields do not bump updated_at"
        );
    }

    #[test]
    fn avatar_must_be_inside_the_pool() {
        let harness = harness("avatar-range");
        let error = harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: None,
                avatar_id: Some(Some(AVATAR_POOL_SIZE)),
            })
            .expect_err("144 is out of range");
        assert_eq!(error.code, ErrorCode::InvalidInput);

        let last = harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: None,
                avatar_id: Some(Some(AVATAR_POOL_SIZE - 1)),
            })
            .expect("143 is valid");
        assert_eq!(last.effective_avatar_id, AVATAR_POOL_SIZE - 1);
        assert_eq!(last.avatar_source, AvatarSource::Set);
    }

    #[test]
    fn nickname_validation_boundaries_and_illegal_chars() {
        let harness = harness("nickname-bounds");

        // Empty and whitespace-only are rejected.
        assert_eq!(
            harness
                .service
                .profile_set(set_nickname(Some("")))
                .expect_err("empty")
                .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            harness
                .service
                .profile_set(set_nickname(Some("   ")))
                .expect_err("whitespace")
                .code,
            ErrorCode::InvalidInput
        );

        // 24 scalars pass, 25 do not.
        let ok = "a".repeat(24);
        assert!(harness.service.profile_set(set_nickname(Some(&ok))).is_ok());
        let too_long = "a".repeat(25);
        assert_eq!(
            harness
                .service
                .profile_set(set_nickname(Some(&too_long)))
                .expect_err("25 scalars")
                .code,
            ErrorCode::InvalidInput
        );

        // The limit counts scalars, not bytes: 24 three-byte chars pass.
        let ok_wide = "字".repeat(24);
        assert!(
            harness
                .service
                .profile_set(set_nickname(Some(&ok_wide)))
                .is_ok()
        );
        let too_long_wide = "字".repeat(25);
        assert_eq!(
            harness
                .service
                .profile_set(set_nickname(Some(&too_long_wide)))
                .expect_err("25 wide scalars")
                .code,
            ErrorCode::InvalidInput
        );

        // ZWJ and a variation selector are allowed.
        assert!(
            harness
                .service
                .profile_set(set_nickname(Some("A\u{200D}B")))
                .is_ok()
        );
        assert!(
            harness
                .service
                .profile_set(set_nickname(Some("A\u{FE0F}B")))
                .is_ok()
        );

        // Bidi control (RLM, U+200F) and a newline are rejected.
        assert_eq!(
            harness
                .service
                .profile_set(set_nickname(Some("A\u{200F}B")))
                .expect_err("bidi")
                .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            harness
                .service
                .profile_set(set_nickname(Some("A\nB")))
                .expect_err("newline")
                .code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn nickname_is_trimmed_before_storage() {
        let harness = harness("nickname-trim");
        let set = harness
            .service
            .profile_set(set_nickname(Some("  Carol  ")))
            .expect("trim");
        assert_eq!(set.nickname.as_deref(), Some("Carol"));
    }

    fn seed_peer_profile(harness: &Harness, peer: &str, nickname: Option<&str>, avatar: i64) {
        harness
            .service
            .db()
            .with_connection(|connection| {
                connection.execute(
                    "INSERT INTO peer_profiles (peer, nickname, avatar_id, updated_at) \
                     VALUES (?1, ?2, ?3, 1)",
                    rusqlite::params![peer, nickname, avatar],
                )?;
                Ok(())
            })
            .expect("seed peer profile");
    }

    #[test]
    fn peer_profile_get_rejects_bad_address_and_reads_stored_row() {
        let harness = harness("peer-get");
        assert_eq!(
            harness
                .service
                .peer_profile_get(PeerProfileGetRequest {
                    peer: "not-an-address".to_owned(),
                })
                .expect_err("bad peer")
                .code,
            ErrorCode::InvalidInput
        );

        let peer = peer_address();
        seed_peer_profile(&harness, &peer, Some("Dana"), 12);
        let got = harness
            .service
            .peer_profile_get(PeerProfileGetRequest { peer: peer.clone() })
            .expect("get");
        assert_eq!(got.nickname.as_deref(), Some("Dana"));
        assert_eq!(got.avatar_id, Some(12));
        assert_eq!(got.effective_avatar_id, 12);
        assert_eq!(got.avatar_source, AvatarSource::Set);
        assert!(got.note.is_none());
    }

    #[test]
    fn peer_profile_get_derives_when_avatar_is_out_of_range() {
        let harness = harness("peer-derive");
        let peer = peer_address();
        seed_peer_profile(&harness, &peer, Some("Eve"), AVATAR_POOL_SIZE as i64);
        let got = harness
            .service
            .peer_profile_get(PeerProfileGetRequest { peer })
            .expect("get");
        assert_eq!(got.avatar_id, None);
        assert_eq!(got.avatar_source, AvatarSource::Derived);
    }

    #[test]
    fn contact_note_set_sets_deletes_and_ignores_absent() {
        let harness = harness("note-ops");
        let peer = peer_address();
        let req = |note: Option<Option<&str>>| ContactNoteSetRequest {
            peer: peer.clone(),
            note: note.map(|value| value.map(str::to_owned)),
        };

        // Set.
        let set = harness
            .service
            .contact_note_set(req(Some(Some("met at the cafe"))))
            .expect("set");
        assert_eq!(set.note.as_deref(), Some("met at the cafe"));
        assert_eq!(set.updated_at, Some(1_000));

        // Absent key leaves it untouched.
        harness.clock.advance(1_000);
        let unchanged = harness.service.contact_note_set(req(None)).expect("absent");
        assert_eq!(unchanged.note.as_deref(), Some("met at the cafe"));
        assert_eq!(unchanged.updated_at, Some(1_000));

        // Empty string deletes.
        let emptied = harness
            .service
            .contact_note_set(req(Some(Some(""))))
            .expect("empty delete");
        assert!(emptied.note.is_none());
        assert!(emptied.updated_at.is_none());
        assert!(
            harness
                .service
                .contact_note_set(req(None))
                .expect("read after delete")
                .note
                .is_none()
        );

        // Explicit null deletes too.
        harness
            .service
            .contact_note_set(req(Some(Some("again"))))
            .expect("re-set");
        let nulled = harness
            .service
            .contact_note_set(req(Some(None)))
            .expect("null delete");
        assert!(nulled.note.is_none());
    }

    #[test]
    fn note_validation_limits_and_single_line() {
        let harness = harness("note-bounds");
        let peer = peer_address();
        let note = |value: &str| ContactNoteSetRequest {
            peer: peer.clone(),
            note: Some(Some(value.to_owned())),
        };

        let ok = "n".repeat(64);
        assert!(harness.service.contact_note_set(note(&ok)).is_ok());
        let too_long = "n".repeat(65);
        assert_eq!(
            harness
                .service
                .contact_note_set(note(&too_long))
                .expect_err("65 scalars")
                .code,
            ErrorCode::InvalidInput
        );

        // The limit counts scalars, not bytes, and padding does not count.
        let wide_ok = "注".repeat(64);
        assert!(harness.service.contact_note_set(note(&wide_ok)).is_ok());
        let wide_long = "注".repeat(65);
        assert_eq!(
            harness
                .service
                .contact_note_set(note(&wide_long))
                .expect_err("65 wide scalars")
                .code,
            ErrorCode::InvalidInput
        );
        let padded_64 = format!("  {}  ", "n".repeat(64));
        assert!(harness.service.contact_note_set(note(&padded_64)).is_ok());

        // Surrounding whitespace is trimmed before storage.
        let stored = harness
            .service
            .contact_note_set(note("  hello  "))
            .expect("trimmed note");
        assert_eq!(stored.note.as_deref(), Some("hello"));
        assert_eq!(
            harness
                .service
                .contact_note_set(note("line\nbreak"))
                .expect_err("newline")
                .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(
            harness
                .service
                .contact_note_set(note("tab\there"))
                .expect_err("tab")
                .code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn conversation_summary_merges_peer_profile_and_note() {
        let harness = harness("summary");
        let peer = peer_address();
        seed_peer_profile(&harness, &peer, Some("Frank"), 30);
        harness
            .service
            .contact_note_set(ContactNoteSetRequest {
                peer: peer.clone(),
                note: Some(Some("local note".to_owned())),
            })
            .expect("note");

        let summary = harness
            .service
            .conversation_summary(&peer)
            .expect("summary");
        assert_eq!(summary.address, peer);
        assert_eq!(summary.peer_nickname.as_deref(), Some("Frank"));
        assert_eq!(summary.peer_avatar_id, 30);
        assert_eq!(summary.peer_avatar_source, AvatarSource::Set);
        assert_eq!(summary.peer_note.as_deref(), Some("local note"));
    }

    #[test]
    fn conversation_summary_derives_when_peer_has_no_profile() {
        let harness = harness("summary-derive");
        let peer = peer_address();
        let summary = harness
            .service
            .conversation_summary(&peer)
            .expect("summary");
        assert!(summary.peer_nickname.is_none());
        assert!(summary.peer_note.is_none());
        assert_eq!(summary.peer_avatar_source, AvatarSource::Derived);
        assert_eq!(
            summary.peer_avatar_id,
            crate::messaging::conversations::derived_avatar_id(&peer),
            "falls back to the kernel-derived id"
        );
    }

    #[test]
    fn outgoing_profile_fields_tracks_the_stored_row() {
        let harness = harness("outgoing-fields");
        assert!(
            harness
                .service
                .outgoing_profile_fields()
                .expect("none")
                .is_none()
        );

        harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: Some(Some("Al".into())),
                avatar_id: Some(Some(4)),
            })
            .expect("set");
        let fields = harness
            .service
            .outgoing_profile_fields()
            .expect("some")
            .expect("fields");
        assert_eq!(fields.nickname.as_deref(), Some("Al"));
        assert_eq!(fields.avatar_id, Some(4));

        harness
            .service
            .profile_set(ProfileSetRequest {
                nickname: Some(None),
                avatar_id: Some(None),
            })
            .expect("clear");
        assert!(
            harness
                .service
                .outgoing_profile_fields()
                .expect("none")
                .is_none()
        );
    }
}
