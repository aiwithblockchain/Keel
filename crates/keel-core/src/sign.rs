//! Login and account-deletion signatures (contract §1 and §2.11.3).
//!
//! Both signing bytes are `UTF8(domain) || 0x00 || canonical CBOR` with
//! domain-separated payloads (`keel/auth/v1` for login, `keel/account/v1`
//! for deletion), SHA-256 prehashed and signed ECDSA over secp256k1 with a
//! low-S 64-byte compact `r || s` signature. The server is the authority on
//! verification; the `verify_*` helpers exist for local tests and self-checks
//! only.

use ciborium::value::Value;
use k256::ecdsa::signature::hazmat::{PrehashSigner, PrehashVerifier};
use k256::ecdsa::{Signature, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};

use crate::cbor;
use crate::keys::KeyPair;

pub const LOGIN_DOMAIN: &[u8] = b"keel/auth/v1";
/// Account-deletion signature domain (contract §2.11.3, G3).
pub const ACCOUNT_DOMAIN: &[u8] = b"keel/account/v1";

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

/// The exact bytes the account-deletion signature covers: the same
/// domain/`0x00` framing as login, over `{act:"delete", pk, ch, nonce}`.
pub fn account_delete_signing_bytes(
    public_key: &[u8; 33],
    challenge: &[u8],
    nonce: &[u8],
) -> Vec<u8> {
    let payload = cbor::canonical_map(vec![
        ("act", Value::Text("delete".to_owned())),
        ("pk", Value::Bytes(public_key.to_vec())),
        ("ch", Value::Bytes(challenge.to_vec())),
        ("nonce", Value::Bytes(nonce.to_vec())),
    ]);
    let mut bytes = Vec::with_capacity(ACCOUNT_DOMAIN.len() + 1 + payload.len());
    bytes.extend_from_slice(ACCOUNT_DOMAIN);
    bytes.push(0x00);
    bytes.extend_from_slice(&payload);
    bytes
}

/// Signs the account-deletion payload; returns the low-S 64-byte `r || s`.
pub fn sign_account_delete(
    key: &KeyPair,
    challenge: &[u8],
    nonce: &[u8],
) -> Result<[u8; 64], SignError> {
    let signing_key =
        SigningKey::from_slice(key.secret_bytes()).map_err(|_| SignError::InvalidKey)?;
    let digest = Sha256::digest(account_delete_signing_bytes(
        key.public_key(),
        challenge,
        nonce,
    ));
    let signature: Signature = signing_key
        .sign_prehash(digest.as_slice())
        .map_err(|_| SignError::Sign)?;
    let signature = signature.normalize_s().unwrap_or(signature);
    let mut out = [0u8; 64];
    out.copy_from_slice(&signature.to_bytes());
    Ok(out)
}

/// Verifies an account-deletion signature locally. Not part of the protocol
/// path; tests and self-checks only.
pub fn verify_account_delete(
    public_key: &[u8; 33],
    challenge: &[u8],
    nonce: &[u8],
    signature: &[u8; 64],
) -> bool {
    let Ok(verifying_key) = VerifyingKey::from_sec1_bytes(public_key) else {
        return false;
    };
    let Ok(signature) = Signature::from_slice(signature) else {
        return false;
    };
    let digest = Sha256::digest(account_delete_signing_bytes(public_key, challenge, nonce));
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

    #[test]
    fn account_delete_bytes_use_the_account_domain_and_canonical_order() {
        let public_key = [0x02; 33];
        let challenge = [0xAB; 32];
        let nonce = [0x11; 16];
        let bytes = account_delete_signing_bytes(&public_key, &challenge, &nonce);
        assert_eq!(&bytes[..ACCOUNT_DOMAIN.len()], ACCOUNT_DOMAIN);
        assert_eq!(bytes[ACCOUNT_DOMAIN.len()], 0x00);
        assert_eq!(bytes[ACCOUNT_DOMAIN.len() + 1], 0xa4);

        // Canonical key order is ch, pk, act, nonce (encoded-byte sorting).
        let mut expected = vec![0xa4, 0x62, b'c', b'h', 0x58, 0x20];
        expected.extend_from_slice(&challenge);
        expected.extend_from_slice(&[0x62, b'p', b'k', 0x58, 0x21]);
        expected.extend_from_slice(&public_key);
        expected.extend_from_slice(&[
            0x63, b'a', b'c', b't', 0x66, b'd', b'e', b'l', b'e', b't', b'e', 0x65, b'n', b'o',
            b'n', b'c', b'e', 0x50,
        ]);
        expected.extend_from_slice(&nonce);
        assert_eq!(&bytes[ACCOUNT_DOMAIN.len() + 1..], expected.as_slice());
    }

    #[test]
    fn account_delete_signature_round_trips_and_rejects_tampering() {
        let key = key();
        let challenge = [0x5Au8; 32];
        let nonce = [0x77u8; 16];
        let signature = sign_account_delete(&key, &challenge, &nonce).expect("sign");
        assert!(verify_account_delete(
            key.public_key(),
            &challenge,
            &nonce,
            &signature
        ));

        let mut wrong_nonce = nonce;
        wrong_nonce[0] ^= 0x01;
        assert!(!verify_account_delete(
            key.public_key(),
            &challenge,
            &wrong_nonce,
            &signature
        ));
        let mut wrong_challenge = challenge;
        wrong_challenge[0] ^= 0x01;
        assert!(!verify_account_delete(
            key.public_key(),
            &wrong_challenge,
            &nonce,
            &signature
        ));
    }
}
