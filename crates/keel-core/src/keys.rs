//! Key derivation for the wallet and communication identities.

use std::fmt;

use bip32::{DerivationPath, XPrv};
use zeroize::{Zeroize, Zeroizing};

use crate::mnemonic::Mnemonic;

/// Wallet key path (MetaMask account 0).
pub const WALLET_PATH: &str = "m/44'/60'/0'/0/0";
/// Communication identity path, coin type `0x4B45454C` ("KEEL").
pub const COMM_PATH: &str = "m/44'/1262830924'/0'/0/0";

/// Errors returned while deriving keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum DeriveError {
    /// The derivation path constant is malformed (should be unreachable).
    InvalidPath,
    /// BIP-32 derivation failed.
    Derivation,
    /// The derived public key could not be encoded.
    KeyEncoding,
}

impl fmt::Display for DeriveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPath => f.write_str("invalid derivation path"),
            Self::Derivation => f.write_str("key derivation failed"),
            Self::KeyEncoding => f.write_str("key encoding failed"),
        }
    }
}

impl std::error::Error for DeriveError {}

/// A secp256k1 private/public key pair.
///
/// The private key is zeroized on drop and never appears in `Debug`.
pub struct KeyPair {
    secret: Zeroizing<[u8; 32]>,
    public: [u8; 33],
}

impl KeyPair {
    /// The 32-byte private key.
    pub fn secret_bytes(&self) -> &[u8; 32] {
        &self.secret
    }

    /// The 33-byte compressed public key.
    pub fn public_key(&self) -> &[u8; 33] {
        &self.public
    }
}

impl fmt::Debug for KeyPair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeyPair")
            .field("secret", &"<redacted>")
            .field("public", &format_args!("<{} bytes>", self.public.len()))
            .finish()
    }
}

#[cfg(test)]
impl KeyPair {
    /// Builds a pair from raw key material; only fixed-vector tests need this.
    pub(crate) fn from_secret_bytes(secret: [u8; 32]) -> Result<Self, DeriveError> {
        use k256::elliptic_curve::sec1::ToEncodedPoint;

        let key = k256::SecretKey::from_slice(&secret).map_err(|_| DeriveError::Derivation)?;
        let point = key.public_key().to_encoded_point(true);
        let mut public = [0u8; 33];
        public.copy_from_slice(point.as_bytes());
        Ok(Self {
            secret: Zeroizing::new(secret),
            public,
        })
    }
}

/// Derives the wallet key at [`WALLET_PATH`].
pub fn wallet_key(mnemonic: &Mnemonic) -> Result<KeyPair, DeriveError> {
    derive_key(mnemonic, WALLET_PATH)
}

/// Derives the communication identity key at [`COMM_PATH`].
pub fn comm_key(mnemonic: &Mnemonic) -> Result<KeyPair, DeriveError> {
    derive_key(mnemonic, COMM_PATH)
}

/// Derives a secp256k1 key from the mnemonic seed at `path`.
///
/// The wallet key should only be derived when the user is about to use it;
/// unlocking the vault derives the communication key alone.
pub(crate) fn derive_key(mnemonic: &Mnemonic, path: &str) -> Result<KeyPair, DeriveError> {
    let path: DerivationPath = path.parse().map_err(|_| DeriveError::InvalidPath)?;
    let seed = mnemonic.to_seed().map_err(|_| DeriveError::Derivation)?;
    let extended = XPrv::derive_from_path(&seed[..], &path).map_err(|_| DeriveError::Derivation)?;

    let mut raw = extended.private_key().to_bytes();
    let secret = Zeroizing::new(<[u8; 32]>::from(raw));
    raw.as_mut_slice().zeroize();
    let encoded = extended.public_key().public_key().to_encoded_point(true);

    let mut public = [0u8; 33];
    let bytes = encoded.as_bytes();
    if bytes.len() != public.len() {
        return Err(DeriveError::KeyEncoding);
    }
    public.copy_from_slice(bytes);

    Ok(KeyPair { secret, public })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_mnemonic() -> Mnemonic {
        Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic")
    }

    #[test]
    fn derives_stable_keys_for_the_zero_entropy_vector() {
        let mnemonic = test_mnemonic();

        let wallet = wallet_key(&mnemonic).expect("wallet");
        let comm = comm_key(&mnemonic).expect("comm");

        assert!(matches!(wallet.public_key()[0], 0x02 | 0x03));
        assert!(matches!(comm.public_key()[0], 0x02 | 0x03));
        assert_ne!(wallet.public_key(), comm.public_key());
        assert_ne!(wallet.secret_bytes(), comm.secret_bytes());
        assert_eq!(wallet.secret_bytes().len(), 32);
        assert_eq!(wallet.public_key().len(), 33);
    }

    #[test]
    fn derivation_is_deterministic() {
        let mnemonic = test_mnemonic();
        let first = comm_key(&mnemonic).expect("first");
        let second = comm_key(&mnemonic).expect("second");
        assert_eq!(first.secret_bytes(), second.secret_bytes());
        assert_eq!(first.public_key(), second.public_key());
    }

    #[test]
    fn debug_never_prints_the_private_key() {
        let key = comm_key(&test_mnemonic()).expect("comm");
        let output = format!("{key:?}");
        assert!(output.contains("<redacted>"));
        assert!(!output.contains(&hex::encode(key.secret_bytes())));
    }

    #[test]
    fn matches_independent_reference_vectors() {
        let mnemonic = test_mnemonic();

        let wallet = wallet_key(&mnemonic).expect("wallet");
        assert_eq!(
            hex::encode(wallet.secret_bytes()),
            "1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727"
        );
        assert_eq!(
            hex::encode(wallet.public_key()),
            "0237b0bb7a8288d38ed49a524b5dc98cff3eb5ca824c9f9dc0dfdb3d9cd600f299"
        );

        let comm = comm_key(&mnemonic).expect("comm");
        assert_eq!(
            hex::encode(comm.secret_bytes()),
            "ad6e0befd789a3b0d9efdaeb2943350fe3d41335ee7e44e792eef8a486bf8039"
        );
        assert_eq!(
            hex::encode(comm.public_key()),
            "03ce60d8ad2a224a07bb6a976ce3e376f887ddc1ed19ff271f59a244c04312e058"
        );
        assert_eq!(
            crate::address::of_key(&comm).expect("address"),
            "keel1qypuucxc454zyjs8hd4fwm8rudm03p7ac8k3nle8rav6y3xqgvfwqkqlf6v2z"
        );
    }

    #[test]
    fn matches_the_24_word_reference_vector() {
        let entropy = [0x22u8; 32];
        let mnemonic = Mnemonic::from_entropy(&entropy).expect("mnemonic");
        assert_eq!(mnemonic.word_count(), 24);

        let wallet = wallet_key(&mnemonic).expect("wallet");
        assert_eq!(
            hex::encode(wallet.secret_bytes()),
            "c0eb8673a7a7c4aa49b76acb6354f54d9cff349339aadd70e6776ce031d1c2c1"
        );
        assert_eq!(
            hex::encode(wallet.public_key()),
            "0309cdd36e95fb1ff13e56ea4723484a00aede5a4a8e165a054586c63028e384cd"
        );

        let comm = comm_key(&mnemonic).expect("comm");
        assert_eq!(
            hex::encode(comm.secret_bytes()),
            "3e37a97456df482189d5f20c78f30a49c9817365c634e266a819d1e07947b82e"
        );
    }
}
