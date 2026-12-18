//! Keel shared core.

#![forbid(unsafe_code)]

pub mod address;
mod cbor;
pub mod envelope;
pub mod error;
pub mod keys;
pub mod keystore;
pub mod lsk;
pub mod log;
pub mod media_stream;
pub mod mnemonic;
pub mod sign;

pub use address::{AddressError, DecodedAddress};
pub use envelope::{Envelope, EnvelopeError, EnvelopeHeader};
pub use error::CoreError;
pub use keys::{DeriveError, KeyPair};
pub use keystore::{BiometricUnlockOutcome, KeystoreError, UnlockOutcome, Vault};
pub use mnemonic::{Mnemonic, MnemonicError, classify_recovery_phrase};
pub use sign::SignError;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crate_is_wired() {
        assert_eq!(env!("CARGO_PKG_NAME"), "keel-core");
        assert_eq!(CoreError::Locked.to_string(), "locked");
        fn assert_error<T: std::error::Error>() {}
        assert_error::<CoreError>();
        assert_error::<MnemonicError>();
        assert_error::<DeriveError>();
        assert_error::<AddressError>();
        assert_error::<KeystoreError>();
    }
}
