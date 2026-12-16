//! Chat address validation (E3).
//!
//! The command answers a question, so a malformed address is never a command
//! error: every decode failure becomes `valid: false`. The kernel's decoder
//! owns the rules (mainnet `kl` HRP, bech32m checksum, canonical padding);
//! this module only adapts it to the contract and reports the canonical
//! lowercase form. Display casing is the UI's job.

use keel_contracts::address::{AddressValidateRequest, AddressValidateResponse};
use keel_core::address;

/// Validates `request.address`; `canonical` is `None` unless `valid`.
pub fn validate(request: &AddressValidateRequest) -> AddressValidateResponse {
    let Ok(decoded) = address::decode(&request.address) else {
        return AddressValidateResponse {
            valid: false,
            canonical: None,
        };
    };
    match address::encode(&decoded.public_key) {
        Ok(canonical) if canonical == request.address => AddressValidateResponse {
            valid: true,
            canonical: Some(canonical),
        },
        Ok(canonical) if canonical == request.address.trim().to_ascii_lowercase() => {
            // Bech32 treats an all-uppercase string as the same value; the
            // kernel's canonical form is lowercase.
            AddressValidateResponse {
                valid: true,
                canonical: Some(canonical),
            }
        }
        Ok(_) | Err(_) => AddressValidateResponse {
            valid: false,
            canonical: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use keel_core::Mnemonic;

    use super::*;

    fn sample() -> String {
        let mnemonic = Mnemonic::from_entropy(&[7u8; 16]).expect("mnemonic");
        let key = keel_core::keys::comm_key(&mnemonic).expect("comm key");
        address::encode(key.public_key()).expect("encode")
    }

    fn check(input: &str) -> AddressValidateResponse {
        validate(&AddressValidateRequest {
            address: input.to_string(),
        })
    }

    #[test]
    fn a_mainnet_address_is_valid_and_canonical() {
        let sample = sample();
        let response = check(&sample);
        assert!(response.valid);
        assert_eq!(response.canonical.as_deref(), Some(sample.as_str()));
    }

    #[test]
    fn surrounding_space_and_uppercase_resolve_to_the_same_canonical_form() {
        let sample = sample();
        for input in [format!(" {sample} "), sample.to_uppercase()] {
            let response = check(&input);
            assert!(response.valid, "{input} should be valid");
            assert_eq!(response.canonical.as_deref(), Some(sample.as_str()));
        }
    }

    #[test]
    fn mixed_case_is_rejected() {
        let sample = sample();
        let mut mixed = sample.clone();
        let position = mixed[2..]
            .find(|character: char| character.is_ascii_lowercase())
            .map(|index| index + 2)
            .expect("a lowercase data character");
        let upper = mixed[position..position + 1].to_uppercase();
        mixed.replace_range(position..position + 1, &upper);
        let response = check(&mixed);
        assert!(!response.valid);
        assert_eq!(response.canonical, None);
    }

    #[test]
    fn a_wrong_checksum_is_rejected() {
        let mut sample = sample();
        let last = if sample.ends_with('q') { 'p' } else { 'q' };
        sample.pop();
        sample.push(last);
        let response = check(&sample);
        assert!(!response.valid);
        assert_eq!(response.canonical, None);
    }

    #[test]
    fn other_networks_are_rejected() {
        // A testnet-prefixed string, and the retired `keel1` scheme.
        let sample = sample();
        let klt = sample.replacen("kl1", "klt1", 1);
        let legacy = "keel1qyp8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xqhkzpzr";
        for input in [klt.as_str(), legacy] {
            let response = check(input);
            assert!(!response.valid, "{input} must not validate");
            assert_eq!(response.canonical, None);
        }
    }

    #[test]
    fn empty_blank_and_overlong_input_is_rejected() {
        let overlong = format!("kl1{}", "q".repeat(600));
        for input in ["", "   ", overlong.as_str()] {
            let response = check(input);
            assert!(!response.valid);
            assert_eq!(response.canonical, None);
        }
    }
}
