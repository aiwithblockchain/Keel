//! Login signature (contract §1, `keel/auth/v1`).
//!
//! The signing bytes are `UTF8("keel/auth/v1") || 0x00 || canonical CBOR
//! {act:"login", pk, ch, iat}`, SHA-256 prehashed and signed ECDSA over
//! secp256k1 with a low-S 64-byte compact `r || s` signature. The server is
//! the authority on verification; [`verify_login`] exists for local tests and
//! self-checks only.

use ciborium::value::Value;
use k256::ecdsa::signature::hazmat::{PrehashSigner, PrehashVerifier};
use k256::ecdsa::{Signature, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};

use crate::cbor;
use crate::keys::KeyPair;

pub const LOGIN_DOMAIN: &[u8] = b"keel/auth/v1";

/// The exact bytes the login signature covers.
pub fn login_signing_bytes(public_key: &[u8; 33], challenge: &[u8], iat: u64) -> Vec<u8> {
    let payload = cbor::canonical_map(vec![
        ("act", Value::Text("login".to_owned())),
        ("pk", Value::Bytes(public_key.to_vec())),
        ("ch", Value::Bytes(challenge.to_vec())),
        ("iat", Value::from(iat)),
    ]);
    let mut bytes = Vec::with_capacity(LOGIN_DOMAIN.len() + 1 + payload.len());
    bytes.extend_from_slice(LOGIN_DOMAIN);
    bytes.push(0x00);
    bytes.extend_from_slice(&payload);
    bytes
}

/// Signs the login payload with `key`; returns the low-S 64-byte `r || s`.
pub fn sign_login(key: &KeyPair, challenge: &[u8], iat: u64) -> Result<[u8; 64], SignError> {
    let signing_key =
        SigningKey::from_slice(key.secret_bytes()).map_err(|_| SignError::InvalidKey)?;
    let digest = Sha256::digest(login_signing_bytes(key.public_key(), challenge, iat));
    let signature: Signature = signing_key
        .sign_prehash(digest.as_slice())
        .map_err(|_| SignError::Sign)?;
    let signature = signature.normalize_s().unwrap_or(signature);
    let mut out = [0u8; 64];
    out.copy_from_slice(&signature.to_bytes());
    Ok(out)
}

/// Verifies a login signature locally. Not part of the protocol path.
pub fn verify_login(
    public_key: &[u8; 33],
    challenge: &[u8],
    iat: u64,
    signature: &[u8; 64],
) -> bool {
    let Ok(verifying_key) = VerifyingKey::from_sec1_bytes(public_key) else {
        return false;
    };
    let Ok(signature) = Signature::from_slice(signature) else {
        return false;
    };
    let digest = Sha256::digest(login_signing_bytes(public_key, challenge, iat));
    verifying_key
        .verify_prehash(digest.as_slice(), &signature)
        .is_ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum SignError {
    InvalidKey,
    Sign,
}

impl std::fmt::Display for SignError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidKey => "key cannot sign",
            Self::Sign => "signature generation failed",
        })
    }
}

impl std::error::Error for SignError {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::comm_key;
    use crate::mnemonic::Mnemonic;

    fn key() -> KeyPair {
        let mnemonic = Mnemonic::from_entropy(&[0u8; 16]).expect("mnemonic");
        comm_key(&mnemonic).expect("comm")
    }

    #[test]
    fn signing_bytes_start_with_the_domain_and_separator() {
        let bytes = login_signing_bytes(&[0x02; 33], &[0xAB; 32], 1_700_000_000_000);
        assert_eq!(&bytes[..LOGIN_DOMAIN.len()], LOGIN_DOMAIN);
        assert_eq!(bytes[LOGIN_DOMAIN.len()], 0x00);
        assert_eq!(bytes[LOGIN_DOMAIN.len() + 1], 0xa4);
    }

    #[test]
    fn sign_and_verify_round_trip() {
        let key = key();
        let challenge = [0x5Au8; 32];
        let iat = 1_700_000_000_000;
        let signature = sign_login(&key, &challenge, iat).expect("sign");
        assert!(verify_login(key.public_key(), &challenge, iat, &signature));
    }

    #[test]
    fn verification_rejects_tampering() {
        let key = key();
        let challenge = [0x5Au8; 32];
        let iat = 1_700_000_000_000;
        let signature = sign_login(&key, &challenge, iat).expect("sign");

        assert!(!verify_login(
            key.public_key(),
            &challenge,
            iat + 1,
            &signature
        ));
        let mut wrong = challenge;
        wrong[0] ^= 0x01;
        assert!(!verify_login(key.public_key(), &wrong, iat, &signature));

        let other = {
            let mnemonic = Mnemonic::from_entropy(&[0x11u8; 16]).expect("mnemonic");
            comm_key(&mnemonic).expect("comm")
        };
        assert!(!verify_login(
            other.public_key(),
            &challenge,
            iat,
            &signature
        ));
    }

    #[test]
    fn signatures_are_low_s() {
        let key = key();
        let challenge = [0x5Au8; 32];
        let signature = sign_login(&key, &challenge, 1).expect("sign");
        let parsed = Signature::from_slice(&signature).expect("signature");
        assert!(parsed.normalize_s().is_none());
    }
}
