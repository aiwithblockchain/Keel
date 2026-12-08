//! Keel shared core.

#![forbid(unsafe_code)]

pub mod address;
pub mod error;
pub mod keys;
pub mod keystore;
pub mod mnemonic;

pub use address::{AddressError, DecodedAddress};
pub use error::CoreError;
pub use keys::{DeriveError, KeyPair};
pub use keystore::{BiometricUnlockOutcome, KeystoreError, UnlockOutcome, Vault};
pub use mnemonic::{Mnemonic, MnemonicError, classify_recovery_phrase};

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
