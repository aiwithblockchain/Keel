//! BIP-39 mnemonic handling.
//!
//! The core only keeps the BIP-39 entropy. Mnemonic words are materialized on
//! demand for display or export and are never part of a long-lived struct.

use std::fmt;

use bip39::{Language, Mnemonic as Bip39Mnemonic};
use keel_contracts::vault::MnemonicValidationReason;
use zeroize::Zeroizing;

/// Entropy length for the only word count the core generates (12 words).
pub const GENERATED_ENTROPY_LEN: usize = 16;

const ALLOWED_WORD_COUNTS: [usize; 5] = [12, 15, 18, 21, 24];

/// Errors returned while generating, parsing, or rendering a mnemonic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum MnemonicError {
    /// Word count is not 12, 15, 18, 21, or 24.
    InvalidWordCount(usize),
    /// A word is not in the English BIP-39 wordlist.
    UnknownWord,
    /// The BIP-39 checksum does not match the entropy.
    InvalidChecksum,
    /// Entropy is not 128-256 bits in 32-bit steps.
    InvalidEntropy,
    /// The operating system random source failed.
    RandomUnavailable,
}

impl fmt::Display for MnemonicError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidWordCount(count) => write!(f, "invalid word count: {count}"),
            Self::UnknownWord => f.write_str("unknown mnemonic word"),
            Self::InvalidChecksum => f.write_str("invalid mnemonic checksum"),
            Self::InvalidEntropy => f.write_str("invalid mnemonic entropy"),
            Self::RandomUnavailable => f.write_str("random source unavailable"),
        }
    }
}

impl std::error::Error for MnemonicError {}

/// A validated mnemonic that only retains its entropy.
pub struct Mnemonic {
    entropy: Zeroizing<Vec<u8>>,
}

impl Mnemonic {
    /// Generates a new 12-word English mnemonic from 16 bytes of entropy.
    pub fn generate() -> Result<Self, MnemonicError> {
        let mut entropy = [0u8; GENERATED_ENTROPY_LEN];
        getrandom::fill(&mut entropy).map_err(|_| MnemonicError::RandomUnavailable)?;
        let result = Self::from_entropy(&entropy);
        zeroize::Zeroize::zeroize(&mut entropy);
        result
    }

    /// Builds a mnemonic from raw entropy, validating its length.
    pub fn from_entropy(entropy: &[u8]) -> Result<Self, MnemonicError> {
        if !is_valid_entropy_len(entropy.len()) {
            return Err(MnemonicError::InvalidEntropy);
        }
        Bip39Mnemonic::from_entropy_in(Language::English, entropy)
            .map_err(|_| MnemonicError::InvalidEntropy)?;
        Ok(Self {
            entropy: Zeroizing::new(entropy.to_vec()),
        })
    }

    /// Parses and validates an English mnemonic.
    ///
    /// Surrounding whitespace, repeated whitespace, full-width spaces, and
    /// full-width ASCII letters are normalized before validation; letters are
    /// lowercased, so mixed-case input is accepted. Non-English words are
    /// rejected by the wordlist check. The normalized sentence is zeroized on
    /// drop.
    pub fn parse(input: &str) -> Result<Self, MnemonicError> {
        let normalized = normalize(input);
        if normalized.is_empty() {
            return Err(MnemonicError::InvalidWordCount(0));
        }

        let word_count = normalized.split(' ').count();
        if !ALLOWED_WORD_COUNTS.contains(&word_count) {
            return Err(MnemonicError::InvalidWordCount(word_count));
        }

        let mnemonic = Bip39Mnemonic::parse_in_normalized(Language::English, normalized.as_str())
            .map_err(map_parse_error)?;
        let entropy = Zeroizing::new(mnemonic.to_entropy());
        if !is_valid_entropy_len(entropy.len()) {
            return Err(MnemonicError::InvalidEntropy);
        }
        Ok(Self { entropy })
    }

    /// Returns the BIP-39 entropy.
    pub fn entropy(&self) -> &[u8] {
        self.entropy.as_slice()
    }

    /// Takes the entropy out of this value.
    pub fn into_entropy(self) -> Zeroizing<Vec<u8>> {
        self.entropy
    }

    /// Number of words this mnemonic renders to.
    pub fn word_count(&self) -> usize {
        self.entropy.len() * 3 / 4
    }

    /// Renders the mnemonic words.
    ///
    /// Callers must not log the result and must drop it as soon as it has been
    /// handed to the UI.
    pub fn phrase(&self) -> Result<Zeroizing<String>, MnemonicError> {
        let mnemonic = Bip39Mnemonic::from_entropy_in(Language::English, self.entropy.as_slice())
            .map_err(|_| MnemonicError::InvalidEntropy)?;
        Ok(Zeroizing::new(mnemonic.to_string()))
    }

    /// Derives the BIP-39 seed with an empty passphrase.
    ///
    /// BIP-39 defines the seed as PBKDF2-HMAC-SHA512 over the UTF-8 NFKD
    /// mnemonic sentence, not over the raw entropy.
    pub fn to_seed(&self) -> Result<Zeroizing<[u8; 64]>, MnemonicError> {
        let phrase = self.phrase()?;
        let mnemonic = Bip39Mnemonic::parse_in_normalized(Language::English, phrase.as_str())
            .map_err(map_parse_error)?;
        Ok(Zeroizing::new(mnemonic.to_seed_normalized("")))
    }
}

impl fmt::Debug for Mnemonic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Mnemonic")
            .field(
                "words",
                &format_args!("<redacted; {} words>", self.word_count()),
            )
            .finish()
    }
}

/// Classifies a recovery phrase typed on the import screen.
///
/// Words are trimmed, ASCII-lowercased, and joined with single spaces into one
/// zeroizing buffer. User mistakes become a reason; `Err` is the parse error
/// passed through unchanged, which on this path can only be an internal
/// failure and is the caller's to map to an internal error code.
pub fn classify_recovery_phrase(
    words: &[String],
) -> Result<MnemonicValidationReason, MnemonicError> {
    let mut phrase = Zeroizing::new(String::new());
    for (index, word) in words.iter().enumerate() {
        if index > 0 {
            phrase.push(' ');
        }
        phrase.extend(word.trim().chars().map(|c| c.to_ascii_lowercase()));
    }
    match Mnemonic::parse(&phrase) {
        Ok(_) => Ok(MnemonicValidationReason::Ok),
        Err(MnemonicError::InvalidWordCount(_)) => Ok(MnemonicValidationReason::WordCount),
        Err(MnemonicError::UnknownWord) => Ok(MnemonicValidationReason::WordList),
        Err(MnemonicError::InvalidChecksum) => Ok(MnemonicValidationReason::Checksum),
        Err(error) => Err(error),
    }
}

fn is_valid_entropy_len(len: usize) -> bool {
    (16..=32).contains(&len) && len.is_multiple_of(4)
}

fn map_parse_error(error: bip39::Error) -> MnemonicError {
    match error {
        bip39::Error::BadWordCount(count) => MnemonicError::InvalidWordCount(count),
        bip39::Error::UnknownWord(_) | bip39::Error::AmbiguousLanguages(_) => {
            MnemonicError::UnknownWord
        }
        bip39::Error::InvalidChecksum => MnemonicError::InvalidChecksum,
        bip39::Error::BadEntropyBitCount(_) => MnemonicError::InvalidEntropy,
    }
}

/// Normalizes separators, full-width ASCII, and case in place.
///
/// The result is a single zeroizing buffer; no intermediate word strings are
/// allocated.
fn normalize(input: &str) -> Zeroizing<String> {
    let mut normalized = Zeroizing::new(String::with_capacity(input.len()));
    for character in input.chars() {
        let mapped = match character {
            '\u{3000}' => ' ',
            '\u{FF01}'..='\u{FF5E}' => {
                char::from_u32(u32::from(character) - 0xFEE0).unwrap_or(character)
            }
            other => other,
        };
        if mapped.is_whitespace() {
            if !normalized.is_empty() && !normalized.ends_with(' ') {
                normalized.push(' ');
            }
        } else {
            normalized.push(mapped.to_ascii_lowercase());
        }
    }
    if normalized.ends_with(' ') {
        normalized.pop();
    }
    normalized
}

#[cfg(test)]
mod tests {
    use super::*;

    const ZERO_ENTROPY: [u8; 16] = [0u8; 16];
    const ABANDON_ABOUT: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    #[test]
    fn generates_twelve_words_from_sixteen_bytes() {
        let mnemonic = Mnemonic::generate().expect("generate");
        assert_eq!(mnemonic.entropy().len(), GENERATED_ENTROPY_LEN);
        assert_eq!(mnemonic.word_count(), 12);

        let phrase = mnemonic.phrase().expect("phrase");
        assert_eq!(phrase.split(' ').count(), 12);

        let reparsed = Mnemonic::parse(&phrase).expect("parse");
        assert_eq!(reparsed.entropy(), mnemonic.entropy());
    }

    #[test]
    fn matches_the_bip39_zero_entropy_vector() {
        let mnemonic = Mnemonic::from_entropy(&ZERO_ENTROPY).expect("from entropy");
        assert_eq!(mnemonic.phrase().expect("phrase").as_str(), ABANDON_ABOUT);

        let parsed = Mnemonic::parse(ABANDON_ABOUT).expect("parse");
        assert_eq!(parsed.entropy(), ZERO_ENTROPY.as_slice());
    }

    #[test]
    fn imports_every_supported_word_count() {
        for entropy_len in [16usize, 20, 24, 28, 32] {
            let entropy = vec![0x11u8; entropy_len];
            let mnemonic = Mnemonic::from_entropy(&entropy).expect("from entropy");
            assert_eq!(mnemonic.word_count(), entropy_len * 3 / 4);

            let phrase = mnemonic.phrase().expect("phrase");
            assert_eq!(phrase.split(' ').count(), entropy_len * 3 / 4);

            let parsed = Mnemonic::parse(&phrase).expect("parse");
            assert_eq!(parsed.entropy(), entropy.as_slice());
        }
    }

    #[test]
    fn matches_the_24_word_reference_phrase() {
        let mnemonic = Mnemonic::from_entropy(&[0x22u8; 32]).expect("from entropy");
        assert_eq!(
            mnemonic.phrase().expect("phrase").as_str(),
            "captain baby mass dust captain baby mass dust captain baby mass dust captain baby mass dust captain baby mass dust captain baby mass fault"
        );
    }

    #[test]
    fn derives_the_seed_from_the_mnemonic_sentence() {
        let mnemonic = Mnemonic::from_entropy(&ZERO_ENTROPY).expect("from entropy");
        let seed = mnemonic.to_seed().expect("seed");
        assert_eq!(
            hex::encode(&seed[..]),
            "5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4"
        );
    }

    #[test]
    fn normalizes_whitespace_case_and_full_width_characters() {
        let messy = format!("\u{3000}  {}  ", ABANDON_ABOUT.to_uppercase());
        let parsed = Mnemonic::parse(&messy).expect("parse");
        assert_eq!(parsed.entropy(), ZERO_ENTROPY.as_slice());

        let full_width = "ａｂａｎｄｏｎ abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
        let parsed = Mnemonic::parse(full_width).expect("parse full width");
        assert_eq!(parsed.entropy(), ZERO_ENTROPY.as_slice());
    }

    #[test]
    fn rejects_bad_checksum_word_count_and_unknown_words() {
        let bad_checksum = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon";
        assert_eq!(
            Mnemonic::parse(bad_checksum).unwrap_err(),
            MnemonicError::InvalidChecksum
        );

        assert_eq!(
            Mnemonic::parse("abandon abandon abandon").unwrap_err(),
            MnemonicError::InvalidWordCount(3)
        );

        let unknown = "zzzz abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
        assert_eq!(
            Mnemonic::parse(unknown).unwrap_err(),
            MnemonicError::UnknownWord
        );
    }

    #[test]
    fn classifies_recovery_phrases_for_the_import_screen() {
        let words = |phrase: &str| phrase.split(' ').map(str::to_owned).collect::<Vec<_>>();

        assert_eq!(
            classify_recovery_phrase(&words(ABANDON_ABOUT)),
            Ok(MnemonicValidationReason::Ok)
        );

        let mut mixed = words(ABANDON_ABOUT);
        mixed[0] = "  ABANDON ".to_string();
        mixed[11] = "\tAbout\t".to_string();
        assert_eq!(
            classify_recovery_phrase(&mixed),
            Ok(MnemonicValidationReason::Ok)
        );

        assert_eq!(
            classify_recovery_phrase(&words("abandon abandon abandon")),
            Ok(MnemonicValidationReason::WordCount)
        );

        let mut unknown = words(ABANDON_ABOUT);
        unknown[0] = "zzzz".to_string();
        assert_eq!(
            classify_recovery_phrase(&unknown),
            Ok(MnemonicValidationReason::WordList)
        );

        let mut bad_checksum = words(ABANDON_ABOUT);
        bad_checksum[11] = "abandon".to_string();
        assert_eq!(
            classify_recovery_phrase(&bad_checksum),
            Ok(MnemonicValidationReason::Checksum)
        );
    }

    #[test]
    fn debug_never_prints_words() {
        let mnemonic = Mnemonic::from_entropy(&ZERO_ENTROPY).expect("from entropy");
        let output = format!("{mnemonic:?}");
        assert!(output.contains("<redacted"));
        assert!(!output.contains("abandon"));
        assert!(!output.contains("about"));
    }
}
