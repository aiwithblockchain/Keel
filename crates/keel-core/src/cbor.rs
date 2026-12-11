//! Minimal canonical CBOR helpers for the messaging envelope and the login
//! signature.
//!
//! Both inputs to cryptography are CBOR maps that must be byte-stable across
//! implementations: keys are sorted by their encoded bytes (RFC 8949 §4.2.1),
//! integers use the shortest form, and no indefinite-length items appear.
//! `ciborium` writes definite-length maps for a [`Value::Map`] and encodes
//! integers minimally; this module only adds the canonical key ordering.

use ciborium::value::Value;

/// Encodes a value with the CBOR encoder. Encoding into a `Vec` is infallible.
pub(crate) fn encode(value: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    ciborium::ser::into_writer(value, &mut out).expect("CBOR encoding into a Vec cannot fail");
    out
}

/// Decodes exactly one CBOR item; trailing bytes are rejected.
pub(crate) fn decode(bytes: &[u8]) -> Option<Value> {
    let mut reader = bytes;
    let value: Value = ciborium::de::from_reader(&mut reader).ok()?;
    if reader.is_empty() { Some(value) } else { None }
}

/// Encodes a text-keyed map with keys sorted by their encoded bytes.
pub(crate) fn canonical_map(pairs: Vec<(&str, Value)>) -> Vec<u8> {
    encode(&canonical_value_map(pairs))
}

/// Zeroizes every byte/text buffer reachable from `value`; call after encoding
/// a value that carried secrets so the owned copies do not linger.
pub(crate) fn zeroize_value(value: &mut Value) {
    use zeroize::Zeroize;
    match value {
        Value::Bytes(bytes) => bytes.zeroize(),
        Value::Text(text) => text.zeroize(),
        Value::Array(items) => items.iter_mut().for_each(zeroize_value),
        Value::Map(entries) => entries.iter_mut().for_each(|(key, item)| {
            zeroize_value(key);
            zeroize_value(item);
        }),
        Value::Tag(_, inner) => zeroize_value(inner),
        _ => {}
    }
}

/// Builds a canonical text-keyed map for nesting inside another value.
pub(crate) fn canonical_value_map(pairs: Vec<(&str, Value)>) -> Value {
    let mut keyed: Vec<(Vec<u8>, &str, Value)> = pairs
        .into_iter()
        .map(|(key, value)| {
            let encoded = encode(&Value::Text(key.to_owned()));
            (encoded, key, value)
        })
        .collect();
    keyed.sort_by(|left, right| left.0.cmp(&right.0));
    Value::Map(
        keyed
            .into_iter()
            .map(|(_, key, value)| (Value::Text(key.to_owned()), value))
            .collect(),
    )
}
