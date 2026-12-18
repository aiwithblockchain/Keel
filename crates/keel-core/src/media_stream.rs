//! Chunked media encryption (requirements §2.3.5).
//!
//! One random 32-byte content key per attachment object. The ciphertext is a
//! 24-byte random header followed by 1 MiB XChaCha20-Poly1305 chunks. Each
//! chunk nonce is `header[0..16] || chunk_index_be`, and its AAD binds the
//! plaintext length, chunk index, and final flag, so reordering, truncation and
//! splicing fail closed. The header is also included in the uploaded bytes; the
//! inner payload carries the same header so the receiver can verify it.

use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub const KEY_BYTES: usize = 32;
pub const HEADER_BYTES: usize = 24;
pub const TAG_BYTES: usize = 16;
pub const CHUNK_BYTES: usize = 1024 * 1024;

const AAD_LABEL: &[u8] = b"keel/media/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum MediaStreamError {
    Random,
    Crypto,
    InvalidHeader,
    InvalidLength,
    ShaMismatch,
}

impl fmt::Display for MediaStreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Random => "secure randomness is unavailable",
            Self::Crypto => "media encryption failed",
            Self::InvalidHeader => "media header is invalid",
            Self::InvalidLength => "media ciphertext length is invalid",
            Self::ShaMismatch => "media digest mismatch",
        })
    }
}

impl std::error::Error for MediaStreamError {}

/// Output of one encryption run.
pub struct SealedMedia {
    pub key: Zeroizing<[u8; KEY_BYTES]>,
    pub header: [u8; HEADER_BYTES],
    /// Header plus every chunk tag and ciphertext byte.
    pub ciphertext: Vector,
    pub ciphertext_sha256: [u8; 32],
    pub plaintext_sha256: [u8; 32],
    pub chunk_bytes: u32,
    pub chunks: u32,
}

/// Zeroized ciphertext buffer; media bytes are sensitive before/after upload.
pub type Vector = Zeroizing<Vec<u8>>;

impl SealedMedia {
    pub fn plaintext_size(&self) -> u64 {
        self.ciphertext.len() as u64
            - HEADER_BYTES as u64
            - u64::from(self.chunks) * TAG_BYTES as u64
    }
}

impl fmt::Debug for SealedMedia {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SealedMedia")
            .field("key", &"<redacted>")
            .field("header", &"<redacted>")
            .field(
                "ciphertext",
                &format_args!("<{} bytes>", self.ciphertext.len()),
            )
            .field("chunk_bytes", &self.chunk_bytes)
            .field("chunks", &self.chunks)
            .finish()
    }
}

fn random<const N: usize>() -> Result<[u8; N], MediaStreamError> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|_| MediaStreamError::Random)?;
    Ok(bytes)
}

pub fn random_key() -> Result<Zeroizing<[u8; KEY_BYTES]>, MediaStreamError> {
    Ok(Zeroizing::new(random::<KEY_BYTES>()?))
}

fn nonce_for(header: &[u8; HEADER_BYTES], index: u32) -> XNonce {
    let mut nonce = [0u8; HEADER_BYTES];
    nonce[..16].copy_from_slice(&header[..16]);
    nonce[16..].copy_from_slice(&u64::from(index).to_be_bytes());
    *XNonce::from_slice(&nonce)
}

const AAD_LEN: usize = AAD_LABEL.len() + 8 + 8 + 1;

fn aad(plaintext_len: u64, index: u32, final_chunk: bool) -> [u8; AAD_LEN] {
    let mut aad = [0u8; AAD_LEN];
    aad[..AAD_LABEL.len()].copy_from_slice(AAD_LABEL);
    let offset = AAD_LABEL.len();
    aad[offset..offset + 8].copy_from_slice(&plaintext_len.to_be_bytes());
    aad[offset + 8..offset + 16].copy_from_slice(&u64::from(index).to_be_bytes());
    aad[offset + 16] = u8::from(final_chunk);
    aad
}

fn cipher_for(key: &[u8; KEY_BYTES]) -> Result<XChaCha20Poly1305, MediaStreamError> {
    XChaCha20Poly1305::new_from_slice(key).map_err(|_| MediaStreamError::Crypto)
}

/// SHA-256 of a ciphertext buffer, as stored in the inner payload's `sha`.
pub fn ciphertext_sha256(ciphertext: &[u8]) -> [u8; 32] {
    let mut digest = [0u8; 32];
    digest.copy_from_slice(&Sha256::digest(ciphertext));
    digest
}

/// Encrypts plaintext into a header plus chunked ciphertext. `progress`
/// receives (plaintext bytes processed, total plaintext bytes).
pub fn encrypt(
    key: &[u8; KEY_BYTES],
    plaintext: &[u8],
    mut progress: impl FnMut(u64, u64),
) -> Result<SealedMedia, MediaStreamError> {
    let header = random::<HEADER_BYTES>()?;
    let cipher = cipher_for(key)?;
    let plaintext_len = plaintext.len() as u64;
    let chunks = plaintext.len().div_ceil(CHUNK_BYTES).max(1);

    let mut ciphertext: Vector = Zeroizing::new(Vec::with_capacity(
        HEADER_BYTES + plaintext.len() + chunks * TAG_BYTES,
    ));
    ciphertext.extend_from_slice(&header);

    for index in 0..chunks {
        let start = index * CHUNK_BYTES;
        let end = (start + CHUNK_BYTES).min(plaintext.len());
        let final_chunk = index + 1 == chunks;
        let nonce = nonce_for(&header, index as u32);
        let aad = aad(plaintext_len, index as u32, final_chunk);
        let chunk = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: &plaintext[start..end],
                    aad: &aad,
                },
            )
            .map_err(|_| MediaStreamError::Crypto)?;
        ciphertext.extend_from_slice(&chunk);
        let done = ((index + 1) * CHUNK_BYTES).min(plaintext.len()) as u64;
        progress(done, plaintext_len);
    }

    let mut ciphertext_sha256 = [0u8; 32];
    ciphertext_sha256.copy_from_slice(&Sha256::digest(ciphertext.as_slice()));
    let mut plaintext_sha256 = [0u8; 32];
    plaintext_sha256.copy_from_slice(&Sha256::digest(plaintext));

    Ok(SealedMedia {
        key: Zeroizing::new(*key),
        header,
        ciphertext,
        ciphertext_sha256,
        plaintext_sha256,
        chunk_bytes: CHUNK_BYTES as u32,
        chunks: chunks as u32,
    })
}

/// Decrypts a ciphertext produced by [`encrypt`].
///
/// `expected_size` is the inner payload's ciphertext size; `expected_sha256`
/// is the optional plaintext digest from the inner payload. `progress`
/// receives (plaintext bytes processed, total plaintext bytes).
pub fn decrypt(
    key: &[u8; KEY_BYTES],
    header: &[u8],
    ciphertext: &[u8],
    expected_size: Option<u64>,
    expected_sha256: Option<&[u8; 32]>,
    mut progress: impl FnMut(u64, u64),
) -> Result<Zeroizing<Vec<u8>>, MediaStreamError> {
    let header: [u8; HEADER_BYTES] = header
        .try_into()
        .map_err(|_| MediaStreamError::InvalidHeader)?;
    if let Some(expected) = expected_size
        && expected != ciphertext.len() as u64
    {
        return Err(MediaStreamError::InvalidLength);
    }
    if ciphertext.len() < HEADER_BYTES + TAG_BYTES {
        return Err(MediaStreamError::InvalidLength);
    }
    if ciphertext[..HEADER_BYTES] != header {
        return Err(MediaStreamError::InvalidHeader);
    }

    let body = &ciphertext[HEADER_BYTES..];
    let chunks = body.len().div_ceil(CHUNK_BYTES + TAG_BYTES);
    if chunks == 0 || body.len() < chunks * TAG_BYTES {
        return Err(MediaStreamError::InvalidLength);
    }
    let full_chunks = chunks - 1;
    let min_len = full_chunks * (CHUNK_BYTES + TAG_BYTES) + TAG_BYTES;
    if body.len() < min_len {
        return Err(MediaStreamError::InvalidLength);
    }
    let last_len = body.len() - full_chunks * (CHUNK_BYTES + TAG_BYTES);
    if !(TAG_BYTES..=CHUNK_BYTES + TAG_BYTES).contains(&last_len) {
        return Err(MediaStreamError::InvalidLength);
    }
    let plaintext_len = (full_chunks * CHUNK_BYTES + (last_len - TAG_BYTES)) as u64;

    let cipher = cipher_for(key)?;
    let mut plaintext = Zeroizing::new(Vec::with_capacity(plaintext_len as usize));
    for index in 0..chunks {
        let start = index * (CHUNK_BYTES + TAG_BYTES);
        let end = if index + 1 == chunks {
            body.len()
        } else {
            start + CHUNK_BYTES + TAG_BYTES
        };
        let final_chunk = index + 1 == chunks;
        let nonce = nonce_for(&header, index as u32);
        let aad = aad(plaintext_len, index as u32, final_chunk);
        let chunk = cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: &body[start..end],
                    aad: &aad,
                },
            )
            .map_err(|_| MediaStreamError::Crypto)?;
        let chunk = Zeroizing::new(chunk);
        plaintext.extend_from_slice(&chunk);
        let done = ((index + 1) * CHUNK_BYTES).min(plaintext_len as usize) as u64;
        progress(done, plaintext_len);
    }

    if plaintext.len() as u64 != plaintext_len {
        return Err(MediaStreamError::InvalidLength);
    }
    if let Some(expected) = expected_sha256 {
        let digest = Sha256::digest(plaintext.as_slice());
        if digest.as_slice() != expected {
            return Err(MediaStreamError::ShaMismatch);
        }
    }
    Ok(plaintext)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> [u8; KEY_BYTES] {
        [0x42u8; KEY_BYTES]
    }

    #[test]
    fn round_trips_small_and_chunked_payloads() {
        for size in [
            0usize,
            1,
            1024,
            CHUNK_BYTES - 1,
            CHUNK_BYTES,
            CHUNK_BYTES + 7,
        ] {
            let plaintext = vec![0xA5u8; size];
            let sealed = encrypt(&key(), &plaintext, |_, _| {}).expect("encrypt");
            assert_eq!(sealed.plaintext_size(), size as u64);
            let opened = decrypt(
                &key(),
                &sealed.header,
                &sealed.ciphertext,
                Some(sealed.ciphertext.len() as u64),
                Some(&sealed.plaintext_sha256),
                |_, _| {},
            )
            .expect("decrypt");
            assert_eq!(opened.as_slice(), plaintext.as_slice());
        }
    }

    #[test]
    fn ciphertext_is_chunked_with_tags() {
        let sealed = encrypt(&key(), &vec![7u8; CHUNK_BYTES + 3], |_, _| {}).expect("encrypt");
        assert_eq!(sealed.chunks, 2);
        assert_eq!(
            sealed.ciphertext.len(),
            HEADER_BYTES + CHUNK_BYTES + 3 + 2 * TAG_BYTES
        );
    }

    #[test]
    fn rejects_tampering_truncation_and_wrong_key() {
        let plaintext = vec![9u8; CHUNK_BYTES + 10];
        let sealed = encrypt(&key(), &plaintext, |_, _| {}).expect("encrypt");

        let mut tampered = sealed.ciphertext.to_vec();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert_eq!(
            decrypt(&key(), &sealed.header, &tampered, None, None, |_, _| {}).unwrap_err(),
            MediaStreamError::Crypto
        );

        let truncated = &sealed.ciphertext[..sealed.ciphertext.len() - TAG_BYTES - 1];
        assert!(decrypt(&key(), &sealed.header, truncated, None, None, |_, _| {}).is_err());

        assert_eq!(
            decrypt(
                &[0u8; 32],
                &sealed.header,
                &sealed.ciphertext,
                None,
                None,
                |_, _| {}
            )
            .unwrap_err(),
            MediaStreamError::Crypto
        );
    }

    #[test]
    fn rejects_header_substitution_and_size_mismatch() {
        let sealed = encrypt(&key(), b"hello", |_, _| {}).expect("encrypt");
        assert_eq!(
            decrypt(
                &key(),
                &[0u8; HEADER_BYTES],
                &sealed.ciphertext,
                None,
                None,
                |_, _| {}
            )
            .unwrap_err(),
            MediaStreamError::InvalidHeader
        );
        assert_eq!(
            decrypt(
                &key(),
                &sealed.header,
                &sealed.ciphertext,
                Some(sealed.ciphertext.len() as u64 + 1),
                None,
                |_, _| {}
            )
            .unwrap_err(),
            MediaStreamError::InvalidLength
        );
        let mut wrong_sha = sealed.plaintext_sha256;
        wrong_sha[0] ^= 1;
        assert_eq!(
            decrypt(
                &key(),
                &sealed.header,
                &sealed.ciphertext,
                None,
                Some(&wrong_sha),
                |_, _| {}
            )
            .unwrap_err(),
            MediaStreamError::ShaMismatch
        );
    }

    #[test]
    fn reports_plaintext_progress_in_bytes() {
        let mut seen = Vec::new();
        let plaintext = vec![0u8; CHUNK_BYTES + 1];
        let total = plaintext.len() as u64;
        let sealed =
            encrypt(&key(), &plaintext, |done, total| seen.push((done, total))).expect("encrypt");
        assert_eq!(seen, vec![(CHUNK_BYTES as u64, total), (total, total)]);
        assert_eq!(sealed.plaintext_size(), plaintext.len() as u64);
    }

    fn expected_ciphertext_len(plaintext_len: usize) -> usize {
        let chunks = plaintext_len.div_ceil(CHUNK_BYTES).max(1);
        HEADER_BYTES + plaintext_len + chunks * TAG_BYTES
    }

    #[test]
    fn ciphertext_length_matches_overhead_formula_at_chunk_boundaries() {
        for size in [
            0,
            1,
            1024,
            CHUNK_BYTES - 1,
            CHUNK_BYTES,
            CHUNK_BYTES + 1,
            2 * CHUNK_BYTES,
        ] {
            let sealed = encrypt(&key(), &vec![0u8; size], |_, _| {}).expect("encrypt");
            assert_eq!(sealed.chunks, size.div_ceil(CHUNK_BYTES).max(1) as u32);
            assert_eq!(
                sealed.ciphertext.len(),
                expected_ciphertext_len(size),
                "size={size}"
            );
        }
    }

    #[test]
    fn ten_mib_plaintext_has_exact_overhead_and_fits_server_cap() {
        const MAX_PLAINTEXT: usize = 10 * 1024 * 1024;
        const EXPECTED_CIPHERTEXT: usize = 10_485_944;
        const SERVER_CIPHERTEXT_CAP: usize = 10_616_832;

        let plaintext = vec![0u8; MAX_PLAINTEXT];
        let sealed = encrypt(&key(), &plaintext, |_, _| {}).expect("encrypt");

        assert_eq!(sealed.chunks, 10u32);
        assert_eq!(
            sealed.ciphertext.len(),
            expected_ciphertext_len(MAX_PLAINTEXT)
        );
        assert_eq!(sealed.ciphertext.len(), EXPECTED_CIPHERTEXT);
        assert_eq!(EXPECTED_CIPHERTEXT - MAX_PLAINTEXT, 184);
        assert!(sealed.ciphertext.len() <= SERVER_CIPHERTEXT_CAP);
        assert_eq!(SERVER_CIPHERTEXT_CAP - sealed.ciphertext.len(), 130_888);
    }
}
