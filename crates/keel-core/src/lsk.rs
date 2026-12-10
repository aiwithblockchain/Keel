//! Local row encryption with the vault's LSK (requirements §2.6.1).
//!
//! Outgoing message text and other local plaintext are stored as
//! XChaCha20-Poly1305 ciphertext with a per-row random 24-byte nonce. The LSK
//! only ever exists inside the unlocked vault.

use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use zeroize::Zeroizing;

pub const NONCE_BYTES: usize = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum LskError {
    Random,
    Crypto,
}

impl fmt::Display for LskError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Random => "secure randomness is unavailable",
            Self::Crypto => "local row encryption failed",
        })
    }
}

impl std::error::Error for LskError {}

/// Encrypts a local row; returns the ciphertext and its nonce.
pub fn seal(lsk: &[u8; 32], plaintext: &[u8]) -> Result<(Vec<u8>, [u8; NONCE_BYTES]), LskError> {
    let mut nonce = [0u8; NONCE_BYTES];
    getrandom::fill(&mut nonce).map_err(|_| LskError::Random)?;
    let ct = seal_with_nonce(lsk, &nonce, plaintext)?;
    Ok((ct, nonce))
}

pub(crate) fn seal_with_nonce(
    lsk: &[u8; 32],
    nonce: &[u8; NONCE_BYTES],
    plaintext: &[u8],
) -> Result<Vec<u8>, LskError> {
    let cipher = XChaCha20Poly1305::new_from_slice(lsk).map_err(|_| LskError::Crypto)?;
    cipher
        .encrypt(XNonce::from_slice(nonce), plaintext)
        .map_err(|_| LskError::Crypto)
}

/// Decrypts a local row; the plaintext is zeroized when dropped.
pub fn open(
    lsk: &[u8; 32],
    nonce: &[u8; NONCE_BYTES],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, LskError> {
    let cipher = XChaCha20Poly1305::new_from_slice(lsk).map_err(|_| LskError::Crypto)?;
    let plaintext = cipher
        .decrypt(XNonce::from_slice(nonce), ciphertext)
        .map_err(|_| LskError::Crypto)?;
    Ok(Zeroizing::new(plaintext))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_rejects_tampering() {
        let lsk = [0x11u8; 32];
        let (ct, nonce) = seal(&lsk, b"hello local row").expect("seal");
        let plaintext = open(&lsk, &nonce, &ct).expect("open");
        assert_eq!(plaintext.as_slice(), b"hello local row");

        let mut tampered = ct.clone();
        tampered[0] ^= 0x01;
        assert_eq!(open(&lsk, &nonce, &tampered).unwrap_err(), LskError::Crypto);

        let wrong = [0x22u8; 32];
        assert_eq!(open(&wrong, &nonce, &ct).unwrap_err(), LskError::Crypto);
    }

    #[test]
    fn nonces_are_random_per_row() {
        let lsk = [0x11u8; 32];
        let (_, first) = seal(&lsk, b"same").expect("seal");
        let (_, second) = seal(&lsk, b"same").expect("seal");
        assert_ne!(first, second);
    }
}
