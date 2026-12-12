//! Chat address encoding.
//!
//! An address carries the version byte and the full 33-byte compressed
//! secp256k1 public key, encoded with bech32m.

use std::fmt;

use bech32::primitives::decode::{
    CharError, CheckedHrpstring, CheckedHrpstringError, ChecksumError, UncheckedHrpstring,
    UncheckedHrpstringError,
};
use bech32::{Bech32m, Hrp};

use crate::keys::KeyPair;

/// Human-readable part for mainnet addresses.
pub const HRP: &str = "kl";
/// Version byte for a secp256k1 compressed public key.
pub const VERSION_SECP256K1: u8 = 0x01;
/// Version byte and compressed key.
pub const ADDRESS_BYTES: usize = 34;

/// Errors returned while encoding or decoding an address.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum AddressError {
    /// The input is empty or only whitespace.
    Empty,
    /// No `1` separator between the HRP and the data.
    MissingSeparator,
    /// A character is not in the bech32 alphabet.
    InvalidCharacter { position: usize, character: char },
    /// Uppercase and lowercase characters are mixed.
    MixedCase { position: usize },
    /// The checksum does not match the data. `position` is the first character
    /// of the recomputed checksum that differs from the input; an error in the
    /// data part necessarily surfaces at the checksum, not at the corrupted
    /// character.
    ChecksumMismatch { position: usize },
    /// The data part has the wrong length.
    InvalidLength,
    /// The HRP is not valid.
    InvalidHrp,
    /// The address belongs to a different network.
    WrongHrp { found: String },
    /// The address version is not understood by this build.
    UnknownVersion { version: u8 },
    /// The payload is not a valid compressed secp256k1 public key.
    InvalidPublicKey,
    /// The data part is not canonically padded.
    NonCanonical,
    /// Encoding failed.
    Encoding,
}

impl fmt::Display for AddressError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("empty address"),
            Self::MissingSeparator => f.write_str("missing address separator"),
            Self::InvalidCharacter { position, .. } => {
                write!(f, "invalid address character at position {position}")
            }
            Self::MixedCase { position } => {
                write!(f, "mixed-case address at position {position}")
            }
            Self::ChecksumMismatch { position } => {
                write!(f, "address checksum mismatch at position {position}")
            }
            Self::InvalidLength => f.write_str("invalid address length"),
            Self::InvalidHrp => f.write_str("invalid address prefix"),
            Self::WrongHrp { found } => write!(f, "address is for network {found}"),
            Self::UnknownVersion { version } => {
                write!(f, "unsupported address version {version}")
            }
            Self::InvalidPublicKey => f.write_str("invalid address public key"),
            Self::NonCanonical => f.write_str("non-canonical address encoding"),
            Self::Encoding => f.write_str("address encoding failed"),
        }
    }
}

impl std::error::Error for AddressError {}

/// The decoded contents of a chat address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedAddress {
    pub version: u8,
    pub public_key: [u8; 33],
}

/// Encodes a compressed secp256k1 public key as a mainnet chat address.
pub fn encode(public_key: &[u8; 33]) -> Result<String, AddressError> {
    k256::PublicKey::from_sec1_bytes(public_key).map_err(|_| AddressError::InvalidPublicKey)?;

    let mut data = [0u8; ADDRESS_BYTES];
    data[0] = VERSION_SECP256K1;
    data[1..].copy_from_slice(public_key);

    let hrp = Hrp::parse(HRP).map_err(|_| AddressError::InvalidHrp)?;
    bech32::encode_lower::<Bech32m>(hrp, &data).map_err(|_| AddressError::Encoding)
}

/// Encodes the communication key of `key` as a chat address.
pub fn of_key(key: &KeyPair) -> Result<String, AddressError> {
    encode(key.public_key())
}

/// Decodes and validates a chat address.
///
/// Surrounding whitespace is ignored. All-uppercase input is accepted; mixed
/// case is rejected with the position of the first case break.
pub fn decode(address: &str) -> Result<DecodedAddress, AddressError> {
    let trimmed = address.trim();
    if trimmed.is_empty() {
        return Err(AddressError::Empty);
    }
    if has_mixed_case(trimmed) {
        return Err(AddressError::MixedCase {
            position: first_case_break(trimmed),
        });
    }

    let lower = trimmed.to_ascii_lowercase();
    if let Some((position, character)) = first_invalid_character(&lower) {
        return Err(AddressError::InvalidCharacter {
            position,
            character,
        });
    }
    let checked = CheckedHrpstring::new::<Bech32m>(&lower)
        .map_err(|error| map_checked_error(&lower, error))?;

    let expected_hrp = Hrp::parse(HRP).map_err(|_| AddressError::InvalidHrp)?;
    if checked.hrp() != expected_hrp {
        return Err(AddressError::WrongHrp {
            found: checked.hrp().as_str().to_string(),
        });
    }

    let data: Vec<u8> = checked.byte_iter().collect();
    if data.is_empty() {
        return Err(AddressError::InvalidLength);
    }
    if data[0] != VERSION_SECP256K1 {
        return Err(AddressError::UnknownVersion { version: data[0] });
    }
    if data.len() != ADDRESS_BYTES {
        return Err(AddressError::InvalidLength);
    }

    let canonical =
        bech32::encode_lower::<Bech32m>(expected_hrp, &data).map_err(|_| AddressError::Encoding)?;
    if canonical != lower {
        return Err(AddressError::NonCanonical);
    }

    let mut public_key = [0u8; 33];
    public_key.copy_from_slice(&data[1..]);
    k256::PublicKey::from_sec1_bytes(&public_key).map_err(|_| AddressError::InvalidPublicKey)?;

    Ok(DecodedAddress {
        version: data[0],
        public_key,
    })
}

fn map_checked_error(address: &str, error: CheckedHrpstringError) -> AddressError {
    match error {
        CheckedHrpstringError::Parse(error) => map_parse_error(address, error),
        CheckedHrpstringError::Checksum(error) => map_checksum_error(address, error),
        _ => AddressError::Encoding,
    }
}

fn map_parse_error(address: &str, error: UncheckedHrpstringError) -> AddressError {
    match error {
        UncheckedHrpstringError::Hrp(_) => AddressError::InvalidHrp,
        UncheckedHrpstringError::Char(error) => match error {
            CharError::MissingSeparator => AddressError::MissingSeparator,
            CharError::NothingAfterSeparator => AddressError::InvalidLength,
            CharError::InvalidChar(character) => AddressError::InvalidCharacter {
                position: first_invalid_character(address)
                    .map(|(position, _)| position)
                    .unwrap_or(address.len()),
                character,
            },
            CharError::MixedCase => AddressError::MixedCase {
                position: first_case_break(address),
            },
            _ => AddressError::InvalidCharacter {
                position: 0,
                character: '\0',
            },
        },
        _ => AddressError::Encoding,
    }
}

/// Scans the data part for characters outside the bech32 alphabet.
///
/// The HRP may legitimately contain characters the data part cannot, so the
/// scan starts after the last separator; that keeps the reported position on
/// the actual offending character.
fn first_invalid_character(address: &str) -> Option<(usize, char)> {
    const DATA_CHARSET: &str = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    let data_start = address.rfind('1')? + 1;
    address[data_start..]
        .char_indices()
        .map(|(index, character)| (data_start + index, character))
        .find(|(_, character)| !DATA_CHARSET.contains(*character))
}

fn map_checksum_error(address: &str, error: ChecksumError) -> AddressError {
    match error {
        ChecksumError::InvalidLength | ChecksumError::CodeLength(_) => AddressError::InvalidLength,
        _ => AddressError::ChecksumMismatch {
            position: first_checksum_difference(address),
        },
    }
}

/// Recomputes the canonical checksum for the supplied data part and reports
/// the first character that differs from the input.
fn first_checksum_difference(address: &str) -> usize {
    let Ok(unchecked) = UncheckedHrpstring::new(address) else {
        return address.len();
    };
    let checked = unchecked.remove_checksum::<Bech32m>();
    let data: Vec<u8> = checked.byte_iter().collect();
    let Ok(expected) = bech32::encode_lower::<Bech32m>(checked.hrp(), &data) else {
        return address.len();
    };

    expected
        .chars()
        .zip(address.chars())
        .position(|(expected, actual)| expected != actual)
        .unwrap_or_else(|| expected.len().min(address.len()))
}

fn has_mixed_case(value: &str) -> bool {
    let mut has_lower = false;
    let mut has_upper = false;
    for character in value.chars() {
        if character.is_ascii_lowercase() {
            has_lower = true;
        } else if character.is_ascii_uppercase() {
            has_upper = true;
        }
    }
    has_lower && has_upper
}

fn first_case_break(value: &str) -> usize {
    let mut expected_upper = None;
    for (index, character) in value.char_indices() {
        if character.is_ascii_alphabetic() {
            let upper = character.is_ascii_uppercase();
            match expected_upper {
                None => expected_upper = Some(upper),
                Some(expected) if expected != upper => return index,
                Some(_) => {}
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    const GENERATOR_KEY: [u8; 33] = [
        0x02, 0x79, 0xbe, 0x66, 0x7e, 0xf9, 0xdc, 0xbb, 0xac, 0x55, 0xa0, 0x62, 0x95, 0xce, 0x87,
        0x0b, 0x07, 0x02, 0x9b, 0xfc, 0xdb, 0x2d, 0xce, 0x28, 0xd9, 0x59, 0xf2, 0x81, 0x5b, 0x16,
        0xf8, 0x17, 0x98,
    ];

    fn sample_address() -> String {
        encode(&GENERATOR_KEY).expect("encode")
    }

    #[test]
    fn encodes_and_decodes_the_generator_key() {
        let address = sample_address();
        assert_eq!(
            address,
            "kl1qyp8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xq7hfd9w"
        );
        assert_eq!(address.len(), 64);
        assert!(address.starts_with("kl1"));
        assert!(address.chars().all(|c| !c.is_ascii_uppercase()));

        let decoded = decode(&address).expect("decode");
        assert_eq!(decoded.version, VERSION_SECP256K1);
        assert_eq!(decoded.public_key, GENERATOR_KEY);
    }

    #[test]
    fn accepts_uppercase_and_surrounding_whitespace() {
        let address = sample_address();
        let upper = format!("  {}  ", address.to_uppercase());
        let decoded = decode(&upper).expect("decode uppercase");
        assert_eq!(decoded.public_key, GENERATOR_KEY);
    }

    #[test]
    fn rejects_mixed_case_with_the_first_break() {
        let address = sample_address();
        let mixed = format!("K{}", &address[1..]);
        let error = decode(&mixed).unwrap_err();
        assert_eq!(error, AddressError::MixedCase { position: 1 });
    }

    #[test]
    fn reports_the_position_of_an_invalid_character() {
        let address = sample_address();
        let mut chars: Vec<char> = address.chars().collect();
        chars.insert(8, 'b');
        let invalid: String = chars.into_iter().collect();

        let error = decode(&invalid).unwrap_err();
        assert_eq!(
            error,
            AddressError::InvalidCharacter {
                position: 8,
                character: 'b'
            }
        );
    }

    #[test]
    fn reports_the_invalid_character_position_in_the_data_part() {
        let hrp = Hrp::parse("klb").expect("hrp");
        let mut data = [0u8; ADDRESS_BYTES];
        data[0] = VERSION_SECP256K1;
        data[1..].copy_from_slice(&GENERATOR_KEY);
        let address = bech32::encode_lower::<Bech32m>(hrp, &data).expect("encode");

        let mut chars: Vec<char> = address.chars().collect();
        chars[12] = 'b';
        let invalid: String = chars.into_iter().collect();

        assert_eq!(
            decode(&invalid).unwrap_err(),
            AddressError::InvalidCharacter {
                position: 12,
                character: 'b'
            }
        );
    }

    #[test]
    fn rejects_a_bech32_checksum() {
        let hrp = Hrp::parse(HRP).expect("hrp");
        let mut data = [0u8; ADDRESS_BYTES];
        data[0] = VERSION_SECP256K1;
        data[1..].copy_from_slice(&GENERATOR_KEY);
        let address = bech32::encode_lower::<bech32::Bech32>(hrp, &data).expect("encode");

        assert!(matches!(
            decode(&address),
            Err(AddressError::ChecksumMismatch { .. })
        ));
    }

    #[test]
    fn reports_the_position_of_a_checksum_mismatch() {
        let address = sample_address();
        let mut chars: Vec<char> = address.chars().collect();
        let last = chars.len() - 3;
        chars[last] = if chars[last] == 'q' { 'p' } else { 'q' };
        let corrupted: String = chars.into_iter().collect();

        let error = decode(&corrupted).unwrap_err();
        assert_eq!(error, AddressError::ChecksumMismatch { position: last });
    }

    #[test]
    fn a_tampered_data_part_first_differs_at_the_checksum() {
        let address = sample_address();
        let mut chars: Vec<char> = address.chars().collect();
        chars[10] = if chars[10] == 'q' { 'p' } else { 'q' };
        let corrupted: String = chars.into_iter().collect();

        let error = decode(&corrupted).unwrap_err();
        assert_eq!(
            error,
            AddressError::ChecksumMismatch {
                position: address.len() - 6
            }
        );
    }

    #[test]
    fn rejects_other_networks_and_unknown_versions() {
        let hrp = Hrp::parse("klt").expect("hrp");
        let mut data = [0u8; ADDRESS_BYTES];
        data[0] = VERSION_SECP256K1;
        data[1..].copy_from_slice(&GENERATOR_KEY);
        let testnet = bech32::encode_lower::<Bech32m>(hrp, &data).expect("encode");
        assert_eq!(testnet.len(), 65);
        assert_eq!(
            decode(&testnet).unwrap_err(),
            AddressError::WrongHrp {
                found: "klt".to_string()
            }
        );

        data[0] = 0x02;
        let mainnet = Hrp::parse(HRP).expect("hrp");
        let future = bech32::encode_lower::<Bech32m>(mainnet, &data).expect("encode");
        assert_eq!(
            decode(&future).unwrap_err(),
            AddressError::UnknownVersion { version: 2 }
        );
    }

    #[test]
    fn rejects_the_legacy_keel_prefix() {
        let legacy = "keel1qyp8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xqhkzpzr";
        assert_eq!(
            decode(legacy).unwrap_err(),
            AddressError::WrongHrp {
                found: "keel".to_string()
            }
        );
    }

    #[test]
    fn rejects_invalid_public_keys() {
        let hrp = Hrp::parse(HRP).expect("hrp");
        let mut data = [0u8; ADDRESS_BYTES];
        data[0] = VERSION_SECP256K1;
        let address = bech32::encode_lower::<Bech32m>(hrp, &data).expect("encode");
        assert_eq!(
            decode(&address).unwrap_err(),
            AddressError::InvalidPublicKey
        );
    }

    #[test]
    fn rejects_empty_and_missing_separator() {
        assert_eq!(decode("   ").unwrap_err(), AddressError::Empty);
        assert_eq!(
            decode("kl9qqqqqq").unwrap_err(),
            AddressError::MissingSeparator
        );
    }
}
