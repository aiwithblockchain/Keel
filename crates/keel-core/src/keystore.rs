//! Password-encrypted keystore (v1).
//!
//! The keystore holds the BIP-39 entropy and the local storage key wrapped by
//! a random MWK; the MWK is wrapped by an Argon2id-derived KEK. A second,
//! independent wrap holds a random sentinel for the duress password.

use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::keys::{self, DeriveError, KeyPair};
use crate::mnemonic::{Mnemonic, MnemonicError};

pub use keel_contracts::MIN_PASSWORD_CHARS;

pub const KEYSTORE_VERSION: u64 = 1;
pub const KDF_VERSION: u64 = 1;
pub const KDF_M_COST_KIB: u32 = 65_536;
pub const KDF_MIN_M_COST_KIB: u32 = 32_768;
pub const KDF_MAX_M_COST_KIB: u32 = 262_144;
pub const KDF_T_COST: u32 = 3;
pub const KDF_MAX_T_COST: u32 = 10;
pub const KDF_P_COST: u32 = 1;
pub const KDF_MAX_P_COST: u32 = 4;

const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 24;
const MWK_LEN: usize = 32;
const LSK_LEN: usize = 32;
const SENTINEL_LEN: usize = 32;
pub const MAX_KEYSTORE_BYTES: usize = 64 * 1024;

const AAD_DOMAIN: &[u8] = b"keel-keystore-v1";
const AAD_PAYLOAD: &[u8] = b"payload";
const AAD_PASSWORD: &[u8] = b"password";
const AAD_DURESS: &[u8] = b"duress";

const ALG_KDF: &str = "argon2id";
const ALG_AEAD: &str = "xchacha20poly1305";
const BIO_ALG_OS_KEYCHAIN: &str = "os-keychain";
/// Bound for the opaque platform credential reference stored in the keystore.
const BIO_REF_MAX: usize = 128;
/// Bound for the OS-wrapped MWK ciphertext. Android uses 61 bytes
/// (`0x01 || iv12 || ct48`); the extra headroom covers other platforms.
const BIO_BLOB_MAX: usize = 256;

/// Errors returned by keystore operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum KeystoreError {
    /// The input is malformed.
    InvalidInput,
    /// The password is shorter than [`MIN_PASSWORD_CHARS`].
    WeakPassword,
    /// The supplied password does not open the keystore.
    WrongPassword,
    /// The vault has no biometric wrap to unlock with.
    BiometricNotEnabled,
    /// Biometric unlock cannot be enabled while the duress password is set.
    DuressEnabled,
    /// The duress password must differ from the normal password.
    DuressSameAsPassword,
    /// The vault was destroyed by a duress unlock or an explicit wipe.
    Destroyed,
    /// The keystore uses the legacy named-wrap layout.
    LegacyKeystore,
    /// The operating system random source failed.
    RandomUnavailable,
    /// The KDF parameters are not supported.
    UnsupportedKdf,
    /// The keystore version is not supported.
    UnsupportedVersion(u64),
    /// Encryption failed.
    EncryptFailed,
    /// The keystore is corrupt or was tampered with.
    Corrupt,
    /// The vault is locked.
    Locked,
    /// The mnemonic is invalid.
    Mnemonic(MnemonicError),
    /// Key derivation failed.
    Derive(DeriveError),
}

impl fmt::Display for KeystoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput => f.write_str("invalid keystore input"),
            Self::WeakPassword => f.write_str("password is too short"),
            Self::WrongPassword => f.write_str("password does not match"),
            Self::BiometricNotEnabled => f.write_str("biometric unlock is not enabled"),
            Self::DuressEnabled => f.write_str("duress password is enabled"),
            Self::DuressSameAsPassword => {
                f.write_str("duress password must differ from the password")
            }
            Self::Destroyed => f.write_str("vault has been destroyed"),
            Self::LegacyKeystore => f.write_str("legacy keystore layout"),
            Self::RandomUnavailable => f.write_str("random source unavailable"),
            Self::UnsupportedKdf => f.write_str("unsupported KDF parameters"),
            Self::UnsupportedVersion(version) => {
                write!(f, "unsupported keystore version {version}")
            }
            Self::EncryptFailed => f.write_str("keystore encryption failed"),
            Self::Corrupt => f.write_str("keystore is corrupt"),
            Self::Locked => f.write_str("vault is locked"),
            Self::Mnemonic(error) => write!(f, "mnemonic error: {error}"),
            Self::Derive(error) => write!(f, "derivation error: {error}"),
        }
    }
}

impl std::error::Error for KeystoreError {}

impl From<MnemonicError> for KeystoreError {
    fn from(error: MnemonicError) -> Self {
        Self::Mnemonic(error)
    }
}

impl From<DeriveError> for KeystoreError {
    fn from(error: DeriveError) -> Self {
        Self::Derive(error)
    }
}

/// Result of an unlock attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnlockOutcome {
    /// The normal password opened the vault.
    Unlocked,
    /// The duress password opened the sentinel wrap.
    ///
    /// The caller must run the wipe flow and show the same UI as a normal
    /// unlock: call [`Vault::wipe`] and delete the keystore file, database,
    /// media, and OS keychain entries. The vault stays locked.
    Duress,
    /// Neither wrap opened under the supplied password.
    InvalidPassword,
}

/// Result of an unlock attempt that supplies an OS-unwrapped MWK.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BiometricUnlockOutcome {
    /// The MWK opened this vault's payload.
    Unlocked,
    /// The MWK belongs to another vault, or the payload forbids biometric unlock.
    InvalidBiometric,
}

#[derive(Serialize, Deserialize)]
struct KeystoreFile {
    v: u64,
    kdf: KdfParams,
    payload: Sealed,
    wraps: Vec<Wrap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bio: Option<BioWrap>,
    meta: Meta,
}

#[derive(Serialize, Deserialize)]
struct KdfParams {
    alg: String,
    m: u32,
    t: u32,
    p: u32,
    #[serde(with = "serde_bytes")]
    salt: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct Sealed {
    alg: String,
    #[serde(with = "serde_bytes")]
    nonce: Vec<u8>,
    #[serde(with = "serde_bytes")]
    ct: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct Wrap {
    /// Legacy files named their wraps. New files have exactly two unnamed,
    /// interchangeable slots and never write this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    alg: String,
    #[serde(with = "serde_bytes")]
    nonce: Vec<u8>,
    #[serde(with = "serde_bytes")]
    ct: Vec<u8>,
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
struct BioWrap {
    alg: String,
    blob_ref: String,
    /// Opaque OS-wrapped MWK ciphertext. Older v1 files omitted it; an empty
    /// value loads as "no biometric wrap" and is dropped on the next persist.
    #[serde(default, with = "serde_bytes")]
    blob: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct Meta {
    created_at: u64,
    kdf_version: u64,
    wordlist: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    addr_hint: Option<String>,
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
struct PayloadPlain {
    #[serde(with = "serde_bytes")]
    entropy: Vec<u8>,
    #[serde(with = "serde_bytes")]
    lsk: Vec<u8>,
    #[serde(rename = "duressEnabled")]
    duress_enabled: bool,
}

struct Unlocked {
    lsk: Zeroizing<[u8; 32]>,
    comm: KeyPair,
    duress_enabled: bool,
}

/// An unlocked vault's secrets.
///
/// Dropping or [`Vault::lock`] zeroizes the private key and the local storage
/// key. `Debug` never prints secret material.
pub struct Vault {
    keystore: KeystoreFile,
    unlocked: Option<Unlocked>,
    destroyed: bool,
}

impl fmt::Debug for Vault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Vault")
            .field("locked", &self.is_locked())
            .field(
                "duress_enabled",
                &self
                    .unlocked
                    .as_ref()
                    .map(|unlocked| unlocked.duress_enabled),
            )
            .field("destroyed", &self.destroyed)
            .finish()
    }
}

impl Vault {
    /// Creates a new keystore for `mnemonic`, protected by `password`.
    ///
    /// The returned vault is already unlocked: creation holds the mnemonic and
    /// the MWK, so deriving the session secrets needs no second Argon2 run.
    pub fn create(mnemonic: &Mnemonic, password: &str) -> Result<Self, KeystoreError> {
        let material = Material::random()?;
        Self::create_with_material(mnemonic, password, &material)
    }

    /// Unlocks the vault, deriving the communication key on success.
    ///
    /// Any existing unlocked session is cleared first, so a failed attempt
    /// leaves the vault locked. A destroyed vault rejects every attempt.
    pub fn unlock(&mut self, password: &str) -> Result<UnlockOutcome, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        self.unlocked = None;

        let version = self.keystore.v as u8;
        let salt = self.salt()?;
        let kek = derive_kek(password, salt, &self.keystore.kdf)?;
        let slots = [
            self.keystore
                .wraps
                .first()
                .ok_or(KeystoreError::Corrupt)?
                .clone_sealed()?,
            self.keystore
                .wraps
                .get(1)
                .ok_or(KeystoreError::Corrupt)?
                .clone_sealed()?,
        ];

        // Fixed order, no short-circuit: all four AEAD attempts run so that the
        // path taken cannot leak through timing.
        let mut opened_password = None;
        let mut opened_duress = false;
        for slot in &slots {
            if let Ok(plain) = open_slot(version, &kek[..], slot, AAD_PASSWORD)
                && opened_password.is_none()
            {
                opened_password = Some(plain);
            }
            if open_slot(version, &kek[..], slot, AAD_DURESS).is_ok() {
                opened_duress = true;
            }
        }

        let Some(mwk) = opened_password else {
            if opened_duress {
                burn_unlock_work();
                self.destroyed = true;
                return Ok(UnlockOutcome::Duress);
            }
            return Ok(UnlockOutcome::InvalidPassword);
        };
        if mwk.len() != MWK_LEN {
            return Err(KeystoreError::Corrupt);
        }

        let payload = self.decrypt_payload(&mwk)?;
        self.unlocked = Some(self.unlocked_from_payload(payload)?);
        Ok(UnlockOutcome::Unlocked)
    }

    /// Unlocks the vault using only the normal password slot.
    ///
    /// Unlike [`Vault::unlock`], this never probes the duress slot, burns
    /// unlock work, marks the vault destroyed, or wipes anything. A duress or
    /// wrong password is just [`KeystoreError::WrongPassword`].
    pub fn unlock_normal(&mut self, password: &str) -> Result<(), KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        self.unlocked = None;
        let salt = self.salt()?.to_vec();
        let kek = derive_kek(password, &salt, &self.keystore.kdf)?;
        let (_index, mwk) = self.open_password_slot_indexed(&kek[..])?;
        if mwk.len() != MWK_LEN {
            return Err(KeystoreError::Corrupt);
        }
        let payload = self.decrypt_payload(&mwk)?;
        self.unlocked = Some(self.unlocked_from_payload(payload)?);
        Ok(())
    }

    /// Builds the unlocked session state from an authenticated payload.
    fn unlocked_from_payload(&self, payload: PayloadPlain) -> Result<Unlocked, KeystoreError> {
        if payload.lsk.len() != LSK_LEN {
            return Err(KeystoreError::Corrupt);
        }
        let mnemonic = Mnemonic::from_entropy(&payload.entropy)?;
        let comm = keys::comm_key(&mnemonic)?;

        let mut lsk = Zeroizing::new([0u8; LSK_LEN]);
        lsk.copy_from_slice(&payload.lsk);

        Ok(Unlocked {
            lsk,
            comm,
            duress_enabled: payload.duress_enabled,
        })
    }

    /// Drops all unlocked secrets and zeroizes them.
    pub fn lock(&mut self) {
        self.unlocked = None;
    }

    /// Erases the in-memory keystore material after a duress unlock.
    ///
    /// Call this whenever [`UnlockOutcome::Duress`] is returned, then delete the
    /// keystore file, database, media, and OS keychain entries. The vault is
    /// left locked and permanently unusable.
    pub fn wipe(&mut self) {
        self.unlocked = None;
        self.destroyed = true;
        self.keystore.kdf.salt.zeroize();
        self.keystore.payload.nonce.zeroize();
        self.keystore.payload.ct.zeroize();
        for wrap in &mut self.keystore.wraps {
            wrap.nonce.zeroize();
            wrap.ct.zeroize();
        }
        self.keystore.wraps.clear();
        self.keystore.bio = None;
    }

    /// Removes the biometric wrap and returns its blob reference.
    ///
    /// Call this before [`Vault::wipe`] on a duress unlock so the shell can
    /// delete the OS keychain entry. Returns `None` when no biometric wrap is
    /// present.
    pub fn take_biometric_blob(&mut self) -> Option<String> {
        self.keystore.bio.take().map(|bio| bio.blob_ref.clone())
    }

    /// The stored platform credential reference, if biometric unlock is enabled.
    pub fn biometric_ref(&self) -> Option<&str> {
        self.keystore.bio.as_ref().map(|bio| bio.blob_ref.as_str())
    }

    /// The stored OS-wrapped MWK ciphertext, if biometric unlock is enabled.
    pub fn biometric_blob(&self) -> Option<&[u8]> {
        self.keystore.bio.as_ref().map(|bio| bio.blob.as_slice())
    }

    /// Whether the keystore file contains a usable biometric wrap.
    ///
    /// This is a file fact, not a claim that biometrics are available right now.
    pub fn has_biometric(&self) -> bool {
        self.keystore.bio.is_some()
    }

    /// Unlocks the vault with the OS-unwrapped MWK for a biometric enrollment.
    ///
    /// Only a wrong MWK (payload AEAD failure, wrong length, or a payload that
    /// forbids biometric unlock) returns [`BiometricUnlockOutcome::InvalidBiometric`];
    /// structural corruption returns an error and must not trigger removal of
    /// the biometric wrap. Password slots are never touched.
    pub fn unlock_with_mwk(&mut self, mwk: &[u8]) -> Result<BiometricUnlockOutcome, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        if self.keystore.bio.is_none() {
            return Err(KeystoreError::BiometricNotEnabled);
        }
        self.unlocked = None;
        if mwk.len() != MWK_LEN {
            return Ok(BiometricUnlockOutcome::InvalidBiometric);
        }

        let payload_bytes = match open(
            self.keystore.v as u8,
            mwk,
            self.sealed_payload()?,
            AAD_PAYLOAD,
        ) {
            Ok(bytes) => bytes,
            Err(_) => return Ok(BiometricUnlockOutcome::InvalidBiometric),
        };
        let payload: PayloadPlain = ciborium::de::from_reader(payload_bytes.as_slice())
            .map_err(|_| KeystoreError::Corrupt)?;
        if payload.duress_enabled {
            return Ok(BiometricUnlockOutcome::InvalidBiometric);
        }

        self.unlocked = Some(self.unlocked_from_payload(payload)?);
        Ok(BiometricUnlockOutcome::Unlocked)
    }

    /// Returns the MWK for an OS biometric wrap.
    ///
    /// The caller must pass the returned buffer to the platform and drop it
    /// immediately; it is never persisted, logged, or handed to JavaScript.
    pub fn export_mwk_for_biometric(
        &self,
        password: &str,
    ) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        if self.is_locked() {
            return Err(KeystoreError::Locked);
        }
        if self.has_duress()? {
            return Err(KeystoreError::DuressEnabled);
        }
        let salt = self.salt()?.to_vec();
        let kek = derive_kek(password, &salt, &self.keystore.kdf)?;
        let (_index, mwk) = self.open_password_slot_indexed(&kek[..])?;
        Ok(mwk)
    }

    /// Installs an OS-wrapped MWK produced by [`Self::export_mwk_for_biometric`].
    ///
    /// Requires an unlocked vault and no duress password. The write to disk is
    /// the caller's responsibility (so it can be rolled back atomically).
    /// Returns the previous reference when replacing an existing wrap.
    pub fn install_biometric_wrap(
        &mut self,
        blob_ref: &str,
        blob: &[u8],
    ) -> Result<Option<String>, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        if self.is_locked() {
            return Err(KeystoreError::Locked);
        }
        if self.has_duress()? {
            return Err(KeystoreError::DuressEnabled);
        }
        validate_biometric_wrap(blob_ref, blob)?;
        let old = self.keystore.bio.replace(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: blob_ref.to_string(),
            blob: blob.to_vec(),
        });
        Ok(old.map(|bio| bio.blob_ref.clone()))
    }

    /// Verifies the normal password without changing state.
    pub fn verify_password(&self, password: &str) -> Result<(), KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        let salt = self.salt()?.to_vec();
        let kek = derive_kek(password, &salt, &self.keystore.kdf)?;
        self.open_password_slot_indexed(&kek[..]).map(|_| ())
    }

    /// Test-only hook that installs a biometric wrap without an OS keychain.
    ///
    /// Compiled only under the `test-hooks` feature. This is not a production
    /// path: shell code must never call it, and it must never be enabled in a
    /// release build. It exists so tests can exercise duress cleanup of a real
    /// biometric blob.
    #[cfg(feature = "test-hooks")]
    #[doc(hidden)]
    pub fn set_biometric_blob_for_test(&mut self, blob_ref: &str, blob: &[u8]) {
        self.keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: blob_ref.to_string(),
            blob: blob.to_vec(),
        });
    }

    /// Whether the vault currently holds unlocked secrets.
    pub fn is_locked(&self) -> bool {
        self.unlocked.is_none()
    }

    /// The communication key, available only while unlocked.
    pub fn comm_key(&self) -> Result<&KeyPair, KeystoreError> {
        self.unlocked
            .as_ref()
            .map(|unlocked| &unlocked.comm)
            .ok_or(KeystoreError::Locked)
    }

    /// The local storage key, available only while unlocked.
    pub fn lsk(&self) -> Result<&[u8; 32], KeystoreError> {
        self.unlocked
            .as_ref()
            .map(|unlocked| &*unlocked.lsk)
            .ok_or(KeystoreError::Locked)
    }

    /// The chat address of the communication key, available only while unlocked.
    pub fn address(&self) -> Result<String, KeystoreError> {
        crate::address::of_key(self.comm_key()?).map_err(|_| KeystoreError::InvalidInput)
    }

    /// Whether the unlocked vault has a duress password.
    ///
    /// The flag lives inside the encrypted payload, so it is known only while
    /// unlocked and never inferred from the file layout. A destroyed vault
    /// reports [`KeystoreError::Destroyed`].
    pub fn has_duress(&self) -> Result<bool, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        self.unlocked
            .as_ref()
            .map(|unlocked| unlocked.duress_enabled)
            .ok_or(KeystoreError::Locked)
    }

    /// Exports the BIP-39 phrase after verifying `password`.
    ///
    /// The caller must hand the phrase to the UI and drop it immediately; it
    /// must never be logged.
    pub fn export_mnemonic(&self, password: &str) -> Result<Zeroizing<String>, KeystoreError> {
        Ok(self.mnemonic_for_password(password)?.phrase()?)
    }

    /// Exports the wallet private key as lowercase hex after verifying
    /// `password`.
    pub fn export_wallet_key(&self, password: &str) -> Result<Zeroizing<String>, KeystoreError> {
        let mnemonic = self.mnemonic_for_password(password)?;
        let key = keys::wallet_key(&mnemonic)?;
        Ok(hex_encode(key.secret_bytes()))
    }

    fn mnemonic_for_password(&self, password: &str) -> Result<Mnemonic, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        let salt = self.salt()?.to_vec();
        let kek = derive_kek(password, &salt, &self.keystore.kdf)?;
        let (_index, mwk) = self.open_password_slot_indexed(&kek[..])?;
        let payload = self.decrypt_payload(&mwk)?;
        Ok(Mnemonic::from_entropy(&payload.entropy)?)
    }

    /// Enables the duress password for an existing keystore.
    ///
    /// `password` must be the normal password and the duress password must
    /// differ from it. Both slots are re-sealed with fresh keys and nonces, so
    /// enabling does not change the file shape or length. The biometric wrap is
    /// removed; its blob reference is returned so the caller can delete that OS
    /// keychain entry.
    pub fn enable_duress(
        &mut self,
        password: &str,
        duress_password: &str,
    ) -> Result<Option<String>, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        if password == duress_password {
            return Err(KeystoreError::DuressSameAsPassword);
        }
        if duress_password.chars().count() < MIN_PASSWORD_CHARS {
            return Err(KeystoreError::WeakPassword);
        }

        let version = self.keystore.v as u8;
        let salt = self.salt()?.to_vec();
        let kek = derive_kek(password, &salt, &self.keystore.kdf)?;
        let (password_index, mwk) = self.open_password_slot_indexed(&kek[..])?;
        let password_slot = self.keystore.wraps[password_index].clone_sealed()?;
        let mut payload = self.decrypt_payload(&mwk)?;

        let duress_kek = derive_kek(duress_password, &salt, &self.keystore.kdf)?;
        if open(version, &duress_kek[..], &password_slot, AAD_DURESS).is_ok()
            || open(version, &duress_kek[..], &password_slot, AAD_PASSWORD).is_ok()
        {
            return Err(KeystoreError::DuressSameAsPassword);
        }

        payload.duress_enabled = true;
        let (password_nonce, second_nonce, payload_nonce) = fresh_nonces()?;
        let mut sentinel = [0u8; SENTINEL_LEN];
        getrandom::fill(&mut sentinel).map_err(|_| KeystoreError::RandomUnavailable)?;

        let password_ct = seal(version, &kek[..], &password_nonce, &mwk[..], AAD_PASSWORD)?;
        let second_ct = seal(
            version,
            &duress_kek[..],
            &second_nonce,
            &sentinel,
            AAD_DURESS,
        )?;
        sentinel.zeroize();
        let payload_ct = self.seal_payload(&mwk, &payload_nonce, &payload)?;

        let removed_bio = self.keystore.bio.take().map(|bio| bio.blob_ref.clone());
        self.install_slots(
            &payload_nonce,
            payload_ct,
            &password_nonce,
            password_ct,
            &second_nonce,
            second_ct,
        );
        if let Some(unlocked) = &mut self.unlocked {
            unlocked.duress_enabled = true;
        }
        Ok(removed_bio)
    }

    /// Disables the duress password.
    ///
    /// Both slots are re-sealed with fresh keys and nonces; the second slot
    /// becomes an unopenable decoy, so the file keeps the same shape and
    /// length.
    pub fn disable_duress(&mut self, password: &str) -> Result<(), KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }

        let version = self.keystore.v as u8;
        let salt = self.salt()?.to_vec();
        let kek = derive_kek(password, &salt, &self.keystore.kdf)?;
        let (_, mwk) = self.open_password_slot_indexed(&kek[..])?;
        let mut payload = self.decrypt_payload(&mwk)?;
        payload.duress_enabled = false;

        let (password_nonce, second_nonce, payload_nonce) = fresh_nonces()?;
        let mut decoy = [0u8; SENTINEL_LEN];
        getrandom::fill(&mut decoy).map_err(|_| KeystoreError::RandomUnavailable)?;
        let decoy_key = Zeroizing::new(decoy);
        let mut sentinel = [0u8; SENTINEL_LEN];
        getrandom::fill(&mut sentinel).map_err(|_| KeystoreError::RandomUnavailable)?;

        let password_ct = seal(version, &kek[..], &password_nonce, &mwk[..], AAD_PASSWORD)?;
        let second_ct = seal(
            version,
            &decoy_key[..],
            &second_nonce,
            &sentinel,
            AAD_DURESS,
        )?;
        sentinel.zeroize();
        decoy.zeroize();
        let payload_ct = self.seal_payload(&mwk, &payload_nonce, &payload)?;

        self.install_slots(
            &payload_nonce,
            payload_ct,
            &password_nonce,
            password_ct,
            &second_nonce,
            second_ct,
        );
        if let Some(unlocked) = &mut self.unlocked {
            unlocked.duress_enabled = false;
        }
        Ok(())
    }

    /// Replaces the normal password without touching the duress password.
    ///
    /// The salt and MWK are kept: the duress slot is sealed with a key derived
    /// from the same salt, so rotating either would require the duress password,
    /// which the request does not carry. The new KEK is tried against both
    /// slots under both labels first. Opening the duress label is rejected so a
    /// duress password can never become the normal password; opening the
    /// password label is rejected because that is not a change. Only the
    /// password slot is re-sealed with a fresh nonce, and the replaced slot is
    /// zeroized before it is dropped.
    ///
    /// The biometric wrap is removed as a conservative policy: the password
    /// changed, so the user re-enables biometric unlock with the new password.
    /// Its blob reference is returned so the caller can delete that OS keychain
    /// entry.
    pub fn change_password(
        &mut self,
        old_password: &str,
        new_password: &str,
    ) -> Result<Option<String>, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        validate_password(new_password)?;

        let version = self.keystore.v as u8;
        let salt = self.salt()?.to_vec();
        let old_kek = derive_kek(old_password, &salt, &self.keystore.kdf)?;
        let (password_index, mwk) = self.open_password_slot_indexed(&old_kek[..])?;

        // A malformed or migrated file must not carry a second password slot,
        // or the old password would keep working after the change.
        for (index, slot) in self.keystore.wraps.iter().enumerate() {
            if index == password_index {
                continue;
            }
            let sealed = slot.clone_sealed()?;
            if open(version, &old_kek[..], &sealed, AAD_PASSWORD).is_ok() {
                return Err(KeystoreError::Corrupt);
            }
        }

        let new_kek = derive_kek(new_password, &salt, &self.keystore.kdf)?;
        let mut opens_password = false;
        let mut opens_duress = false;
        for slot in &self.keystore.wraps {
            let sealed = slot.clone_sealed()?;
            opens_password |= open(version, &new_kek[..], &sealed, AAD_PASSWORD).is_ok();
            opens_duress |= open(version, &new_kek[..], &sealed, AAD_DURESS).is_ok();
        }
        if opens_duress {
            return Err(KeystoreError::DuressSameAsPassword);
        }
        if opens_password {
            return Err(KeystoreError::InvalidInput);
        }

        let mut nonce = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce).map_err(|_| KeystoreError::RandomUnavailable)?;
        let password_ct = seal(version, &new_kek[..], &nonce, &mwk[..], AAD_PASSWORD)?;

        for (index, wrap) in self.keystore.wraps.iter_mut().enumerate() {
            if index == password_index {
                wrap.nonce.zeroize();
                wrap.ct.zeroize();
                wrap.nonce = nonce.to_vec();
                wrap.ct = password_ct;
                break;
            }
        }
        nonce.zeroize();

        Ok(self.keystore.bio.take().map(|bio| bio.blob_ref.clone()))
    }

    fn install_slots(
        &mut self,
        payload_nonce: &[u8; NONCE_LEN],
        payload_ct: Vec<u8>,
        password_nonce: &[u8; NONCE_LEN],
        password_ct: Vec<u8>,
        second_nonce: &[u8; NONCE_LEN],
        second_ct: Vec<u8>,
    ) {
        self.keystore.payload = Sealed {
            alg: ALG_AEAD.to_string(),
            nonce: payload_nonce.to_vec(),
            ct: payload_ct,
        };
        self.keystore.wraps = vec![
            Wrap {
                id: None,
                alg: ALG_AEAD.to_string(),
                nonce: password_nonce.to_vec(),
                ct: password_ct,
            },
            Wrap {
                id: None,
                alg: ALG_AEAD.to_string(),
                nonce: second_nonce.to_vec(),
                ct: second_ct,
            },
        ];
    }

    /// Serializes the keystore. A destroyed vault cannot be serialized.
    pub fn to_bytes(&self) -> Result<Vec<u8>, KeystoreError> {
        if self.destroyed {
            return Err(KeystoreError::Destroyed);
        }
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&self.keystore, &mut bytes)
            .map_err(|_| KeystoreError::EncryptFailed)?;
        Ok(bytes)
    }

    /// Parses a keystore. The returned vault is locked.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, KeystoreError> {
        if bytes.is_empty() || bytes.len() > MAX_KEYSTORE_BYTES {
            return Err(KeystoreError::InvalidInput);
        }
        let mut keystore: KeystoreFile =
            ciborium::de::from_reader(bytes).map_err(|_| KeystoreError::Corrupt)?;
        validate_structure(&keystore)?;
        // Older v1 files carried a reference but no wrapped blob. Without the
        // blob the wrap cannot unlock anything, so it loads as "not enabled"
        // and is dropped on the next successful persist.
        if keystore.bio.as_ref().is_some_and(|bio| bio.blob.is_empty()) {
            keystore.bio = None;
        }
        Ok(Self {
            keystore,
            unlocked: None,
            destroyed: false,
        })
    }

    fn create_with_material(
        mnemonic: &Mnemonic,
        password: &str,
        material: &Material,
    ) -> Result<Self, KeystoreError> {
        validate_password(password)?;

        let kdf = KdfParams {
            alg: ALG_KDF.to_string(),
            m: KDF_M_COST_KIB,
            t: KDF_T_COST,
            p: KDF_P_COST,
            salt: material.salt.to_vec(),
        };

        let duress_enabled = material.duress_password.is_some();
        let payload = PayloadPlain {
            entropy: mnemonic.entropy().to_vec(),
            lsk: material.lsk.to_vec(),
            duress_enabled,
        };
        let mut payload_bytes = Zeroizing::new(Vec::new());
        ciborium::ser::into_writer(&payload, &mut *payload_bytes)
            .map_err(|_| KeystoreError::EncryptFailed)?;

        let mut mwk = Zeroizing::new(material.mwk);
        let sealed_payload = seal(
            KEYSTORE_VERSION as u8,
            &mwk[..],
            &material.payload_nonce,
            payload_bytes.as_slice(),
            AAD_PAYLOAD,
        )?;

        let kek = derive_kek(password, &kdf.salt, &kdf)?;
        let password_ct = seal(
            KEYSTORE_VERSION as u8,
            &kek[..],
            &material.password_nonce,
            &mwk[..],
            AAD_PASSWORD,
        )?;
        mwk.zeroize();

        let second_ct = match &material.duress_password {
            Some(duress_password) => {
                if duress_password == password {
                    return Err(KeystoreError::DuressSameAsPassword);
                }
                validate_password(duress_password)?;
                let duress_kek = derive_kek(duress_password, &kdf.salt, &kdf)?;
                let password_slot = Sealed {
                    alg: ALG_AEAD.to_string(),
                    nonce: material.password_nonce.to_vec(),
                    ct: password_ct.clone(),
                };
                if open(
                    KEYSTORE_VERSION as u8,
                    &duress_kek[..],
                    &password_slot,
                    AAD_PASSWORD,
                )
                .is_ok()
                {
                    return Err(KeystoreError::DuressSameAsPassword);
                }
                let mut sentinel = material.duress_sentinel;
                let ct = seal(
                    KEYSTORE_VERSION as u8,
                    &duress_kek[..],
                    &material.duress_nonce,
                    &sentinel,
                    AAD_DURESS,
                )?;
                sentinel.zeroize();
                ct
            }
            None => {
                // Decoy slot: sealed with a random key that is never stored, so
                // neither the password nor any later duress password opens it.
                let mut decoy = material.decoy_key;
                let decoy_key = Zeroizing::new(decoy);
                let mut sentinel = material.duress_sentinel;
                let ct = seal(
                    KEYSTORE_VERSION as u8,
                    &decoy_key[..],
                    &material.duress_nonce,
                    &sentinel,
                    AAD_DURESS,
                )?;
                sentinel.zeroize();
                decoy.zeroize();
                ct
            }
        };

        let wraps = vec![
            Wrap {
                id: None,
                alg: ALG_AEAD.to_string(),
                nonce: material.password_nonce.to_vec(),
                ct: password_ct,
            },
            Wrap {
                id: None,
                alg: ALG_AEAD.to_string(),
                nonce: material.duress_nonce.to_vec(),
                ct: second_ct,
            },
        ];

        let keystore = KeystoreFile {
            v: KEYSTORE_VERSION,
            kdf,
            payload: Sealed {
                alg: ALG_AEAD.to_string(),
                nonce: material.payload_nonce.to_vec(),
                ct: sealed_payload,
            },
            wraps,
            bio: None,
            meta: Meta {
                created_at: material.created_at,
                kdf_version: KDF_VERSION,
                wordlist: "english".to_string(),
                addr_hint: None,
            },
        };

        Ok(Self {
            keystore,
            unlocked: Some(Unlocked {
                lsk: Zeroizing::new(material.lsk),
                comm: keys::comm_key(mnemonic)?,
                duress_enabled,
            }),
            destroyed: false,
        })
    }

    fn salt(&self) -> Result<&[u8], KeystoreError> {
        let salt = &self.keystore.kdf.salt;
        if salt.len() != SALT_LEN {
            return Err(KeystoreError::Corrupt);
        }
        Ok(salt)
    }

    fn sealed_payload(&self) -> Result<&Sealed, KeystoreError> {
        Ok(&self.keystore.payload)
    }

    fn open_password_slot_indexed(
        &self,
        kek: &[u8],
    ) -> Result<(usize, Zeroizing<Vec<u8>>), KeystoreError> {
        let version = self.keystore.v as u8;
        for (index, slot) in self.keystore.wraps.iter().enumerate() {
            let sealed = slot.clone_sealed()?;
            if let Ok(mwk) = open(version, kek, &sealed, AAD_PASSWORD)
                && mwk.len() == MWK_LEN
            {
                return Ok((index, mwk));
            }
        }
        Err(KeystoreError::WrongPassword)
    }

    fn decrypt_payload(&self, mwk: &[u8]) -> Result<PayloadPlain, KeystoreError> {
        let payload = open(
            self.keystore.v as u8,
            mwk,
            &self.keystore.payload,
            AAD_PAYLOAD,
        )
        .map_err(|_| KeystoreError::Corrupt)?;
        ciborium::de::from_reader(payload.as_slice()).map_err(|_| KeystoreError::Corrupt)
    }

    fn seal_payload(
        &self,
        mwk: &[u8],
        nonce: &[u8; NONCE_LEN],
        payload: &PayloadPlain,
    ) -> Result<Vec<u8>, KeystoreError> {
        let mut bytes = Zeroizing::new(Vec::new());
        ciborium::ser::into_writer(payload, &mut *bytes)
            .map_err(|_| KeystoreError::EncryptFailed)?;
        seal(
            self.keystore.v as u8,
            mwk,
            nonce,
            bytes.as_slice(),
            AAD_PAYLOAD,
        )
    }
}

impl Wrap {
    fn clone_sealed(&self) -> Result<Sealed, KeystoreError> {
        Ok(Sealed {
            alg: self.alg.clone(),
            nonce: self.nonce.clone(),
            ct: self.ct.clone(),
        })
    }
}

fn validate_password(password: &str) -> Result<(), KeystoreError> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(KeystoreError::WeakPassword);
    }
    Ok(())
}

fn validate_biometric_wrap(blob_ref: &str, blob: &[u8]) -> Result<(), KeystoreError> {
    if blob_ref.is_empty() || blob_ref.len() > BIO_REF_MAX || blob_ref.chars().any(char::is_control)
    {
        return Err(KeystoreError::InvalidInput);
    }
    if blob.is_empty() || blob.len() > BIO_BLOB_MAX {
        return Err(KeystoreError::InvalidInput);
    }
    Ok(())
}

fn hex_encode(bytes: &[u8]) -> Zeroizing<String> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = Zeroizing::new(String::with_capacity(bytes.len() * 2));
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn validate_structure(keystore: &KeystoreFile) -> Result<(), KeystoreError> {
    if keystore.v != KEYSTORE_VERSION {
        return Err(KeystoreError::UnsupportedVersion(keystore.v));
    }
    if keystore.meta.kdf_version != KDF_VERSION || keystore.meta.wordlist != "english" {
        return Err(KeystoreError::Corrupt);
    }
    if keystore.kdf.alg != ALG_KDF
        || !(KDF_MIN_M_COST_KIB..=KDF_MAX_M_COST_KIB).contains(&keystore.kdf.m)
        || !(KDF_T_COST..=KDF_MAX_T_COST).contains(&keystore.kdf.t)
        || !(KDF_P_COST..=KDF_MAX_P_COST).contains(&keystore.kdf.p)
        || keystore.kdf.salt.len() != SALT_LEN
    {
        return Err(KeystoreError::UnsupportedKdf);
    }
    if keystore.payload.alg != ALG_AEAD || keystore.payload.nonce.len() != NONCE_LEN {
        return Err(KeystoreError::Corrupt);
    }
    if let Some(bio) = &keystore.bio {
        if bio.alg != BIO_ALG_OS_KEYCHAIN
            || bio.blob_ref.is_empty()
            || bio.blob_ref.len() > BIO_REF_MAX
            || bio.blob_ref.chars().any(char::is_control)
        {
            return Err(KeystoreError::Corrupt);
        }
        if bio.blob.len() > BIO_BLOB_MAX {
            return Err(KeystoreError::Corrupt);
        }
    }
    if keystore.wraps.iter().any(|wrap| wrap.id.is_some()) {
        return Err(KeystoreError::LegacyKeystore);
    }
    if keystore.wraps.len() != 2 {
        return Err(KeystoreError::Corrupt);
    }
    for wrap in &keystore.wraps {
        if wrap.alg != ALG_AEAD || wrap.nonce.len() != NONCE_LEN {
            return Err(KeystoreError::Corrupt);
        }
        if wrap.ct.len() != MWK_LEN + 16 {
            return Err(KeystoreError::Corrupt);
        }
    }
    if keystore.wraps[0].ct.len() != keystore.wraps[1].ct.len() {
        return Err(KeystoreError::Corrupt);
    }
    Ok(())
}

fn derive_kek(
    password: &str,
    salt: &[u8],
    kdf: &KdfParams,
) -> Result<Zeroizing<[u8; 32]>, KeystoreError> {
    let params =
        Params::new(kdf.m, kdf.t, kdf.p, Some(32)).map_err(|_| KeystoreError::UnsupportedKdf)?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut kek = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into(password.as_bytes(), salt, &mut kek[..])
        .map_err(|_| KeystoreError::UnsupportedKdf)?;
    Ok(kek)
}

/// Runs the post-AEAD work of a normal unlock on decoy material.
///
/// Pays the same BIP-39 and BIP-32 cost so a duress unlock cannot be told
/// apart by timing. The payload AEAD, CBOR decode, and LSK checks are not
/// repeated; the residual difference is microseconds against a 64 MiB
/// Argon2id run, so strict equality is not claimed.
fn burn_unlock_work() {
    if let Ok(decoy) = Mnemonic::from_entropy(&[0u8; 16]) {
        let _ = std::hint::black_box(keys::comm_key(&decoy));
    }
}

fn seal(
    version: u8,
    key: &[u8],
    nonce: &[u8; NONCE_LEN],
    plaintext: &[u8],
    label: &[u8],
) -> Result<Vec<u8>, KeystoreError> {
    let cipher =
        XChaCha20Poly1305::new_from_slice(key).map_err(|_| KeystoreError::EncryptFailed)?;
    let aad = aad(version, label);
    cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| KeystoreError::EncryptFailed)
}

#[cfg(test)]
thread_local! {
    static SLOT_AEAD_ATTEMPTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Slot attempt used by `unlock`; counted in tests to prove all four run.
fn open_slot(
    version: u8,
    key: &[u8],
    sealed: &Sealed,
    label: &[u8],
) -> Result<Zeroizing<Vec<u8>>, ()> {
    #[cfg(test)]
    SLOT_AEAD_ATTEMPTS.with(|count| count.set(count.get() + 1));
    open(version, key, sealed, label)
}

fn open(version: u8, key: &[u8], sealed: &Sealed, label: &[u8]) -> Result<Zeroizing<Vec<u8>>, ()> {
    if key.len() != 32 || sealed.nonce.len() != NONCE_LEN {
        return Err(());
    }
    let cipher = XChaCha20Poly1305::new_from_slice(key).map_err(|_| ())?;
    let aad = aad(version, label);
    cipher
        .decrypt(
            XNonce::from_slice(&sealed.nonce),
            Payload {
                msg: &sealed.ct,
                aad: &aad,
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| ())
}

fn aad(version: u8, label: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(AAD_DOMAIN.len() + 1 + label.len());
    aad.extend_from_slice(AAD_DOMAIN);
    aad.push(version);
    aad.extend_from_slice(label);
    aad
}

type FreshNonces = ([u8; NONCE_LEN], [u8; NONCE_LEN], [u8; NONCE_LEN]);

fn fresh_nonces() -> Result<FreshNonces, KeystoreError> {
    let mut password = [0u8; NONCE_LEN];
    let mut second = [0u8; NONCE_LEN];
    let mut payload = [0u8; NONCE_LEN];
    getrandom::fill(&mut password).map_err(|_| KeystoreError::RandomUnavailable)?;
    getrandom::fill(&mut second).map_err(|_| KeystoreError::RandomUnavailable)?;
    getrandom::fill(&mut payload).map_err(|_| KeystoreError::RandomUnavailable)?;
    Ok((password, second, payload))
}

#[derive(Zeroize, ZeroizeOnDrop)]
struct Material {
    salt: [u8; SALT_LEN],
    mwk: [u8; MWK_LEN],
    lsk: [u8; LSK_LEN],
    payload_nonce: [u8; NONCE_LEN],
    password_nonce: [u8; NONCE_LEN],
    duress_nonce: [u8; NONCE_LEN],
    duress_sentinel: [u8; SENTINEL_LEN],
    decoy_key: [u8; MWK_LEN],
    duress_password: Option<String>,
    created_at: u64,
}

impl Material {
    fn random() -> Result<Self, KeystoreError> {
        let mut material = Self {
            salt: [0u8; SALT_LEN],
            mwk: [0u8; MWK_LEN],
            lsk: [0u8; LSK_LEN],
            payload_nonce: [0u8; NONCE_LEN],
            password_nonce: [0u8; NONCE_LEN],
            duress_nonce: [0u8; NONCE_LEN],
            duress_sentinel: [0u8; SENTINEL_LEN],
            decoy_key: [0u8; MWK_LEN],
            duress_password: None,
            created_at: 0,
        };
        getrandom::fill(&mut material.salt)
            .and_then(|()| getrandom::fill(&mut material.mwk))
            .and_then(|()| getrandom::fill(&mut material.lsk))
            .and_then(|()| getrandom::fill(&mut material.payload_nonce))
            .and_then(|()| getrandom::fill(&mut material.password_nonce))
            .and_then(|()| getrandom::fill(&mut material.duress_nonce))
            .and_then(|()| getrandom::fill(&mut material.duress_sentinel))
            .and_then(|()| getrandom::fill(&mut material.decoy_key))
            .map_err(|_| KeystoreError::RandomUnavailable)?;
        material.created_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0);
        Ok(material)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASSWORD: &str = "correct horse battery staple";
    const DURESS: &str = "a different secret phrase";
    const COMM_ADDRESS: &str = "kl1qypuucxc454zyjs8hd4fwm8rudm03p7ac8k3nle8rav6y3xqgvfwqkqkg3qd0";
    const COMM_ADDRESS_24: &str =
        "kl1qypsfxwusjzge6za4ztp3tkj2z45jtq92zm6wzkwww35m2c7qz4zkhsxgv9p0";

    fn test_mnemonic() -> Mnemonic {
        Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic")
    }

    fn test_mnemonic_24() -> Mnemonic {
        Mnemonic::from_entropy(&[0x22u8; 32]).expect("mnemonic")
    }

    fn material() -> Material {
        Material {
            salt: [0x01; SALT_LEN],
            mwk: [0x02; MWK_LEN],
            lsk: [0x03; LSK_LEN],
            payload_nonce: [0x04; NONCE_LEN],
            password_nonce: [0x05; NONCE_LEN],
            duress_nonce: [0x06; NONCE_LEN],
            duress_sentinel: [0x07; SENTINEL_LEN],
            decoy_key: [0x08; MWK_LEN],
            duress_password: None,
            created_at: 1_700_000_000,
        }
    }

    fn duress_material() -> Material {
        let mut setup = material();
        setup.duress_password = Some(DURESS.to_string());
        setup
    }

    fn decode(hex_bytes: &str) -> KeystoreFile {
        let bytes = hex::decode(hex_bytes).expect("hex");
        ciborium::de::from_reader(bytes.as_slice()).expect("decode")
    }

    const FIXED_KEYSTORE_HEX: &str = "a5617601636b6466a563616c67686172676f6e326964616d1a000100006174036170016473616c745001010101010101010101010101010101677061796c6f6164a363616c6771786368616368613230706f6c7931333035656e6f6e63655818040404040404040404040404040404040404040404040404626374585f3fa4a87128a3e8f4e5a58d7b05da0e9648a5e039514a0cbe2c58babb6b97a3f003d097b26483123c5b2a080906312544e947b3754e5ff681f3e90c0eb938d18a4c23b7b98cfcbe75e73ce981166cf4f2709f1c9407fe5355b01b07099f7f4865777261707382a363616c6771786368616368613230706f6c7931333035656e6f6e6365581805050505050505050505050505050505050505050505050562637458305484c64914a9e7148397181dfa31446f3dcb090fef484955910d2ea59902512051437056ea201ae4f5221af2f47c284ea363616c6771786368616368613230706f6c7931333035656e6f6e636558180606060606060606060606060606060606060606060606066263745830b19afebe5ede0c1d8c15be1b60dc8ff0217f4d14511a0a34ec37628e9440ff65580547a073cace6784ee24a15f5a4955646d657461a36a637265617465645f61741a6553f1006b6b64665f76657273696f6e0168776f72646c69737467656e676c697368";

    const FIXED_DURESS_KEYSTORE_HEX: &str = "a5617601636b6466a563616c67686172676f6e326964616d1a000100006174036170016473616c745001010101010101010101010101010101677061796c6f6164a363616c6771786368616368613230706f6c7931333035656e6f6e63655818040404040404040404040404040404040404040404040404626374585f3fa4a87128a3e8f4e5a58d7b05da0e9648a5e039514a0cbe2c58babb6b97a3f003d097b26483123c5b2a080906312544e947b3754e5ff681f3e90c0eb938d18a4c23b7b98cfcbe75e73ce981166cf55395a61f5de37cfa120f40345026ce3f65777261707382a363616c6771786368616368613230706f6c7931333035656e6f6e6365581805050505050505050505050505050505050505050505050562637458305484c64914a9e7148397181dfa31446f3dcb090fef484955910d2ea59902512051437056ea201ae4f5221af2f47c284ea363616c6771786368616368613230706f6c7931333035656e6f6e6365581806060606060606060606060606060606060606060606060662637458304c802f957d5c0c3b589ff0d543f150a4c0b41fed1aa72e74ffd0e547dbebbb3102087b1da7becef5340662de29a00506646d657461a36a637265617465645f61741a6553f1006b6b64665f76657273696f6e0168776f72646c69737467656e676c697368";

    const FIXED_KEYSTORE_24_HEX: &str = "a5617601636b6466a563616c67686172676f6e326964616d1a000100006174036170016473616c745001010101010101010101010101010101677061796c6f6164a363616c6771786368616368613230706f6c7931333035656e6f6e6365581804040404040404040404040404040404040404040404040462637458703fa4a87128a3e8f4e5adad5927f82cb46a87c21b73682e9c0e7afbf53aded9f222f1b69345a2331d7a0b296969414d1fca47b3754e5ff681f3e90c0eb938d18a2244c1c8ea8cce338a5e88ee700b03a26afecd3b1fa8a9f8feed97b4f8f3248d750f5b1d3d64dd5290626e52eb492db365777261707382a363616c6771786368616368613230706f6c7931333035656e6f6e6365581805050505050505050505050505050505050505050505050562637458305484c64914a9e7148397181dfa31446f3dcb090fef484955910d2ea59902512051437056ea201ae4f5221af2f47c284ea363616c6771786368616368613230706f6c7931333035656e6f6e636558180606060606060606060606060606060606060606060606066263745830b19afebe5ede0c1d8c15be1b60dc8ff0217f4d14511a0a34ec37628e9440ff65580547a073cace6784ee24a15f5a4955646d657461a36a637265617465645f61741a6553f1006b6b64665f76657273696f6e0168776f72646c69737467656e676c697368";

    const FIXED_DURESS_KEYSTORE_24_HEX: &str = "a5617601636b6466a563616c67686172676f6e326964616d1a000100006174036170016473616c745001010101010101010101010101010101677061796c6f6164a363616c6771786368616368613230706f6c7931333035656e6f6e6365581804040404040404040404040404040404040404040404040462637458703fa4a87128a3e8f4e5adad5927f82cb46a87c21b73682e9c0e7afbf53aded9f222f1b69345a2331d7a0b296969414d1fca47b3754e5ff681f3e90c0eb938d18a2244c1c8ea8cce338a5e88ee700b03a26afecd3b1fa8a9f8feed97b4f8f3248c3fad36163a9b01d4e9a40f2ebe02a66465777261707382a363616c6771786368616368613230706f6c7931333035656e6f6e6365581805050505050505050505050505050505050505050505050562637458305484c64914a9e7148397181dfa31446f3dcb090fef484955910d2ea59902512051437056ea201ae4f5221af2f47c284ea363616c6771786368616368613230706f6c7931333035656e6f6e6365581806060606060606060606060606060606060606060606060662637458304c802f957d5c0c3b589ff0d543f150a4c0b41fed1aa72e74ffd0e547dbebbb3102087b1da7becef5340662de29a00506646d657461a36a637265617465645f61741a6553f1006b6b64665f76657273696f6e0168776f72646c69737467656e676c697368";

    #[test]
    fn matches_the_fixed_24_word_keystore_vector() {
        let mnemonic = test_mnemonic_24();
        assert_eq!(mnemonic.word_count(), 24);

        let bytes = hex::decode(FIXED_KEYSTORE_24_HEX).expect("hex");
        let mut vault = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(vault.has_duress(), Ok(false));
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS_24);
        assert_eq!(vault.lsk().expect("lsk"), &[0x03; LSK_LEN]);
        let phrase = vault.export_mnemonic(PASSWORD).expect("mnemonic");
        assert_eq!(
            phrase.as_str(),
            mnemonic.phrase().expect("phrase").as_str()
        );

        let created =
            Vault::create_with_material(&mnemonic, PASSWORD, &material()).expect("create");
        assert_eq!(
            hex::encode(created.to_bytes().expect("bytes")),
            FIXED_KEYSTORE_24_HEX
        );

        let keystore = decode(FIXED_KEYSTORE_24_HEX);
        assert_eq!(keystore.wraps.len(), 2);
        assert!(keystore.wraps.iter().all(|wrap| wrap.id.is_none()));
    }

    #[test]
    fn matches_the_fixed_24_word_duress_keystore_vector() {
        let mnemonic = test_mnemonic_24();
        let bytes = hex::decode(FIXED_DURESS_KEYSTORE_24_HEX).expect("hex");
        let mut vault = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::Duress));
        assert_eq!(
            vault.unlock(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );
        assert_eq!(vault.has_duress().unwrap_err(), KeystoreError::Destroyed);
        assert_eq!(
            vault.export_mnemonic(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );
        assert_eq!(vault.to_bytes().unwrap_err(), KeystoreError::Destroyed);

        let mut untouched = Vault::from_bytes(&bytes).expect("parse again");
        assert_eq!(untouched.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(untouched.has_duress(), Ok(true));
        assert_eq!(untouched.address().expect("address"), COMM_ADDRESS_24);
        assert_eq!(untouched.lsk().expect("lsk"), &[0x03; LSK_LEN]);
        let phrase = untouched.export_mnemonic(PASSWORD).expect("mnemonic");
        assert_eq!(
            phrase.as_str(),
            mnemonic.phrase().expect("phrase").as_str()
        );

        let created = Vault::create_with_material(&mnemonic, PASSWORD, &duress_material())
            .expect("create");
        assert_eq!(
            hex::encode(created.to_bytes().expect("bytes")),
            FIXED_DURESS_KEYSTORE_24_HEX
        );

        assert_eq!(
            FIXED_KEYSTORE_24_HEX.len(),
            FIXED_DURESS_KEYSTORE_24_HEX.len(),
            "enabled and disabled 24-word keystores must have the same encoded length"
        );
        let keystore = decode(FIXED_DURESS_KEYSTORE_24_HEX);
        let lengths: Vec<usize> = keystore.wraps.iter().map(|wrap| wrap.ct.len()).collect();
        assert_eq!(lengths, vec![MWK_LEN + 16, SENTINEL_LEN + 16]);
        assert_eq!(keystore.wraps.len(), 2);
        assert!(keystore.wraps.iter().all(|wrap| wrap.id.is_none()));
    }

    #[test]
    fn enabled_and_disabled_24_word_keystores_have_the_same_shape() {
        let disabled = Vault::create_with_material(&test_mnemonic_24(), PASSWORD, &material())
            .expect("create");
        let enabled = Vault::create_with_material(&test_mnemonic_24(), PASSWORD, &duress_material())
            .expect("create");

        assert_eq!(
            disabled.to_bytes().expect("bytes").len(),
            enabled.to_bytes().expect("bytes").len()
        );

        let disabled = decode(&hex::encode(disabled.to_bytes().expect("bytes")));
        let enabled = decode(&hex::encode(enabled.to_bytes().expect("bytes")));
        assert_eq!(disabled.wraps.len(), 2);
        assert_eq!(enabled.wraps.len(), 2);
        assert_eq!(disabled.payload.ct.len(), enabled.payload.ct.len());
        for (left, right) in disabled.wraps.iter().zip(&enabled.wraps) {
            assert_eq!(left.ct.len(), right.ct.len());
            assert_eq!(left.nonce.len(), right.nonce.len());
            assert!(left.id.is_none() && right.id.is_none());
        }
    }

    #[test]
    fn matches_the_fixed_keystore_vector() {
        let bytes = hex::decode(FIXED_KEYSTORE_HEX).expect("hex");
        let mut vault = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(vault.has_duress(), Ok(false));
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS);
        assert_eq!(vault.lsk().expect("lsk"), &[0x03; LSK_LEN]);

        let created =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert_eq!(
            hex::encode(created.to_bytes().expect("bytes")),
            FIXED_KEYSTORE_HEX
        );

        let keystore = decode(FIXED_KEYSTORE_HEX);
        assert_eq!(keystore.wraps.len(), 2);
        assert!(keystore.wraps.iter().all(|wrap| wrap.id.is_none()));
    }

    #[test]
    fn matches_the_fixed_duress_keystore_vector() {
        let bytes = hex::decode(FIXED_DURESS_KEYSTORE_HEX).expect("hex");
        let mut vault = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::Duress));
        assert_eq!(
            vault.unlock(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );

        let mut untouched = Vault::from_bytes(&bytes).expect("parse again");
        assert_eq!(untouched.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(untouched.has_duress(), Ok(true));

        let created = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        assert_eq!(
            hex::encode(created.to_bytes().expect("bytes")),
            FIXED_DURESS_KEYSTORE_HEX
        );

        assert_eq!(
            FIXED_KEYSTORE_HEX.len(),
            FIXED_DURESS_KEYSTORE_HEX.len(),
            "enabled and disabled keystores must have the same encoded length"
        );
        let keystore = decode(FIXED_DURESS_KEYSTORE_HEX);
        let lengths: Vec<usize> = keystore.wraps.iter().map(|wrap| wrap.ct.len()).collect();
        assert_eq!(lengths, vec![MWK_LEN + 16, SENTINEL_LEN + 16]);
    }

    #[test]
    fn enabled_and_disabled_keystores_have_the_same_shape() {
        let disabled =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let enabled = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");

        assert_eq!(
            disabled.to_bytes().expect("bytes").len(),
            enabled.to_bytes().expect("bytes").len()
        );

        let disabled = decode(&hex::encode(disabled.to_bytes().expect("bytes")));
        let enabled = decode(&hex::encode(enabled.to_bytes().expect("bytes")));
        assert_eq!(disabled.wraps.len(), 2);
        assert_eq!(enabled.wraps.len(), 2);
        for (left, right) in disabled.wraps.iter().zip(&enabled.wraps) {
            assert_eq!(left.ct.len(), right.ct.len());
            assert_eq!(left.nonce.len(), right.nonce.len());
            assert!(left.id.is_none() && right.id.is_none());
        }
    }

    #[test]
    fn swapping_slot_order_still_unlocks() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut keystore = vault.keystore;
        keystore.wraps.swap(0, 1);
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        let mut restored = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(restored.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));

        let vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        let mut keystore = vault.keystore;
        keystore.wraps.swap(0, 1);
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");

        let mut restored = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(restored.unlock(DURESS), Ok(UnlockOutcome::Duress));
        let mut restored = Vault::from_bytes(&bytes).expect("parse again");
        assert_eq!(restored.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
    }

    #[test]
    fn all_four_aead_paths_run_before_returning() {
        let setup = material();
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &setup).expect("create");
        let mut keystore = vault.keystore;
        let version = keystore.v as u8;
        let kek = derive_kek(PASSWORD, &keystore.kdf.salt, &keystore.kdf).expect("kek");

        // Slot 0 opens under the duress label first; a short-circuiting
        // implementation would report Duress without ever seeing slot 1.
        keystore.wraps[0] = Wrap {
            id: None,
            alg: ALG_AEAD.to_string(),
            nonce: vec![0x0a; NONCE_LEN],
            ct: seal(
                version,
                &kek[..],
                &[0x0a; NONCE_LEN],
                &setup.mwk,
                AAD_DURESS,
            )
            .expect("seal duress label"),
        };
        keystore.wraps[1] = Wrap {
            id: None,
            alg: ALG_AEAD.to_string(),
            nonce: vec![0x0b; NONCE_LEN],
            ct: seal(
                version,
                &kek[..],
                &[0x0b; NONCE_LEN],
                &setup.mwk,
                AAD_PASSWORD,
            )
            .expect("seal password label"),
        };

        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        let mut restored = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(restored.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
    }

    #[test]
    fn decoy_slot_opens_for_neither_password() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::InvalidPassword));
        assert!(vault.is_locked());
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
    }

    #[test]
    fn payload_encrypts_the_duress_flag() {
        for (setup, expected) in [(material(), false), (duress_material(), true)] {
            let vault =
                Vault::create_with_material(&test_mnemonic(), PASSWORD, &setup).expect("create");
            let plain = open(
                KEYSTORE_VERSION as u8,
                &setup.mwk,
                &vault.keystore.payload,
                AAD_PAYLOAD,
            )
            .expect("payload");
            let value: ciborium::value::Value =
                ciborium::de::from_reader(plain.as_slice()).expect("cbor");
            let entries = value.as_map().expect("map");
            let flag = entries.iter().find_map(|(key, value)| {
                (key.as_text() == Some("duressEnabled"))
                    .then(|| value.as_bool())
                    .flatten()
            });
            assert_eq!(flag, Some(expected));
        }
    }

    #[test]
    fn enable_and_disable_update_the_live_session_flag() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(vault.has_duress(), Ok(false));

        let removed = vault
            .enable_duress(PASSWORD, DURESS)
            .expect("enable duress");
        assert!(removed.is_none());
        assert_eq!(vault.has_duress(), Ok(true));
        assert_eq!(vault.lsk().expect("lsk"), &[0x03; LSK_LEN]);
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS);

        vault.disable_duress(PASSWORD).expect("disable duress");
        assert_eq!(vault.has_duress(), Ok(false));
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS);
    }

    #[test]
    fn failed_duress_changes_leave_the_live_flag_untouched() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(vault.has_duress(), Ok(true));

        assert_eq!(
            vault.disable_duress("wrong password value").unwrap_err(),
            KeystoreError::WrongPassword
        );
        assert_eq!(vault.has_duress(), Ok(true));

        assert_eq!(
            vault.enable_duress(PASSWORD, "short").unwrap_err(),
            KeystoreError::WeakPassword
        );
        assert_eq!(vault.has_duress(), Ok(true));
    }

    #[test]
    fn unlock_runs_exactly_four_slot_attempts() {
        for (setup, password) in [
            (material(), PASSWORD),
            (material(), "definitely not the password"),
            (duress_material(), PASSWORD),
            (duress_material(), DURESS),
        ] {
            let mut vault =
                Vault::create_with_material(&test_mnemonic(), PASSWORD, &setup).expect("create");
            super::SLOT_AEAD_ATTEMPTS.with(|count| count.set(0));
            let outcome = vault.unlock(password);
            let attempts = super::SLOT_AEAD_ATTEMPTS.with(std::cell::Cell::get);
            assert_eq!(
                attempts, 4,
                "password {password:?} took {attempts} attempts"
            );
            assert!(matches!(
                outcome,
                Ok(UnlockOutcome::Unlocked
                    | UnlockOutcome::Duress
                    | UnlockOutcome::InvalidPassword)
            ));
        }
    }

    #[test]
    fn unlock_normal_opens_only_the_normal_password_slot() {
        let mut vault = Vault::from_bytes(&hex::decode(FIXED_DURESS_KEYSTORE_HEX).expect("hex"))
            .expect("parse");
        assert!(vault.is_locked());

        vault.unlock_normal(PASSWORD).expect("normal unlock");
        assert!(!vault.is_locked());
        assert_eq!(vault.has_duress(), Ok(true));
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS);
        assert_eq!(vault.lsk().expect("lsk"), &[0x03; LSK_LEN]);
    }

    #[test]
    fn unlock_normal_rejects_duress_without_destroying_or_wiping() {
        let mut vault = Vault::from_bytes(&hex::decode(FIXED_DURESS_KEYSTORE_HEX).expect("hex"))
            .expect("parse");
        let before = vault.to_bytes().expect("bytes before");

        assert_eq!(
            vault.unlock_normal(DURESS),
            Err(KeystoreError::WrongPassword)
        );
        assert!(vault.is_locked());
        assert_eq!(vault.to_bytes().expect("bytes after"), before);

        vault
            .unlock_normal(PASSWORD)
            .expect("normal unlock still works");
        assert_eq!(vault.has_duress(), Ok(true));
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS);
    }

    #[test]
    fn unlock_normal_rejects_a_wrong_password_without_corrupting_state() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        vault.lock();
        let before = vault.to_bytes().expect("bytes before");

        assert_eq!(
            vault.unlock_normal("definitely not the password"),
            Err(KeystoreError::WrongPassword)
        );
        assert!(vault.is_locked());
        assert_eq!(vault.to_bytes().expect("bytes after"), before);

        vault.unlock_normal(PASSWORD).expect("normal unlock");
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS);

        // The ordinary unlock path still recognizes the duress password.
        let mut ordinary = Vault::from_bytes(&before).expect("parse");
        assert_eq!(ordinary.unlock(DURESS), Ok(UnlockOutcome::Duress));
    }

    #[test]
    fn disable_duress_requires_the_normal_password() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        assert_eq!(
            vault.disable_duress("wrong password value").unwrap_err(),
            KeystoreError::WrongPassword
        );
        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::Duress));
    }

    #[test]
    fn disable_duress_rejects_a_destroyed_vault() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::Duress));
        assert_eq!(
            vault.disable_duress(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );
        assert_eq!(vault.has_duress().unwrap_err(), KeystoreError::Destroyed);
    }

    #[test]
    fn disable_duress_works_for_a_24_word_vault() {
        let mnemonic = test_mnemonic_24();
        let mut vault =
            Vault::create_with_material(&mnemonic, PASSWORD, &duress_material()).expect("create");
        vault.disable_duress(PASSWORD).expect("disable duress");

        let bytes = vault.to_bytes().expect("bytes");
        let mut restored = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(restored.unlock(DURESS), Ok(UnlockOutcome::InvalidPassword));
        assert_eq!(restored.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(restored.has_duress(), Ok(false));
    }

    #[test]
    fn rejects_a_short_duress_password() {
        let mut setup = material();
        setup.duress_password = Some("short".to_string());
        assert_eq!(
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &setup).unwrap_err(),
            KeystoreError::WeakPassword
        );

        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert_eq!(
            vault.enable_duress(PASSWORD, "short").unwrap_err(),
            KeystoreError::WeakPassword
        );
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(vault.has_duress(), Ok(false));
    }

    #[test]
    fn aad_layout_is_fixed() {
        let version = KEYSTORE_VERSION as u8;
        assert_eq!(
            aad(version, AAD_PAYLOAD),
            b"keel-keystore-v1\x01payload".to_vec()
        );
        assert_eq!(
            aad(version, AAD_PASSWORD),
            b"keel-keystore-v1\x01password".to_vec()
        );
        assert_eq!(
            aad(version, AAD_DURESS),
            b"keel-keystore-v1\x01duress".to_vec()
        );
    }

    #[test]
    fn secret_plaintexts_zeroize_on_drop() {
        fn assert_zeroize_on_drop<T: ZeroizeOnDrop>() {}
        assert_zeroize_on_drop::<Material>();
        assert_zeroize_on_drop::<PayloadPlain>();
        assert_zeroize_on_drop::<BioWrap>();
    }

    #[test]
    fn enable_duress_removes_the_biometric_wrap() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        vault.keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: "keychain-item".to_string(),
            blob: vec![7u8; 61],
        });
        let bytes = vault.to_bytes().expect("bytes");
        let mut restored = Vault::from_bytes(&bytes).expect("parse");

        let removed = restored
            .enable_duress(PASSWORD, DURESS)
            .expect("enable duress");
        assert_eq!(removed.as_deref(), Some("keychain-item"));
        assert!(restored.keystore.bio.is_none());
    }

    #[test]
    fn rejects_an_empty_biometric_blob_reference() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut keystore = vault.keystore;
        keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: String::new(),
            blob: vec![7u8; 61],
        });
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::Corrupt
        );
    }

    #[test]
    fn rejects_unknown_biometric_wraps() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut keystore = vault.keystore;
        keystore.bio = Some(BioWrap {
            alg: "plaintext".to_string(),
            blob_ref: "keychain-item".to_string(),
            blob: vec![7u8; 61],
        });
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::Corrupt
        );
    }

    #[test]
    fn rejects_legacy_named_wraps() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut keystore = vault.keystore;
        keystore.wraps[0].id = Some("password".to_string());
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::LegacyKeystore
        );

        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut keystore = vault.keystore;
        keystore.wraps.pop();
        keystore.wraps[0].id = Some("password".to_string());
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::LegacyKeystore
        );
    }

    #[test]
    fn rejects_wrong_slot_count_and_length() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");

        let mut keystore = vault.keystore;
        keystore.wraps.pop();
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::Corrupt
        );

        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut keystore = vault.keystore;
        keystore.wraps[0].ct.truncate(47);
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::Corrupt
        );
    }

    #[test]
    fn duress_wrap_survives_a_round_trip() {
        let setup = duress_material();
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &setup).expect("create");
        let bytes = vault.to_bytes().expect("bytes");

        let mut restored = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(
            restored.unlock("definitely not the password"),
            Ok(UnlockOutcome::InvalidPassword)
        );
        assert_eq!(restored.unlock(DURESS), Ok(UnlockOutcome::Duress));
        assert!(restored.is_locked());
        assert_eq!(
            restored.unlock(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );

        let mut untouched = Vault::from_bytes(&bytes).expect("parse again");
        assert_eq!(untouched.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(untouched.has_duress(), Ok(true));
    }

    #[test]
    fn disable_duress_returns_to_a_decoy_slot() {
        let vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        let before = vault.to_bytes().expect("bytes").len();
        let mut vault = vault;

        vault.disable_duress(PASSWORD).expect("disable duress");
        let bytes = vault.to_bytes().expect("bytes");
        assert_eq!(bytes.len(), before);

        let mut restored = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(restored.unlock(DURESS), Ok(UnlockOutcome::InvalidPassword));
        assert_eq!(restored.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(restored.has_duress(), Ok(false));
    }

    #[test]
    fn wipe_erases_the_keystore_material() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));

        vault.wipe();
        assert!(vault.is_locked());
        assert_eq!(vault.has_duress().unwrap_err(), KeystoreError::Destroyed);
        assert_eq!(
            vault.unlock(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );
        assert_eq!(vault.to_bytes().unwrap_err(), KeystoreError::Destroyed);
    }

    #[test]
    fn duress_outcome_destroys_the_vault_until_wiped() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");

        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::Duress));
        assert_eq!(
            vault.unlock(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );
        assert_eq!(vault.has_duress().unwrap_err(), KeystoreError::Destroyed);
        assert_eq!(
            vault.enable_duress(PASSWORD, DURESS).unwrap_err(),
            KeystoreError::Destroyed
        );
        assert_eq!(vault.to_bytes().unwrap_err(), KeystoreError::Destroyed);

        vault.wipe();
        assert_eq!(
            vault.unlock(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );
        assert_eq!(vault.to_bytes().unwrap_err(), KeystoreError::Destroyed);
    }

    #[test]
    fn accepts_calibrated_kdf_parameters() {
        let setup = material();
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &setup).expect("create");
        let mut keystore = vault.keystore;
        keystore.kdf.m = KDF_MIN_M_COST_KIB;

        let kek = derive_kek(PASSWORD, &keystore.kdf.salt, &keystore.kdf).expect("kek");
        let ct = seal(
            KEYSTORE_VERSION as u8,
            &kek[..],
            &setup.password_nonce,
            &setup.mwk,
            AAD_PASSWORD,
        )
        .expect("seal");
        keystore.wraps[0].ct = ct;

        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        let mut restored = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(restored.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(restored.address().expect("address"), COMM_ADDRESS);
    }

    #[test]
    fn rejects_kdf_parameters_below_the_floor() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut keystore = vault.keystore;
        keystore.kdf.m = KDF_MIN_M_COST_KIB / 2;

        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");
        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::UnsupportedKdf
        );
    }

    #[test]
    fn locking_clears_unlocked_state() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert!(vault.unlocked.is_some());

        vault.lock();
        assert!(vault.unlocked.is_none());
        assert!(vault.is_locked());
        assert_eq!(vault.comm_key().unwrap_err(), KeystoreError::Locked);
    }

    #[test]
    fn unlocks_with_the_normal_password() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");

        // Creation returns an unlocked vault; unlock is exercised after a lock.
        assert!(!vault.is_locked());
        assert_eq!(vault.has_duress(), Ok(false));
        assert_eq!(vault.comm_key().expect("comm").secret_bytes().len(), 32);
        assert_eq!(vault.lsk().expect("lsk"), &[0x03; LSK_LEN]);
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS);

        vault.lock();
        assert!(vault.is_locked());
        assert_eq!(vault.comm_key().unwrap_err(), KeystoreError::Locked);
        assert_eq!(vault.lsk().unwrap_err(), KeystoreError::Locked);

        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert!(!vault.is_locked());
        assert_eq!(vault.address().expect("address"), COMM_ADDRESS);
    }

    #[test]
    fn unlocks_a_24_word_mnemonic() {
        let mnemonic = test_mnemonic_24();
        let mut vault =
            Vault::create_with_material(&mnemonic, PASSWORD, &material()).expect("create");

        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        let expected = keys::comm_key(&mnemonic).expect("comm");
        assert_eq!(
            vault.comm_key().expect("comm").secret_bytes(),
            expected.secret_bytes()
        );
    }

    #[test]
    fn wrong_password_never_unlocks() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");

        assert_eq!(
            vault.unlock("definitely not the password"),
            Ok(UnlockOutcome::InvalidPassword)
        );
        assert!(vault.is_locked());
    }

    #[test]
    fn duress_password_reports_duress_and_stays_locked() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");

        vault.lock();
        assert_eq!(vault.has_duress().unwrap_err(), KeystoreError::Locked);
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(vault.has_duress(), Ok(true));
        vault.lock();

        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::Duress));
        assert!(vault.is_locked());
        assert_eq!(
            vault.unlock(PASSWORD).unwrap_err(),
            KeystoreError::Destroyed
        );
    }

    #[test]
    fn rejects_a_duress_password_equal_to_the_normal_one() {
        let mut setup = material();
        setup.duress_password = Some(PASSWORD.to_string());
        assert_eq!(
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &setup).unwrap_err(),
            KeystoreError::DuressSameAsPassword
        );

        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert_eq!(
            vault.enable_duress(PASSWORD, PASSWORD).unwrap_err(),
            KeystoreError::DuressSameAsPassword
        );
    }

    #[test]
    fn enable_duress_requires_the_normal_password() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert_eq!(
            vault
                .enable_duress("wrong password value", DURESS)
                .unwrap_err(),
            KeystoreError::WrongPassword
        );

        let removed = vault
            .enable_duress(PASSWORD, DURESS)
            .expect("enable duress");
        assert!(removed.is_none());
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(vault.has_duress(), Ok(true));
        vault.lock();
        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::Duress));
    }

    #[test]
    fn keystore_bytes_round_trip() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let bytes = vault.to_bytes().expect("to bytes");

        let mut restored = Vault::from_bytes(&bytes).expect("from bytes");
        assert!(restored.is_locked());
        assert_eq!(restored.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
        assert_eq!(restored.address().expect("address"), COMM_ADDRESS);
    }

    #[test]
    fn tampering_with_the_payload_is_detected() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut keystore = vault.keystore;
        keystore.payload.ct[0] ^= 0xff;

        let mut tampered = Vault {
            keystore,
            unlocked: None,
            destroyed: false,
        };
        assert_eq!(
            tampered.unlock(PASSWORD).unwrap_err(),
            KeystoreError::Corrupt
        );
    }

    #[test]
    fn rejects_weak_passwords_and_short_salts() {
        assert_eq!(
            Vault::create_with_material(&test_mnemonic(), "short", &material()).unwrap_err(),
            KeystoreError::WeakPassword
        );

        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        let mut bytes = vault.to_bytes().expect("to bytes");
        let mut decoded: KeystoreFile =
            ciborium::de::from_reader(bytes.as_slice()).expect("decode");
        decoded.kdf.salt.truncate(4);
        bytes.clear();
        ciborium::ser::into_writer(&decoded, &mut bytes).expect("encode");
        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::UnsupportedKdf
        );
    }

    #[test]
    fn change_password_replaces_the_password() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        assert!(
            vault
                .change_password(PASSWORD, "a brand new secret")
                .expect("change")
                .is_none()
        );

        let bytes = vault.to_bytes().expect("bytes");
        let mut restored = Vault::from_bytes(&bytes).expect("parse");
        assert_eq!(
            restored.unlock(PASSWORD),
            Ok(UnlockOutcome::InvalidPassword)
        );
        assert_eq!(
            restored.unlock("a brand new secret"),
            Ok(UnlockOutcome::Unlocked)
        );
        assert_eq!(restored.address().expect("address"), COMM_ADDRESS);
    }

    #[test]
    fn change_password_keeps_the_duress_password() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        vault
            .change_password(PASSWORD, "a brand new secret")
            .expect("change");
        vault.lock();

        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::InvalidPassword));
        assert_eq!(
            vault.unlock("a brand new secret"),
            Ok(UnlockOutcome::Unlocked)
        );
        vault.lock();
        assert_eq!(vault.unlock(DURESS), Ok(UnlockOutcome::Duress));

        let mut other = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        assert_eq!(
            other.change_password(PASSWORD, DURESS).unwrap_err(),
            KeystoreError::DuressSameAsPassword
        );
        assert_eq!(other.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
    }

    #[test]
    fn change_password_rejects_bad_input() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");

        assert_eq!(
            vault
                .change_password("definitely not the password", "a brand new secret")
                .unwrap_err(),
            KeystoreError::WrongPassword
        );
        assert_eq!(
            vault.change_password(PASSWORD, PASSWORD).unwrap_err(),
            KeystoreError::InvalidInput
        );
        assert_eq!(
            vault.change_password(PASSWORD, "short").unwrap_err(),
            KeystoreError::WeakPassword
        );
        assert_eq!(vault.unlock(PASSWORD), Ok(UnlockOutcome::Unlocked));
    }

    #[test]
    fn change_password_clears_the_biometric_wrap() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        vault.keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: "bio-ref".to_string(),
            blob: vec![7u8; 61],
        });

        let removed = vault
            .change_password(PASSWORD, "a brand new secret")
            .expect("change");
        assert_eq!(removed.as_deref(), Some("bio-ref"));
        assert!(vault.keystore.bio.is_none());
        assert_eq!(vault.keystore.wraps.len(), 2);
        for wrap in &vault.keystore.wraps {
            assert_eq!(wrap.ct.len(), MWK_LEN + 16);
            assert_eq!(wrap.nonce.len(), NONCE_LEN);
        }
        assert_eq!(vault.keystore.payload.nonce.len(), NONCE_LEN);
    }

    #[test]
    fn take_biometric_blob_removes_the_wrap() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        vault.keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: "bio-ref".to_string(),
            blob: vec![7u8; 61],
        });

        assert_eq!(vault.take_biometric_blob().as_deref(), Some("bio-ref"));
        assert!(vault.keystore.bio.is_none());
        assert!(vault.take_biometric_blob().is_none());
    }

    fn bio_vault() -> Vault {
        Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create")
    }

    #[test]
    fn biometric_wrap_round_trips_through_the_file() {
        let mut vault = bio_vault();
        vault
            .install_biometric_wrap("keel.mwk.v1", &[9u8; 61])
            .expect("install");

        let bytes = vault.to_bytes().expect("bytes");
        let restored = Vault::from_bytes(&bytes).expect("parse");
        assert!(restored.has_biometric());
        assert_eq!(restored.biometric_ref(), Some("keel.mwk.v1"));
        assert_eq!(restored.biometric_blob(), Some(&[9u8; 61][..]));
        assert!(restored.is_locked());
    }

    #[test]
    fn biometric_unlock_opens_the_same_vault() {
        let mut vault = bio_vault();
        let address = vault.address().expect("address");
        let mwk = vault.export_mwk_for_biometric(PASSWORD).expect("mwk");
        vault
            .install_biometric_wrap("ref", &[9u8; 61])
            .expect("install");
        vault.lock();

        assert_eq!(
            vault.unlock_with_mwk(&mwk[..]).expect("unlock"),
            BiometricUnlockOutcome::Unlocked
        );
        assert_eq!(vault.address().expect("address"), address);
    }

    #[test]
    fn biometric_unlock_rejects_a_foreign_or_short_mwk() {
        let mut vault = bio_vault();
        vault
            .install_biometric_wrap("ref", &[9u8; 61])
            .expect("install");
        vault.lock();

        assert_eq!(
            vault
                .unlock_with_mwk(&[0xAA; MWK_LEN])
                .expect("foreign mwk"),
            BiometricUnlockOutcome::InvalidBiometric
        );
        assert!(vault.is_locked());
        assert_eq!(
            vault.unlock_with_mwk(&[0u8; 3]).expect("short mwk"),
            BiometricUnlockOutcome::InvalidBiometric
        );
        assert!(vault.is_locked());
    }

    #[test]
    fn biometric_unlock_requires_an_enabled_wrap() {
        let mut vault = bio_vault();
        assert_eq!(
            vault.unlock_with_mwk(&[0u8; MWK_LEN]).unwrap_err(),
            KeystoreError::BiometricNotEnabled
        );
    }

    #[test]
    fn biometric_unlock_leaves_the_file_unchanged() {
        let mut vault = bio_vault();
        let mwk = vault.export_mwk_for_biometric(PASSWORD).expect("mwk");
        vault
            .install_biometric_wrap("ref", &[9u8; 61])
            .expect("install");
        let before = vault.to_bytes().expect("bytes");
        vault.lock();

        assert_eq!(
            vault.unlock_with_mwk(&mwk[..]).expect("unlock"),
            BiometricUnlockOutcome::Unlocked
        );
        assert_eq!(vault.to_bytes().expect("bytes"), before);
    }

    #[test]
    fn duress_blocks_biometric_enrollment() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");

        assert_eq!(
            vault.export_mwk_for_biometric(PASSWORD).unwrap_err(),
            KeystoreError::DuressEnabled
        );
        assert_eq!(
            vault.install_biometric_wrap("ref", &[9u8; 61]).unwrap_err(),
            KeystoreError::DuressEnabled
        );
    }

    #[test]
    fn biometric_unlock_refuses_a_duress_payload() {
        let mut vault = Vault::create_with_material(&test_mnemonic(), PASSWORD, &duress_material())
            .expect("create");
        let salt = vault.salt().expect("salt").to_vec();
        let kek = derive_kek(PASSWORD, &salt, &vault.keystore.kdf).expect("kek");
        let (_index, mwk) = vault.open_password_slot_indexed(&kek[..]).expect("mwk");
        // Force the impossible combination the loader must still reject.
        vault.keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: "ref".to_string(),
            blob: vec![9u8; 61],
        });

        assert_eq!(
            vault.unlock_with_mwk(&mwk[..]).expect("unlock"),
            BiometricUnlockOutcome::InvalidBiometric
        );
        assert!(vault.is_locked());
    }

    #[test]
    fn biometric_install_requires_an_unlocked_vault() {
        let vault = bio_vault();
        let bytes = vault.to_bytes().expect("bytes");
        let mut locked = Vault::from_bytes(&bytes).expect("parse");

        assert_eq!(
            locked
                .install_biometric_wrap("ref", &[9u8; 61])
                .unwrap_err(),
            KeystoreError::Locked
        );
        assert_eq!(
            locked.export_mwk_for_biometric(PASSWORD).unwrap_err(),
            KeystoreError::Locked
        );
    }

    #[test]
    fn biometric_wrap_validation_rejects_bad_shapes() {
        let mut vault = bio_vault();
        assert_eq!(
            vault.install_biometric_wrap("", &[9u8; 61]).unwrap_err(),
            KeystoreError::InvalidInput
        );
        assert_eq!(
            vault.install_biometric_wrap("ref", &[]).unwrap_err(),
            KeystoreError::InvalidInput
        );
        assert_eq!(
            vault
                .install_biometric_wrap(&"r".repeat(BIO_REF_MAX + 1), &[9u8; 61])
                .unwrap_err(),
            KeystoreError::InvalidInput
        );
        assert_eq!(
            vault
                .install_biometric_wrap("ref", &[9u8; BIO_BLOB_MAX + 1])
                .unwrap_err(),
            KeystoreError::InvalidInput
        );
        assert_eq!(
            vault
                .install_biometric_wrap("re\nf", &[9u8; 61])
                .unwrap_err(),
            KeystoreError::InvalidInput
        );
    }

    #[test]
    fn biometric_verify_password_reports_wrong_password() {
        let vault = bio_vault();
        assert_eq!(
            vault.verify_password("definitely not it").unwrap_err(),
            KeystoreError::WrongPassword
        );
        assert_eq!(vault.verify_password(PASSWORD), Ok(()));
    }

    #[test]
    fn legacy_bio_without_blob_loads_as_disabled() {
        let vault = bio_vault();
        let mut keystore = vault.keystore;
        keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: "legacy-ref".to_string(),
            blob: Vec::new(),
        });
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");

        let restored = Vault::from_bytes(&bytes).expect("parse");
        assert!(!restored.has_biometric());
        assert!(restored.biometric_ref().is_none());
    }

    #[test]
    fn legacy_bio_without_the_blob_field_loads_as_disabled() {
        let vault = bio_vault();
        let mut keystore = vault.keystore;
        keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: "legacy-ref".to_string(),
            blob: vec![9u8; 61],
        });
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");

        let mut value: ciborium::Value =
            ciborium::de::from_reader(bytes.as_slice()).expect("value");
        if let ciborium::Value::Map(entries) = &mut value {
            for (key, entry) in entries.iter_mut() {
                if matches!(key, ciborium::Value::Text(name) if name == "bio")
                    && let ciborium::Value::Map(bio) = entry
                {
                    bio.retain(
                        |(key, _)| !matches!(key, ciborium::Value::Text(name) if name == "blob"),
                    );
                }
            }
        }
        let mut stripped = Vec::new();
        ciborium::ser::into_writer(&value, &mut stripped).expect("encode");

        let restored = Vault::from_bytes(&stripped).expect("parse");
        assert!(!restored.has_biometric());
    }

    #[test]
    fn oversized_bio_blob_is_corrupt() {
        let vault = bio_vault();
        let mut keystore = vault.keystore;
        keystore.bio = Some(BioWrap {
            alg: BIO_ALG_OS_KEYCHAIN.to_string(),
            blob_ref: "ref".to_string(),
            blob: vec![9u8; BIO_BLOB_MAX + 1],
        });
        let mut bytes = Vec::new();
        ciborium::ser::into_writer(&keystore, &mut bytes).expect("encode");

        assert_eq!(
            Vault::from_bytes(&bytes).unwrap_err(),
            KeystoreError::Corrupt
        );
    }

    #[test]
    fn corrupt_payload_is_not_reported_as_invalid_biometric() {
        let mut vault = bio_vault();
        let mwk = vault.export_mwk_for_biometric(PASSWORD).expect("mwk");
        vault
            .install_biometric_wrap("ref", &[9u8; 61])
            .expect("install");

        // Valid AEAD under the right MWK, invalid CBOR inside.
        let nonce = [0x0Bu8; NONCE_LEN];
        vault.keystore.payload.nonce = nonce.to_vec();
        vault.keystore.payload.ct = seal(
            KEYSTORE_VERSION as u8,
            &mwk[..],
            &nonce,
            b"not cbor",
            AAD_PAYLOAD,
        )
        .expect("seal");
        vault.lock();

        assert_eq!(
            vault.unlock_with_mwk(&mwk[..]).unwrap_err(),
            KeystoreError::Corrupt
        );
        assert!(vault.keystore.bio.is_some());
    }

    #[test]
    fn exports_the_mnemonic_and_wallet_key() {
        let vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");

        let phrase = vault.export_mnemonic(PASSWORD).expect("mnemonic");
        assert_eq!(
            phrase.as_str(),
            test_mnemonic().phrase().expect("phrase").as_str()
        );

        let expected = keys::wallet_key(&test_mnemonic()).expect("wallet");
        let exported = vault.export_wallet_key(PASSWORD).expect("wallet key");
        assert_eq!(
            exported.as_str(),
            hex_encode(expected.secret_bytes()).as_str()
        );

        assert_eq!(
            vault.export_mnemonic("wrong password value").unwrap_err(),
            KeystoreError::WrongPassword
        );
        assert_eq!(
            vault.export_wallet_key("wrong password value").unwrap_err(),
            KeystoreError::WrongPassword
        );
    }

    #[test]
    fn accepts_eight_character_passwords() {
        for password in ["abcdefgh", "abcdefghi"] {
            let mut vault = Vault::create_with_material(&test_mnemonic(), password, &material())
                .expect("create");
            vault.lock();
            assert_eq!(vault.unlock(password), Ok(UnlockOutcome::Unlocked));
        }

        assert_eq!(
            Vault::create_with_material(&test_mnemonic(), "abcdefg", &material()).unwrap_err(),
            KeystoreError::WeakPassword
        );
    }

    #[test]
    fn debug_never_prints_secrets() {
        let mut vault =
            Vault::create_with_material(&test_mnemonic(), PASSWORD, &material()).expect("create");
        vault.unlock(PASSWORD).expect("unlock");
        let output = format!("{vault:?}");
        assert!(output.contains("locked: false"));
        assert!(!output.contains(PASSWORD));
        assert!(!output.contains(&hex::encode(vault.lsk().expect("lsk"))));
        assert!(!output.contains(&hex::encode(vault.comm_key().expect("comm").secret_bytes())));
    }
}
