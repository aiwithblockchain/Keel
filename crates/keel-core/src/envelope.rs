//! Suite-1 message envelope (requirements §2.3, contract §8).
//!
//! Double ECDH over secp256k1 (`S1 = ECDH(eph, B)`, `S2 = ECDH(A, B)`), HKDF-
//! SHA256 to a 32-byte XChaCha20-Poly1305 key, a 256-byte-block padded inner
//! payload, and a canonical-CBOR outer map. The AAD is the canonical CBOR of
//! the header fields without `ct`/`sig`, so the server cannot rewrite routing
//! metadata without breaking the tag.
//!
//! The layer treats `from`/`to` as opaque UTF-8, like the fixed vectors: the
//! address format is validated by the layer above. [`open`] therefore takes
//! the sender's public key explicitly instead of decoding the address.

use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use ciborium::value::Value;
use hkdf::Hkdf;
use k256::elliptic_curve::sec1::ToEncodedPoint;
use keel_contracts::settings::is_transmissible_message_expiry_secs;
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::cbor;
use crate::keys::KeyPair;

pub const PROTOCOL_VERSION: u8 = 1;
pub const SUITE_V1: u8 = 1;
pub const KIND_TEXT: u8 = 1;
pub const KIND_MEDIA: u8 = 2;
pub const KIND_CONTROL: u8 = 3;

pub const MESSAGE_ID_BYTES: usize = 16;
pub const NONCE_BYTES: usize = 24;
pub const PUBLIC_KEY_BYTES: usize = 33;
const PAD_BLOCK: usize = 256;
const ECIES_SALT_LABEL: &[u8] = b"keel-ecies-v1";
const MESSAGE_INFO_LABEL: &[u8] = b"keel/msg/v1";

const HEADER_KEYS: [&str; 9] = [
    "v", "id", "to", "ts", "eph", "from", "kind", "nonce", "suite",
];

/// Header fields of an outer envelope.
#[derive(Clone, PartialEq, Eq)]
pub struct EnvelopeHeader {
    pub v: u8,
    pub suite: u8,
    pub kind: u8,
    pub from: String,
    pub to: String,
    pub id: [u8; MESSAGE_ID_BYTES],
    pub ts: u64,
    pub eph: [u8; PUBLIC_KEY_BYTES],
    pub nonce: [u8; NONCE_BYTES],
}

impl fmt::Debug for EnvelopeHeader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Addresses and routing metadata are not secrets, but ids and points
        // are only useful as sizes here; the body never appears.
        f.debug_struct("EnvelopeHeader")
            .field("v", &self.v)
            .field("suite", &self.suite)
            .field("kind", &self.kind)
            .field("from", &"<address>")
            .field("to", &"<address>")
            .field("id", &format_args!("<{} bytes>", self.id.len()))
            .field("ts", &self.ts)
            .field("eph", &format_args!("<{} bytes>", self.eph.len()))
            .field("nonce", &format_args!("<{} bytes>", self.nonce.len()))
            .finish()
    }
}

/// A complete outer envelope: header plus the AEAD ciphertext.
#[derive(Clone, PartialEq, Eq)]
pub struct Envelope {
    pub header: EnvelopeHeader,
    pub ct: Vec<u8>,
}

impl fmt::Debug for Envelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Envelope")
            .field("header", &self.header)
            .field("ct", &format_args!("<{} bytes>", self.ct.len()))
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum EnvelopeError {
    InvalidCbor,
    NotAMap,
    UnknownField,
    SignatureNotAllowed,
    MissingField,
    InvalidVersion,
    InvalidSuite,
    InvalidKind,
    InvalidLength,
    InvalidPoint,
    InvalidKey,
    Padding,
    Random,
    Crypto,
}

impl fmt::Display for EnvelopeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidCbor => "envelope is not valid CBOR",
            Self::NotAMap => "envelope is not a CBOR map",
            Self::UnknownField => "envelope has an unknown field",
            Self::SignatureNotAllowed => "suite 1 envelopes must not carry a signature",
            Self::MissingField => "envelope is missing a required field",
            Self::InvalidVersion => "unsupported envelope version",
            Self::InvalidSuite => "unsupported envelope suite",
            Self::InvalidKind => "unsupported message kind",
            Self::InvalidLength => "envelope field has the wrong length",
            Self::InvalidPoint => "envelope ephemeral key is not a valid point",
            Self::InvalidKey => "local key cannot perform ECDH",
            Self::Padding => "padded plaintext is malformed",
            Self::Random => "secure randomness is unavailable",
            Self::Crypto => "envelope encryption failed",
        })
    }
}

impl std::error::Error for EnvelopeError {}

/// Seals `inner` for `recipient_pub`, generating a fresh ephemeral key and
/// nonce. `from`/`to` are the addresses written into the header and the KDF
/// info; they must be the caller's canonical address and the recipient's.
#[allow(clippy::too_many_arguments)]
pub fn seal(
    sender: &KeyPair,
    from: &str,
    to: &str,
    recipient_pub: &[u8; PUBLIC_KEY_BYTES],
    id: [u8; MESSAGE_ID_BYTES],
    ts: u64,
    kind: u8,
    inner: &[u8],
) -> Result<Envelope, EnvelopeError> {
    let eph_secret = random_ephemeral()?;
    let nonce = random_nonce()?;
    seal_with(
        sender,
        from,
        to,
        recipient_pub,
        id,
        ts,
        kind,
        &eph_secret,
        &nonce,
        inner,
    )
}

/// Deterministic sealing used by the fixed-vector tests. The ephemeral key
/// and nonce come from the caller; production callers use [`seal`].
#[allow(clippy::too_many_arguments)]
fn seal_with(
    sender: &KeyPair,
    from: &str,
    to: &str,
    recipient_pub: &[u8; PUBLIC_KEY_BYTES],
    id: [u8; MESSAGE_ID_BYTES],
    ts: u64,
    kind: u8,
    eph_secret: &k256::SecretKey,
    nonce: &[u8; NONCE_BYTES],
    inner: &[u8],
) -> Result<Envelope, EnvelopeError> {
    if kind != KIND_TEXT && kind != KIND_MEDIA && kind != KIND_CONTROL {
        return Err(EnvelopeError::InvalidKind);
    }
    let eph = encoded_public(eph_secret);
    let header = EnvelopeHeader {
        v: PROTOCOL_VERSION,
        suite: SUITE_V1,
        kind,
        from: from.to_owned(),
        to: to.to_owned(),
        id,
        ts,
        eph,
        nonce: *nonce,
    };
    let recipient = parse_public(recipient_pub)?;
    let s1 = ecdh(&secret_bytes(eph_secret), &recipient)?;
    let s2 = ecdh(sender.secret_bytes(), &recipient)?;
    let key = derive_key(&header, recipient_pub, &s1, &s2)?;

    let padded = pad(inner)?;
    let aad = aad_bytes(&header);
    let cipher = XChaCha20Poly1305::new_from_slice(&key).map_err(|_| EnvelopeError::Crypto)?;
    let ct = cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: &padded,
                aad: &aad,
            },
        )
        .map_err(|_| EnvelopeError::Crypto)?;
    Ok(Envelope { header, ct })
}

/// Opens an envelope addressed to `recipient`. `sender_pub` is the public key
/// of the address in `header.from`; the address-format check belongs to the
/// caller. Returns the header and the inner payload (zeroized on drop).
pub fn open(
    recipient: &KeyPair,
    sender_pub: &[u8; PUBLIC_KEY_BYTES],
    envelope: &Envelope,
) -> Result<(EnvelopeHeader, Zeroizing<Vec<u8>>), EnvelopeError> {
    if envelope.header.v != PROTOCOL_VERSION {
        return Err(EnvelopeError::InvalidVersion);
    }
    if envelope.header.suite != SUITE_V1 {
        return Err(EnvelopeError::InvalidSuite);
    }
    let b_pub = recipient.public_key();
    let eph = parse_public(&envelope.header.eph)?;
    let sender = parse_public(sender_pub)?;
    let s1 = ecdh(recipient.secret_bytes(), &eph)?;
    let s2 = ecdh(recipient.secret_bytes(), &sender)?;
    let key = derive_key(&envelope.header, b_pub, &s1, &s2)?;
    let aad = aad_bytes(&envelope.header);
    let cipher = XChaCha20Poly1305::new_from_slice(&key).map_err(|_| EnvelopeError::Crypto)?;
    let padded = Zeroizing::new(
        cipher
            .decrypt(
                XNonce::from_slice(&envelope.header.nonce),
                Payload {
                    msg: &envelope.ct,
                    aad: &aad,
                },
            )
            .map_err(|_| EnvelopeError::Crypto)?,
    );
    let inner = unpad(&padded)?;
    Ok((envelope.header.clone(), inner))
}

/// Encodes the outer envelope as canonical CBOR.
pub fn encode(envelope: &Envelope) -> Vec<u8> {
    let header = &envelope.header;
    cbor::canonical_map(vec![
        ("v", Value::from(u64::from(header.v))),
        ("id", Value::Bytes(header.id.to_vec())),
        ("to", Value::Text(header.to.clone())),
        ("ts", Value::from(header.ts)),
        ("eph", Value::Bytes(header.eph.to_vec())),
        ("from", Value::Text(header.from.clone())),
        ("kind", Value::from(u64::from(header.kind))),
        ("nonce", Value::Bytes(header.nonce.to_vec())),
        ("suite", Value::from(u64::from(header.suite))),
        ("ct", Value::Bytes(envelope.ct.clone())),
    ])
}

/// Decodes an outer envelope, rejecting unknown fields and `sig`.
pub fn decode(bytes: &[u8]) -> Result<Envelope, EnvelopeError> {
    let value = cbor::decode(bytes).ok_or(EnvelopeError::InvalidCbor)?;
    let Value::Map(entries) = value else {
        return Err(EnvelopeError::NotAMap);
    };
    let mut fields: Vec<(String, Value)> = Vec::with_capacity(entries.len());
    for (key, value) in entries {
        let Value::Text(key) = key else {
            return Err(EnvelopeError::UnknownField);
        };
        if key == "sig" {
            return Err(EnvelopeError::SignatureNotAllowed);
        }
        if !HEADER_KEYS.contains(&key.as_str()) && key != "ct" {
            return Err(EnvelopeError::UnknownField);
        }
        if fields.iter().any(|(existing, _)| existing == &key) {
            return Err(EnvelopeError::UnknownField);
        }
        fields.push((key, value));
    }

    let v = take_uint(&mut fields, "v")?;
    let suite = take_uint(&mut fields, "suite")?;
    let kind = take_uint(&mut fields, "kind")?;
    if v != u64::from(PROTOCOL_VERSION) {
        return Err(EnvelopeError::InvalidVersion);
    }
    if suite != u64::from(SUITE_V1) {
        return Err(EnvelopeError::InvalidSuite);
    }
    if !(u64::from(KIND_TEXT)..=u64::from(KIND_CONTROL)).contains(&kind) {
        return Err(EnvelopeError::InvalidKind);
    }
    let from = take_text(&mut fields, "from")?;
    let to = take_text(&mut fields, "to")?;
    let ts = take_uint(&mut fields, "ts")?;
    let id = take_array::<MESSAGE_ID_BYTES>(&mut fields, "id")?;
    let nonce = take_array::<NONCE_BYTES>(&mut fields, "nonce")?;
    let eph = take_array::<PUBLIC_KEY_BYTES>(&mut fields, "eph")?;
    parse_public(&eph)?;
    let ct = take_bytes(&mut fields, "ct")?;
    if !fields.is_empty() {
        return Err(EnvelopeError::MissingField);
    }

    Ok(Envelope {
        header: EnvelopeHeader {
            v: PROTOCOL_VERSION,
            suite: SUITE_V1,
            kind: kind as u8,
            from,
            to,
            id,
            ts,
            eph,
            nonce,
        },
        ct,
    })
}

/// A fresh 16-byte message id; the contract defines it as a 128-bit random.
pub fn random_message_id() -> Result<[u8; MESSAGE_ID_BYTES], EnvelopeError> {
    let mut id = [0u8; MESSAGE_ID_BYTES];
    getrandom::fill(&mut id).map_err(|_| EnvelopeError::Random)?;
    Ok(id)
}

pub const INNER_TEXT: u64 = 1;
pub const INNER_IMAGE: u64 = 2;
pub const INNER_VOICE: u64 = 3;
pub const INNER_CONTROL: u64 = 6;

/// Largest inbound `exp` (seconds) accepted from an inner payload; larger
/// unsigned values are clamped to this bound.
pub const MAX_INNER_EXP_SECS: u64 = 604_800;

/// Longest attachment display filename accepted in `atts[].fn` (UTF-8 bytes).
pub const MAX_ATTACHMENT_FILENAME_BYTES: usize = 255;

/// Normalizes an outbound attachment filename for `atts[].fn`: keep the
/// basename (both `/` and `\` separate path components), strip control
/// characters, require non-empty UTF-8 of at most 255 bytes. Invalid names
/// are omitted by the encoder rather than rejecting the send.
pub fn normalize_attachment_filename(raw: &str) -> Option<String> {
    let basename = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = basename
        .chars()
        .filter(|character| !character.is_control())
        .collect();
    if cleaned.is_empty()
        || cleaned == "."
        || cleaned == ".."
        || cleaned.len() > MAX_ATTACHMENT_FILENAME_BYTES
    {
        return None;
    }
    Some(cleaned)
}

fn valid_inbound_attachment_filename(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= MAX_ATTACHMENT_FILENAME_BYTES
        && !text.chars().any(char::is_control)
}

/// One attachment inside an encrypted media payload (`atts` entry).
#[derive(Clone, PartialEq, Eq)]
pub struct InnerAttachment {
    /// `aid`: shared by the main object and its preview.
    pub attachment_id: String,
    /// `v`: 0 = main media, 1 = preview image.
    pub variant: u8,
    /// `obj`: R2 object key, equal to the IPC `mediaId`.
    pub media_id: String,
    /// `k`: independent 32-byte content key.
    pub content_key: [u8; 32],
    /// `hdr`: 24-byte chunked-stream header.
    pub header: Vec<u8>,
    /// `sz`: ciphertext size including header and tags.
    pub ciphertext_size: u64,
    /// `sha`: optional plaintext SHA-256.
    pub plaintext_sha256: Option<[u8; 32]>,
    pub mime: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_ms: Option<u32>,
    /// `fn`: optional display filename; main variant (`v=0`) only.
    pub filename: Option<String>,
    pub chunk_bytes: u32,
    pub chunks: u32,
}

impl fmt::Debug for InnerAttachment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InnerAttachment")
            .field("attachment_id", &self.attachment_id)
            .field("variant", &self.variant)
            .field("media_id", &self.media_id)
            .field("content_key", &"<redacted>")
            .field("header", &"<redacted>")
            .field("ciphertext_size", &self.ciphertext_size)
            .field("plaintext_sha256", &self.plaintext_sha256.map(|_| "<set>"))
            .field("mime", &"<redacted>")
            .field("width", &self.width)
            .field("height", &self.height)
            .field("duration_ms", &self.duration_ms)
            .field("filename", &self.filename.as_ref().map(|_| "<redacted>"))
            .field("chunk_bytes", &self.chunk_bytes)
            .field("chunks", &self.chunks)
            .finish()
    }
}

impl Zeroize for InnerAttachment {
    fn zeroize(&mut self) {
        self.content_key.zeroize();
        self.header.zeroize();
        self.mime.zeroize();
        if let Some(filename) = &mut self.filename {
            filename.zeroize();
        }
    }
}

impl Zeroize for MediaInner {
    fn zeroize(&mut self) {
        if let Some(caption) = &mut self.caption {
            caption.zeroize();
        }
        self.attachments.zeroize();
    }
}

impl Zeroize for InnerPayload {
    fn zeroize(&mut self) {
        match self {
            Self::Text(text) => text.zeroize(),
            Self::Media(media) => media.zeroize(),
            Self::Ack(ids) => ids.zeroize(),
            Self::Unsupported(_) => {}
        }
    }
}

/// Decrypted media payload: inner `t` is image or voice.
#[derive(Clone, PartialEq, Eq)]
pub struct MediaInner {
    pub kind: u64,
    pub caption: Option<String>,
    pub attachments: Vec<InnerAttachment>,
}

impl fmt::Debug for MediaInner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MediaInner")
            .field("kind", &self.kind)
            .field("caption", &self.caption.as_ref().map(|_| "<redacted>"))
            .field("attachments", &self.attachments.len())
            .finish()
    }
}

/// Decrypted inner payload (requirements §2.3.3).
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum InnerPayload {
    /// `{b, t:1}`; the text is never printed by `Debug`.
    Text(String),
    /// `{b?, t:2|3, atts}`; keys and headers are never printed.
    Media(MediaInner),
    /// `{t:6, ack:[id...]}`.
    Ack(Vec<[u8; MESSAGE_ID_BYTES]>),
    /// A payload type this build does not handle (read-once, ...).
    Unsupported(u64),
}

impl fmt::Debug for InnerPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text(_) => f.write_str("InnerPayload::Text(<redacted>)"),
            Self::Media(inner) => f.debug_tuple("InnerPayload::Media").field(inner).finish(),
            Self::Ack(ids) => f
                .debug_tuple("InnerPayload::Ack")
                .field(&format_args!("<{} ids>", ids.len()))
                .finish(),
            Self::Unsupported(kind) => f
                .debug_tuple("InnerPayload::Unsupported")
                .field(kind)
                .finish(),
        }
    }
}

/// Sender profile fields carried inside an encrypted text/media frame
/// (design §1: inner keys `n` nickname and `a` avatar pool id). Both are
/// optional; control frames never carry them. The nickname is zeroized on
/// drop and never printed by `Debug`.
#[derive(Clone, PartialEq, Eq, Default, Zeroize, ZeroizeOnDrop)]
pub struct ProfileFields {
    pub nickname: Option<String>,
    pub avatar_id: Option<u32>,
}

impl fmt::Debug for ProfileFields {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProfileFields")
            .field("nickname", &self.nickname.as_ref().map(|_| "<redacted>"))
            .field("avatar_id", &self.avatar_id)
            .finish()
    }
}

/// Result of decoding an inner payload together with the optional sender
/// profile and disappearing-message expiry it carried. The payload is
/// unchanged from [`parse_inner`]; `profile` and `exp` are only populated for
/// text/media frames.
#[derive(Clone, PartialEq, Eq, Zeroize)]
pub struct ParsedInner {
    pub payload: InnerPayload,
    pub profile: Option<ProfileFields>,
    /// Inner `exp` in relative seconds after inbound bounds are applied.
    pub exp: Option<u64>,
    /// Inner `r` target id when it is a single 16-byte byte string on a
    /// text/media frame; malformed or duplicate values are dropped.
    pub reply_to: Option<[u8; MESSAGE_ID_BYTES]>,
}

impl fmt::Debug for ParsedInner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ParsedInner")
            .field("payload", &self.payload)
            .field("profile", &self.profile)
            .field("exp", &self.exp)
            .field("reply_to", &self.reply_to.as_ref().map(|_| "<id>"))
            .finish()
    }
}

/// Canonical inner payload for a text message: `{b:"...", t:1}`.
pub fn text_inner(text: &str) -> Vec<u8> {
    text_inner_with_profile(text, None)
}

/// Text inner carrying the sender profile: `{b, t:1, n?, a?}`. Empty fields
/// are omitted so a profile-less send is byte-identical to [`text_inner`].
pub fn text_inner_with_profile(text: &str, profile: Option<&ProfileFields>) -> Vec<u8> {
    text_inner_with_exp(text, profile, None)
}

/// Text inner carrying the sender profile and optional expiry: `{b, t:1, n?,
/// a?, exp?}`. Only whitelist expiry values are emitted; `None` or any other
/// value omits the `exp` key, keeping Off bytes identical to [`text_inner`].
pub fn text_inner_with_exp(
    text: &str,
    profile: Option<&ProfileFields>,
    exp_secs: Option<u64>,
) -> Vec<u8> {
    text_inner_with_reply(text, profile, exp_secs, None)
}

/// Text inner carrying the sender profile, optional expiry and optional reply
/// target (`r`, a raw 16-byte message id).
pub fn text_inner_with_reply(
    text: &str,
    profile: Option<&ProfileFields>,
    exp_secs: Option<u64>,
    reply_to: Option<&[u8; MESSAGE_ID_BYTES]>,
) -> Vec<u8> {
    cbor::canonical_map(text_pairs(text, profile, exp_secs, reply_to))
}

fn text_pairs(
    text: &str,
    profile: Option<&ProfileFields>,
    exp_secs: Option<u64>,
    reply_to: Option<&[u8; MESSAGE_ID_BYTES]>,
) -> Vec<(&'static str, Value)> {
    let mut pairs = vec![
        ("b", Value::Text(text.to_owned())),
        ("t", Value::from(INNER_TEXT)),
    ];
    push_profile(&mut pairs, profile);
    push_reply(&mut pairs, INNER_TEXT, reply_to);
    push_exp(&mut pairs, INNER_TEXT, exp_secs);
    pairs
}

/// Appends the present profile fields (`n`, `a`) to a canonical map. The key
/// order is fixed by [`cbor::canonical_map`]/[`cbor::canonical_value_map`].
fn push_profile(pairs: &mut Vec<(&'static str, Value)>, profile: Option<&ProfileFields>) {
    let Some(profile) = profile else {
        return;
    };
    if let Some(nickname) = profile.nickname.as_deref().filter(|nick| !nick.is_empty()) {
        pairs.push(("n", Value::Text(nickname.to_owned())));
    }
    if let Some(avatar_id) = profile.avatar_id {
        pairs.push(("a", Value::from(u64::from(avatar_id))));
    }
}

/// Appends the optional reply target (`r`) for text/media payloads only.
fn push_reply(
    pairs: &mut Vec<(&'static str, Value)>,
    kind: u64,
    reply_to: Option<&[u8; MESSAGE_ID_BYTES]>,
) {
    if !matches!(kind, INNER_TEXT | INNER_IMAGE | INNER_VOICE) {
        return;
    }
    if let Some(id) = reply_to {
        pairs.push(("r", Value::Bytes(id.to_vec())));
    }
}

/// Appends `exp` only for text/media payloads and only for whitelist values.
fn push_exp(pairs: &mut Vec<(&'static str, Value)>, kind: u64, exp_secs: Option<u64>) {
    if !matches!(kind, INNER_TEXT | INNER_IMAGE | INNER_VOICE) {
        return;
    }
    if let Some(exp_secs) = exp_secs.filter(|value| is_transmissible_message_expiry_secs(*value)) {
        pairs.push(("exp", Value::from(exp_secs)));
    }
}

/// Canonical inner payload for a control ack: `{t:6, ack:[id...]}`.
pub fn ack_inner(ids: &[[u8; MESSAGE_ID_BYTES]]) -> Vec<u8> {
    cbor::canonical_map(vec![
        ("t", Value::from(INNER_CONTROL)),
        (
            "ack",
            Value::Array(ids.iter().map(|id| Value::Bytes(id.to_vec())).collect()),
        ),
    ])
}

/// Canonical inner payload for a media message: `{b?, t:2|3, atts:[...]}`.
/// The buffer carries per-object content keys and is zeroized on drop.
pub fn media_inner(
    kind: u64,
    caption: Option<&str>,
    attachments: &[InnerAttachment],
) -> Zeroizing<Vec<u8>> {
    media_inner_with_profile(kind, caption, attachments, None)
}

/// Media inner carrying the sender profile: `{b?, t:2|3, n?, a?, atts:[...]}`.
/// Empty profile fields are omitted, so a profile-less send is byte-identical
/// to [`media_inner`].
pub fn media_inner_with_profile(
    kind: u64,
    caption: Option<&str>,
    attachments: &[InnerAttachment],
    profile: Option<&ProfileFields>,
) -> Zeroizing<Vec<u8>> {
    media_inner_with_exp(kind, caption, attachments, profile, None)
}

/// Media inner carrying the sender profile and optional expiry. Only text,
/// image and voice payloads emit `exp`, and only whitelist values are written.
pub fn media_inner_with_exp(
    kind: u64,
    caption: Option<&str>,
    attachments: &[InnerAttachment],
    profile: Option<&ProfileFields>,
    exp_secs: Option<u64>,
) -> Zeroizing<Vec<u8>> {
    media_inner_with_reply(kind, caption, attachments, profile, exp_secs, None)
}

/// Media inner carrying the sender profile, optional expiry and optional reply
/// target. Content keys are held in a zeroized temporary map as before.
pub fn media_inner_with_reply(
    kind: u64,
    caption: Option<&str>,
    attachments: &[InnerAttachment],
    profile: Option<&ProfileFields>,
    exp_secs: Option<u64>,
    reply_to: Option<&[u8; MESSAGE_ID_BYTES]>,
) -> Zeroizing<Vec<u8>> {
    let pairs = media_pairs(kind, caption, attachments, profile, exp_secs, reply_to);
    let mut map = cbor::canonical_value_map(pairs);
    let bytes = cbor::encode(&map);
    cbor::zeroize_value(&mut map);
    Zeroizing::new(bytes)
}

fn media_pairs(
    kind: u64,
    caption: Option<&str>,
    attachments: &[InnerAttachment],
    profile: Option<&ProfileFields>,
    exp_secs: Option<u64>,
    reply_to: Option<&[u8; MESSAGE_ID_BYTES]>,
) -> Vec<(&'static str, Value)> {
    let mut pairs = vec![("t", Value::from(kind))];
    if let Some(caption) = caption.filter(|caption| !caption.is_empty()) {
        pairs.push(("b", Value::Text(caption.to_owned())));
    }
    push_profile(&mut pairs, profile);
    push_reply(&mut pairs, kind, reply_to);
    push_exp(&mut pairs, kind, exp_secs);
    let atts = attachments
        .iter()
        .map(|attachment| {
            let mut fields = vec![
                ("aid", Value::Text(attachment.attachment_id.clone())),
                ("v", Value::from(u64::from(attachment.variant))),
                ("obj", Value::Text(attachment.media_id.clone())),
                ("k", Value::Bytes(attachment.content_key.to_vec())),
                ("hdr", Value::Bytes(attachment.header.clone())),
                ("sz", Value::from(attachment.ciphertext_size)),
                ("mime", Value::Text(attachment.mime.clone())),
                ("chunk", Value::from(u64::from(attachment.chunk_bytes))),
                ("chunks", Value::from(u64::from(attachment.chunks))),
            ];
            if let Some(sha) = attachment.plaintext_sha256 {
                fields.push(("sha", Value::Bytes(sha.to_vec())));
            }
            if let Some(width) = attachment.width {
                fields.push(("w", Value::from(u64::from(width))));
            }
            if let Some(height) = attachment.height {
                fields.push(("h", Value::from(u64::from(height))));
            }
            if let Some(duration) = attachment.duration_ms {
                fields.push(("dur", Value::from(u64::from(duration))));
            }
            if attachment.variant == 0
                && let Some(filename) = attachment
                    .filename
                    .as_deref()
                    .and_then(normalize_attachment_filename)
            {
                fields.push(("fn", Value::Text(filename)));
            }
            cbor::canonical_value_map(fields)
        })
        .collect();
    pairs.push(("atts", Value::Array(atts)));
    pairs
}

/// Parses an inner payload; unknown fields and unknown types are tolerated.
/// Signature and behavior are unchanged from before profile support: the
/// sender profile is dropped here, use [`parse_inner_with_meta`] to keep it.
pub fn parse_inner(bytes: &[u8]) -> Result<InnerPayload, EnvelopeError> {
    parse_inner_with_meta(bytes).map(|parsed| parsed.payload)
}

/// Parses an inner payload and extracts the optional sender profile (`n`/`a`)
/// and expiry (`exp`) in a single decode. Unknown keys are still tolerated; a
/// malformed `n` (not text), `a` (not an integer, or out of `u32` range), or
/// `exp` (not an unsigned integer, or zero) is ignored field by field rather
/// than rejecting the frame. Inbound `exp` is clamped to
/// [`MAX_INNER_EXP_SECS`]. Profile and expiry fields only exist on text/media
/// frames; control and unknown frames yield `profile: None, exp: None`.
pub fn parse_inner_with_meta(bytes: &[u8]) -> Result<ParsedInner, EnvelopeError> {
    // The decoded CBOR carries content keys, headers and text; zeroize it on
    // every exit path, including parse errors.
    struct ZeroizedValue(Value);
    impl Drop for ZeroizedValue {
        fn drop(&mut self) {
            cbor::zeroize_value(&mut self.0);
        }
    }

    let decoded = decode_tolerant_inner(bytes).ok_or(EnvelopeError::InvalidCbor)?;
    let value = ZeroizedValue(decoded);
    let Value::Map(entries) = &value.0 else {
        return Err(EnvelopeError::NotAMap);
    };
    let kind = field(entries, "t")
        .and_then(as_u64)
        .ok_or(EnvelopeError::MissingField)?;

    let payload = parse_payload(entries, kind)?;
    let profile = profile_fields(entries, kind);
    let exp = inner_exp_fields(entries, kind);
    let reply_to = inner_reply_to(entries, kind);
    Ok(ParsedInner {
        payload,
        profile,
        exp,
        reply_to,
    })
}

/// Extracts the optional `r` reply target. Only text/media frames carry it;
/// duplicate `r` entries, non-byte values and lengths other than 16 are all
/// ignored without rejecting the frame.
fn inner_reply_to(
    entries: &[(Value, Value)],
    kind: u64,
) -> Option<[u8; MESSAGE_ID_BYTES]> {
    if !matches!(kind, INNER_TEXT | INNER_IMAGE | INNER_VOICE) {
        return None;
    }
    let mut matches = entries
        .iter()
        .filter(|(key, _)| matches!(key, Value::Text(text) if text == "r"));
    let (_, value) = matches.next()?;
    if matches.next().is_some() {
        return None;
    }
    let Value::Bytes(bytes) = value else {
        return None;
    };
    bytes.as_slice().try_into().ok()
}

/// Extracts `exp` from a decoded inner map. Only text/media frames carry it;
/// zero, non-integer, negative and overflow values are ignored, and values
/// above [`MAX_INNER_EXP_SECS`] are clamped.
fn inner_exp_fields(entries: &[(Value, Value)], kind: u64) -> Option<u64> {
    if !matches!(kind, INNER_TEXT | INNER_IMAGE | INNER_VOICE) {
        return None;
    }
    let raw = field(entries, "exp").and_then(as_u64)?;
    if raw == 0 {
        return None;
    }
    Some(raw.min(MAX_INNER_EXP_SECS))
}

/// Extracts `n`/`a` from a decoded inner map. Only text/media frames carry a
/// profile; a malformed field is dropped (not an error).
fn profile_fields(entries: &[(Value, Value)], kind: u64) -> Option<ProfileFields> {
    if !matches!(kind, INNER_TEXT | INNER_IMAGE | INNER_VOICE) {
        return None;
    }
    let nickname = field(entries, "n").and_then(as_text).map(str::to_owned);
    let avatar_id = field(entries, "a")
        .and_then(as_u64)
        .and_then(|value| u32::try_from(value).ok());
    Some(ProfileFields {
        nickname,
        avatar_id,
    })
}

/// Decodes the payload structure for a known inner type.
fn parse_payload(entries: &[(Value, Value)], kind: u64) -> Result<InnerPayload, EnvelopeError> {
    match kind {
        INNER_TEXT => {
            let text = field(entries, "b")
                .and_then(as_text)
                .ok_or(EnvelopeError::MissingField)?;
            Ok(InnerPayload::Text(text.to_owned()))
        }
        INNER_IMAGE | INNER_VOICE => {
            let caption = field(entries, "b").and_then(as_text).map(str::to_owned);
            let Value::Array(items) = field(entries, "atts").ok_or(EnvelopeError::MissingField)?
            else {
                return Err(EnvelopeError::MissingField);
            };
            let mut attachments = Vec::with_capacity(items.len());
            for item in items {
                let Value::Map(fields) = item else {
                    return Err(EnvelopeError::NotAMap);
                };
                let attachment_id = field(fields, "aid")
                    .and_then(as_text)
                    .ok_or(EnvelopeError::MissingField)?
                    .to_owned();
                let variant = field(fields, "v").and_then(as_u64).unwrap_or(0);
                let variant = u8::try_from(variant)
                    .ok()
                    .filter(|variant| *variant <= 1)
                    .ok_or(EnvelopeError::InvalidLength)?;
                let media_id = field(fields, "obj")
                    .and_then(as_text)
                    .ok_or(EnvelopeError::MissingField)?
                    .to_owned();
                let content_key: [u8; 32] = field(fields, "k")
                    .and_then(as_bytes)
                    .and_then(|bytes| bytes.try_into().ok())
                    .ok_or(EnvelopeError::InvalidLength)?;
                let header = field(fields, "hdr")
                    .and_then(as_bytes)
                    .ok_or(EnvelopeError::MissingField)?
                    .to_vec();
                if header.len() != crate::media_stream::HEADER_BYTES {
                    return Err(EnvelopeError::InvalidLength);
                }
                let ciphertext_size = field(fields, "sz")
                    .and_then(as_u64)
                    .ok_or(EnvelopeError::MissingField)?;
                let plaintext_sha256: Option<[u8; 32]> = field(fields, "sha")
                    .and_then(as_bytes)
                    .map(|bytes| bytes.try_into().map_err(|_| EnvelopeError::InvalidLength))
                    .transpose()?;
                let mime = field(fields, "mime")
                    .and_then(as_text)
                    .ok_or(EnvelopeError::MissingField)?
                    .to_owned();
                let width = optional_u32(fields, "w")?;
                let height = optional_u32(fields, "h")?;
                let duration_ms = optional_u32(fields, "dur")?;
                let filename = if variant == 0 {
                    field(fields, "fn")
                        .and_then(as_text)
                        .filter(|text| valid_inbound_attachment_filename(text))
                        .map(str::to_owned)
                } else {
                    None
                };
                let chunk_bytes = field(fields, "chunk")
                    .and_then(as_u64)
                    .and_then(|value| u32::try_from(value).ok())
                    .ok_or(EnvelopeError::MissingField)?;
                let chunks = field(fields, "chunks")
                    .and_then(as_u64)
                    .and_then(|value| u32::try_from(value).ok())
                    .ok_or(EnvelopeError::MissingField)?;
                attachments.push(InnerAttachment {
                    attachment_id,
                    variant,
                    media_id,
                    content_key,
                    header,
                    ciphertext_size,
                    plaintext_sha256,
                    mime,
                    width,
                    height,
                    duration_ms,
                    filename,
                    chunk_bytes,
                    chunks,
                });
            }
            Ok(InnerPayload::Media(MediaInner {
                kind,
                caption,
                attachments,
            }))
        }
        INNER_CONTROL => {
            let mut ids = Vec::new();
            if let Some(Value::Array(items)) = field(entries, "ack") {
                for item in items {
                    let Value::Bytes(bytes) = item else {
                        return Err(EnvelopeError::InvalidLength);
                    };
                    let id: [u8; MESSAGE_ID_BYTES] = bytes
                        .as_slice()
                        .try_into()
                        .map_err(|_| EnvelopeError::InvalidLength)?;
                    ids.push(id);
                }
            }
            Ok(InnerPayload::Ack(ids))
        }
        other => Ok(InnerPayload::Unsupported(other)),
    }
}

/// Decodes an inner payload. Malformed CBOR is rejected, except that an
/// attachment `fn` value carrying invalid UTF-8 is dropped (replaced with
/// null so the parser ignores the key) instead of rejecting the frame.
fn decode_tolerant_inner(bytes: &[u8]) -> Option<Value> {
    if let Some(value) = cbor::decode(bytes) {
        return Some(value);
    }
    let mut sanitized = sanitize_invalid_fn_text(bytes)?;
    let decoded = cbor::decode(&sanitized);
    sanitized.zeroize();
    decoded
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CborRole {
    Normal,
    TopMap,
    AttsArray,
    AttachmentMap,
    FnValue,
}

const MAX_RAW_CBOR_DEPTH: usize = 256;

struct RawCbor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> RawCbor<'a> {
    fn parse_head(&mut self) -> Option<(u8, bool, u64)> {
        let initial = *self.bytes.get(self.pos)?;
        self.pos += 1;
        let major = initial >> 5;
        let info = initial & 0x1f;
        if info == 31 {
            return matches!(major, 2..=5).then_some((major, true, 0));
        }
        let len = match info {
            0..=23 => u64::from(info),
            24 => u64::from(self.take(1)?[0]),
            25 => {
                let bytes = self.take(2)?;
                u64::from(u16::from_be_bytes([bytes[0], bytes[1]]))
            }
            26 => {
                let bytes = self.take(4)?;
                u64::from(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
            }
            27 => {
                let bytes = self.take(8)?;
                u64::from_be_bytes([
                    bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
                ])
            }
            _ => return None,
        };
        Some((major, false, len))
    }

    fn take(&mut self, len: u64) -> Option<&'a [u8]> {
        let len = usize::try_from(len).ok()?;
        let end = self.pos.checked_add(len)?;
        let slice = self.bytes.get(self.pos..end)?;
        self.pos = end;
        Some(slice)
    }

    fn copy_item(
        &mut self,
        out: &mut Vec<u8>,
        role: CborRole,
        changed: &mut bool,
        depth: usize,
    ) -> Option<()> {
        let start = self.pos;
        let (major, indefinite, len) = self.parse_head()?;
        if indefinite {
            return None;
        }
        let head_end = self.pos;
        match major {
            0 | 1 | 7 => {
                out.extend_from_slice(&self.bytes[start..self.pos]);
            }
            2 => {
                self.take(len)?;
                out.extend_from_slice(&self.bytes[start..self.pos]);
            }
            3 => {
                let payload = self.take(len)?;
                if role == CborRole::FnValue && std::str::from_utf8(payload).is_err() {
                    out.push(0xf6);
                    *changed = true;
                } else {
                    out.extend_from_slice(&self.bytes[start..self.pos]);
                }
            }
            4 => {
                let child_depth = depth.checked_add(1)?;
                if child_depth > MAX_RAW_CBOR_DEPTH {
                    return None;
                }
                out.extend_from_slice(&self.bytes[start..head_end]);
                let child_role = if role == CborRole::AttsArray {
                    CborRole::AttachmentMap
                } else {
                    CborRole::Normal
                };
                for _ in 0..len {
                    self.copy_item(out, child_role, changed, child_depth)?;
                }
            }
            5 => {
                let child_depth = depth.checked_add(1)?;
                if child_depth > MAX_RAW_CBOR_DEPTH {
                    return None;
                }
                out.extend_from_slice(&self.bytes[start..head_end]);
                for _ in 0..len {
                    let key_start = self.pos;
                    self.copy_item(out, CborRole::Normal, changed, child_depth)?;
                    let key = raw_text_item(&self.bytes[key_start..self.pos]);
                    let value_role = match (role, key) {
                        (CborRole::TopMap, Some("atts")) => CborRole::AttsArray,
                        (CborRole::AttachmentMap, Some("fn")) => CborRole::FnValue,
                        _ => CborRole::Normal,
                    };
                    self.copy_item(out, value_role, changed, child_depth)?;
                }
            }
            6 => {
                let child_depth = depth.checked_add(1)?;
                if child_depth > MAX_RAW_CBOR_DEPTH {
                    return None;
                }
                out.extend_from_slice(&self.bytes[start..head_end]);
                self.copy_item(out, CborRole::Normal, changed, child_depth)?;
            }
            _ => return None,
        }
        Some(())
    }
}

fn raw_text_item(raw: &[u8]) -> Option<&str> {
    let initial = *raw.first()?;
    if initial >> 5 != 3 {
        return None;
    }
    let info = initial & 0x1f;
    let (len, offset): (usize, usize) = match info {
        0..=23 => (usize::from(info), 1),
        24 => (usize::from(*raw.get(1)?), 2),
        25 => {
            let bytes = raw.get(1..3)?;
            (usize::from(u16::from_be_bytes([bytes[0], bytes[1]])), 3)
        }
        26 => {
            let bytes = raw.get(1..5)?;
            (
                usize::try_from(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
                    .ok()?,
                5,
            )
        }
        _ => return None,
    };
    let payload = raw.get(offset..offset.checked_add(len)?)?;
    if offset.checked_add(len)? != raw.len() {
        return None;
    }
    std::str::from_utf8(payload).ok()
}

/// Rewrites a copy of `bytes` replacing an invalid-UTF-8 `fn` text value in
/// an `atts` attachment map with CBOR null. Returns `None` when no such value
/// was found, so unrelated malformed inputs keep failing closed.
fn sanitize_invalid_fn_text(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut cursor = RawCbor { bytes, pos: 0 };
    let mut out = Zeroizing::new(Vec::with_capacity(bytes.len() + 8));
    let mut changed = false;
    cursor.copy_item(&mut out, CborRole::TopMap, &mut changed, 0)?;
    if cursor.pos != bytes.len() || !changed {
        return None;
    }
    Some(std::mem::take(&mut *out))
}

fn field<'a>(entries: &'a [(Value, Value)], key: &str) -> Option<&'a Value> {
    entries
        .iter()
        .find(|(entry, _)| matches!(entry, Value::Text(text) if text == key))
        .map(|(_, value)| value)
}

fn as_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Integer(integer) => {
            let raw: i128 = (*integer).into();
            u64::try_from(raw).ok()
        }
        _ => None,
    }
}

fn as_text(value: &Value) -> Option<&str> {
    match value {
        Value::Text(text) => Some(text),
        _ => None,
    }
}

fn as_bytes(value: &Value) -> Option<&[u8]> {
    match value {
        Value::Bytes(bytes) => Some(bytes),
        _ => None,
    }
}

fn optional_u32(entries: &[(Value, Value)], key: &str) -> Result<Option<u32>, EnvelopeError> {
    match field(entries, key) {
        None => Ok(None),
        Some(value) => as_u64(value)
            .and_then(|value| u32::try_from(value).ok())
            .map(Some)
            .ok_or(EnvelopeError::InvalidLength),
    }
}

fn canonical_header(header: &EnvelopeHeader) -> Vec<u8> {
    cbor::canonical_map(vec![
        ("v", Value::from(u64::from(header.v))),
        ("id", Value::Bytes(header.id.to_vec())),
        ("to", Value::Text(header.to.clone())),
        ("ts", Value::from(header.ts)),
        ("eph", Value::Bytes(header.eph.to_vec())),
        ("from", Value::Text(header.from.clone())),
        ("kind", Value::from(u64::from(header.kind))),
        ("nonce", Value::Bytes(header.nonce.to_vec())),
        ("suite", Value::from(u64::from(header.suite))),
    ])
}

fn aad_bytes(header: &EnvelopeHeader) -> Vec<u8> {
    canonical_header(header)
}

fn info_bytes(header: &EnvelopeHeader, b_pub: &[u8; PUBLIC_KEY_BYTES]) -> Vec<u8> {
    let mut info = Vec::with_capacity(
        MESSAGE_INFO_LABEL.len()
            + 2
            + header.from.len()
            + header.to.len()
            + 2
            + MESSAGE_ID_BYTES
            + 8
            + PUBLIC_KEY_BYTES
            + PUBLIC_KEY_BYTES,
    );
    info.extend_from_slice(MESSAGE_INFO_LABEL);
    info.push(0x00);
    info.push(header.v);
    info.push(header.suite);
    info.extend_from_slice(header.from.as_bytes());
    info.push(0x00);
    info.extend_from_slice(header.to.as_bytes());
    info.push(0x00);
    info.extend_from_slice(&header.id);
    info.extend_from_slice(&header.ts.to_be_bytes());
    info.extend_from_slice(&header.eph);
    info.extend_from_slice(b_pub);
    info
}

fn derive_key(
    header: &EnvelopeHeader,
    b_pub: &[u8; PUBLIC_KEY_BYTES],
    s1: &[u8; 32],
    s2: &[u8; 32],
) -> Result<[u8; 32], EnvelopeError> {
    let salt = Sha256::digest(ECIES_SALT_LABEL);
    let mut ikm = Zeroizing::new([0u8; 64]);
    ikm[..32].copy_from_slice(s1);
    ikm[32..].copy_from_slice(s2);
    let info = Zeroizing::new(info_bytes(header, b_pub));
    let hkdf = Hkdf::<Sha256>::new(Some(salt.as_slice()), ikm.as_slice());
    let mut key = [0u8; 32];
    hkdf.expand(info.as_slice(), &mut key)
        .map_err(|_| EnvelopeError::Crypto)?;
    Ok(key)
}

fn ecdh(secret: &[u8; 32], public: &k256::PublicKey) -> Result<[u8; 32], EnvelopeError> {
    let secret = Zeroizing::new(*secret);
    let secret_key =
        k256::SecretKey::from_slice(secret.as_slice()).map_err(|_| EnvelopeError::InvalidKey)?;
    let shared = k256::ecdh::diffie_hellman(secret_key.to_nonzero_scalar(), public.as_affine());
    let mut out = [0u8; 32];
    out.copy_from_slice(shared.raw_secret_bytes().as_slice());
    Ok(out)
}

fn parse_public(bytes: &[u8; PUBLIC_KEY_BYTES]) -> Result<k256::PublicKey, EnvelopeError> {
    k256::PublicKey::from_sec1_bytes(bytes).map_err(|_| EnvelopeError::InvalidPoint)
}

fn encoded_public(secret: &k256::SecretKey) -> [u8; PUBLIC_KEY_BYTES] {
    let point = secret.public_key().to_encoded_point(true);
    let mut public = [0u8; PUBLIC_KEY_BYTES];
    public.copy_from_slice(point.as_bytes());
    public
}

fn secret_bytes(secret: &k256::SecretKey) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    out.copy_from_slice(secret.to_bytes().as_slice());
    out
}

fn random_ephemeral() -> Result<k256::SecretKey, EnvelopeError> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    for _ in 0..8 {
        getrandom::fill(bytes.as_mut_slice()).map_err(|_| EnvelopeError::Random)?;
        if let Ok(secret) = k256::SecretKey::from_slice(bytes.as_slice()) {
            return Ok(secret);
        }
    }
    Err(EnvelopeError::Random)
}

fn random_nonce() -> Result<[u8; NONCE_BYTES], EnvelopeError> {
    let mut nonce = [0u8; NONCE_BYTES];
    getrandom::fill(&mut nonce).map_err(|_| EnvelopeError::Random)?;
    Ok(nonce)
}

fn pad(inner: &[u8]) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
    let len = u16::try_from(inner.len()).map_err(|_| EnvelopeError::InvalidLength)?;
    let unpadded = 2 + inner.len();
    let padded = unpadded.div_ceil(PAD_BLOCK) * PAD_BLOCK;
    let mut out = Zeroizing::new(vec![0u8; padded]);
    out[..2].copy_from_slice(&len.to_be_bytes());
    out[2..unpadded].copy_from_slice(inner);
    Ok(out)
}

fn unpad(padded: &[u8]) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
    if padded.len() < 2 || !padded.len().is_multiple_of(PAD_BLOCK) {
        return Err(EnvelopeError::Padding);
    }
    let len = usize::from(u16::from_be_bytes([padded[0], padded[1]]));
    if 2 + len > padded.len() {
        return Err(EnvelopeError::Padding);
    }
    Ok(Zeroizing::new(padded[2..2 + len].to_vec()))
}

fn take_uint(fields: &mut Vec<(String, Value)>, key: &str) -> Result<u64, EnvelopeError> {
    let value = take(fields, key)?;
    let Value::Integer(integer) = value else {
        return Err(EnvelopeError::MissingField);
    };
    let raw: i128 = integer.into();
    u64::try_from(raw).map_err(|_| EnvelopeError::MissingField)
}

fn take_text(fields: &mut Vec<(String, Value)>, key: &str) -> Result<String, EnvelopeError> {
    let value = take(fields, key)?;
    let Value::Text(text) = value else {
        return Err(EnvelopeError::MissingField);
    };
    Ok(text)
}

fn take_bytes(fields: &mut Vec<(String, Value)>, key: &str) -> Result<Vec<u8>, EnvelopeError> {
    let value = take(fields, key)?;
    let Value::Bytes(bytes) = value else {
        return Err(EnvelopeError::MissingField);
    };
    Ok(bytes)
}

fn take_array<const N: usize>(
    fields: &mut Vec<(String, Value)>,
    key: &str,
) -> Result<[u8; N], EnvelopeError> {
    let bytes = take_bytes(fields, key)?;
    let array: [u8; N] = bytes.try_into().map_err(|_| EnvelopeError::InvalidLength)?;
    Ok(array)
}

fn take(fields: &mut Vec<(String, Value)>, key: &str) -> Result<Value, EnvelopeError> {
    let index = fields
        .iter()
        .position(|(existing, _)| existing == key)
        .ok_or(EnvelopeError::MissingField)?;
    Ok(fields.remove(index).1)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/contract/vectors/suite1-envelope.json"
    );

    fn hex_field(value: &serde_json::Value, key: &str) -> Vec<u8> {
        let text = value[key].as_str().unwrap_or_else(|| panic!("{key}"));
        hex::decode(text).unwrap_or_else(|_| panic!("{key} hex"))
    }

    fn array<const N: usize>(bytes: Vec<u8>, key: &str) -> [u8; N] {
        bytes
            .try_into()
            .unwrap_or_else(|_| panic!("{key} must be {N} bytes"))
    }

    fn vector_hex_eq(actual: &[u8], expected: &serde_json::Value, key: &str, name: &str) {
        assert_eq!(
            hex::encode(actual),
            expected[key].as_str().unwrap_or_else(|| panic!("{key}")),
            "{name}: {key}"
        );
    }

    #[test]
    fn matches_the_fixed_suite1_vectors() {
        let raw = std::fs::read_to_string(VECTORS).expect("suite1 vectors");
        let document: serde_json::Value = serde_json::from_str(&raw).expect("vectors json");
        let vectors = document["vectors"].as_array().expect("vectors");
        assert!(vectors.len() >= 2);

        for vector in vectors {
            let name = vector["name"].as_str().expect("name");
            let inputs = &vector["inputs"];
            let expected = &vector["expected"];

            let sender =
                KeyPair::from_secret_bytes(array(hex_field(inputs, "a_priv_hex"), "a_priv"))
                    .expect("sender");
            let recipient =
                KeyPair::from_secret_bytes(array(hex_field(inputs, "b_priv_hex"), "b_priv"))
                    .expect("recipient");
            let eph_priv: [u8; 32] = array(hex_field(inputs, "eph_priv_hex"), "eph_priv");
            let eph_secret = k256::SecretKey::from_slice(&eph_priv).expect("eph key");
            let id: [u8; MESSAGE_ID_BYTES] = array(hex_field(inputs, "id_hex"), "id");
            let nonce: [u8; NONCE_BYTES] = array(hex_field(inputs, "nonce_hex"), "nonce");
            let inner = hex_field(inputs, "inner_payload_hex");
            let from = inputs["from"].as_str().expect("from");
            let to = inputs["to"].as_str().expect("to");
            let ts = inputs["ts"].as_u64().expect("ts");
            let kind = u8::try_from(inputs["kind"].as_u64().expect("kind")).expect("kind");

            let a_pub: [u8; PUBLIC_KEY_BYTES] = array(hex_field(expected, "a_pub_hex"), "a_pub");
            let b_pub: [u8; PUBLIC_KEY_BYTES] = array(hex_field(expected, "b_pub_hex"), "b_pub");
            let eph_pub: [u8; PUBLIC_KEY_BYTES] =
                array(hex_field(expected, "eph_pub_hex"), "eph_pub");

            assert_eq!(sender.public_key(), &a_pub, "{name}: a_pub");
            assert_eq!(recipient.public_key(), &b_pub, "{name}: b_pub");
            assert_eq!(encoded_public(&eph_secret), eph_pub, "{name}: eph_pub");

            let salt = Sha256::digest(ECIES_SALT_LABEL);
            vector_hex_eq(salt.as_slice(), expected, "salt_hex", name);

            let b_key = parse_public(&b_pub).expect("b key");
            let s1 = ecdh(&secret_bytes(&eph_secret), &b_key).expect("s1");
            let s2 = ecdh(sender.secret_bytes(), &b_key).expect("s2");
            vector_hex_eq(&s1, expected, "s1_hex", name);
            vector_hex_eq(&s2, expected, "s2_hex", name);

            let header = EnvelopeHeader {
                v: PROTOCOL_VERSION,
                suite: SUITE_V1,
                kind,
                from: from.to_owned(),
                to: to.to_owned(),
                id,
                ts,
                eph: eph_pub,
                nonce,
            };
            let key = derive_key(&header, &b_pub, &s1, &s2).expect("key");
            vector_hex_eq(&key, expected, "key_hex", name);
            vector_hex_eq(&aad_bytes(&header), expected, "aad_hex", name);

            let padded = pad(&inner).expect("pad");
            vector_hex_eq(padded.as_slice(), expected, "padded_plaintext_hex", name);

            let envelope = seal_with(
                &sender,
                from,
                to,
                &b_pub,
                id,
                ts,
                kind,
                &eph_secret,
                &nonce,
                &inner,
            )
            .expect("seal");
            vector_hex_eq(&envelope.ct, expected, "ct_hex", name);
            assert_eq!(
                envelope.ct.len(),
                usize::try_from(expected["ct_len"].as_u64().expect("ct_len")).expect("len"),
                "{name}: ct_len"
            );

            let encoded = encode(&envelope);
            let decoded = decode(&encoded).expect("decode");
            assert_eq!(decoded, envelope, "{name}: encode/decode");

            let (opened, plaintext) = open(&recipient, &a_pub, &decoded).expect("open");
            assert_eq!(opened, header, "{name}: header");
            assert_eq!(plaintext.as_slice(), inner.as_slice(), "{name}: inner");

            let mut tampered = decoded.clone();
            tampered.ct[0] ^= 0x01;
            assert_eq!(
                open(&recipient, &a_pub, &tampered).unwrap_err(),
                EnvelopeError::Crypto,
                "{name}: tampered ct"
            );
        }
    }

    #[test]
    fn fixed_exp_vectors_use_canonical_builders_and_keep_aad() {
        let raw = std::fs::read_to_string(VECTORS).expect("suite1 vectors");
        let document: serde_json::Value = serde_json::from_str(&raw).expect("vectors json");
        let vectors = document["vectors"].as_array().expect("vectors");
        let by_name = |name: &str| {
            vectors
                .iter()
                .find(|vector| vector["name"] == name)
                .unwrap_or_else(|| panic!("{name}"))
        };

        let hello = by_name("suite1-text-hello");
        let text_exp = by_name("suite1-text-exp");
        assert_eq!(
            text_exp["expected"]["aad_hex"], hello["expected"]["aad_hex"],
            "exp must not change AAD"
        );
        assert_eq!(
            text_exp["expected"]["key_hex"], hello["expected"]["key_hex"],
            "exp must not change the derived key"
        );
        assert_ne!(text_exp["expected"]["ct_hex"], hello["expected"]["ct_hex"]);
        let text_inner_bytes = hex_field(&text_exp["inputs"], "inner_payload_hex");
        assert_eq!(
            text_inner_with_exp("hello", None, Some(86_400)),
            text_inner_bytes
        );
        let parsed = parse_inner_with_meta(&text_inner_bytes).expect("text exp inner");
        assert_eq!(parsed.payload, InnerPayload::Text("hello".into()));
        assert_eq!(parsed.exp, Some(86_400));

        let media_exp = by_name("suite1-media-exp");
        let attachment = InnerAttachment {
            attachment_id: "att-1".into(),
            variant: 0,
            media_id: "media-1".into(),
            content_key: [0x11; 32],
            header: vec![0x22; crate::media_stream::HEADER_BYTES],
            ciphertext_size: 1024,
            plaintext_sha256: None,
            mime: "image/jpeg".into(),
            width: Some(640),
            height: Some(480),
            duration_ms: None,
            filename: None,
            chunk_bytes: crate::media_stream::CHUNK_BYTES as u32,
            chunks: 1,
        };
        let built = media_inner_with_exp(
            INNER_IMAGE,
            Some("cap"),
            std::slice::from_ref(&attachment),
            None,
            Some(604_800),
        );
        let media_inner_bytes = hex_field(&media_exp["inputs"], "inner_payload_hex");
        assert_eq!(hex::encode(&*built), hex::encode(&media_inner_bytes));
        let parsed = parse_inner_with_meta(&media_inner_bytes).expect("media exp inner");
        assert_eq!(parsed.exp, Some(604_800));
        let InnerPayload::Media(inner) = parsed.payload else {
            panic!("expected media");
        };
        assert_eq!(inner.kind, INNER_IMAGE);
        assert_eq!(inner.caption.as_deref(), Some("cap"));
        assert_eq!(inner.attachments, vec![attachment]);
    }

    #[test]
    fn filename_vector_uses_canonical_encoding_and_redacts_debug() {
        let raw = std::fs::read_to_string(VECTORS).expect("suite1 vectors");
        let document: serde_json::Value = serde_json::from_str(&raw).expect("vectors json");
        let vectors = document["vectors"].as_array().expect("vectors");
        assert_eq!(vectors.len(), 5, "all five suite1 vectors stay present");
        let vector = vectors
            .iter()
            .find(|vector| vector["name"] == "suite1-media-filename")
            .expect("filename vector");
        let inner_bytes = hex_field(&vector["inputs"], "inner_payload_hex");

        let parsed = parse_inner_with_meta(&inner_bytes).expect("filename inner");
        assert_eq!(parsed.exp, Some(604_800));
        let InnerPayload::Media(media) = parsed.payload else {
            panic!("expected media");
        };
        assert_eq!(media.attachments.len(), 1);
        assert_eq!(media.attachments[0].filename.as_deref(), Some("photo.jpg"));

        let mut attachment = media.attachments[0].clone();
        attachment.filename = Some("photo.jpg".into());
        let built = media_inner_with_exp(
            INNER_IMAGE,
            Some("cap"),
            std::slice::from_ref(&attachment),
            None,
            Some(604_800),
        );
        assert_eq!(hex::encode(&*built), hex::encode(&inner_bytes));

        // The canonical map order places `fn` after `w` and before `sz`.
        let decoded = cbor::decode(&built).expect("decode built");
        let Value::Map(entries) = decoded else {
            panic!("inner map");
        };
        let Value::Array(atts) = field(&entries, "atts").expect("atts") else {
            panic!("atts array");
        };
        let Value::Map(att) = &atts[0] else {
            panic!("attachment map");
        };
        let keys: Vec<&str> = att
            .iter()
            .filter_map(|(key, _)| match key {
                Value::Text(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        let fn_index = keys.iter().position(|key| *key == "fn").expect("fn key");
        let w_index = keys.iter().position(|key| *key == "w").expect("w key");
        let sz_index = keys.iter().position(|key| *key == "sz").expect("sz key");
        assert!(w_index < fn_index && fn_index < sz_index, "{keys:?}");

        let debug = format!("{attachment:?}");
        assert!(!debug.contains("photo.jpg"));
        assert!(debug.contains("<redacted>"));
    }

    #[test]
    fn attachment_filename_outbound_sanitizes_and_invalid_inbound_is_ignored() {
        assert_eq!(
            normalize_attachment_filename("photo.jpg").as_deref(),
            Some("photo.jpg")
        );
        assert_eq!(
            normalize_attachment_filename("dir/sub/photo.jpg").as_deref(),
            Some("photo.jpg")
        );
        assert_eq!(
            normalize_attachment_filename("C:\\Users\\a\\photo.jpg").as_deref(),
            Some("photo.jpg")
        );
        assert_eq!(
            normalize_attachment_filename("pho\x00to\n.jpg").as_deref(),
            Some("photo.jpg")
        );
        assert_eq!(
            normalize_attachment_filename("照片😀.jpg").as_deref(),
            Some("照片😀.jpg")
        );
        assert_eq!(normalize_attachment_filename("dir/"), None);
        assert_eq!(normalize_attachment_filename("\\dir\\"), None);
        assert_eq!(normalize_attachment_filename("."), None);
        assert_eq!(normalize_attachment_filename("dir/.."), None);
        assert_eq!(normalize_attachment_filename("\x00\n"), None);
        assert_eq!(normalize_attachment_filename(""), None);
        let max_ok = "a".repeat(MAX_ATTACHMENT_FILENAME_BYTES);
        assert_eq!(
            normalize_attachment_filename(&max_ok).as_deref(),
            Some(max_ok.as_str())
        );
        let too_long = "a".repeat(MAX_ATTACHMENT_FILENAME_BYTES + 1);
        assert_eq!(normalize_attachment_filename(&too_long), None);

        // Outbound builder omits invalid, empty, overlong and preview filenames.
        let bare = media_inner(
            INNER_IMAGE,
            Some("cap"),
            std::slice::from_ref(&sample_attachment()),
        );
        for bad in [
            None,
            Some("".to_owned()),
            Some(too_long.clone()),
            Some("dir/".to_owned()),
            Some("\x00\n".to_owned()),
        ] {
            let mut attachment = sample_attachment();
            attachment.filename = bad;
            let built = media_inner(INNER_IMAGE, Some("cap"), std::slice::from_ref(&attachment));
            assert_eq!(*built, *bare, "invalid outbound fn must be omitted");
        }
        let mut preview = sample_attachment();
        preview.variant = 1;
        let preview_bare = media_inner(INNER_IMAGE, Some("cap"), std::slice::from_ref(&preview));
        preview.filename = Some("photo.jpg".into());
        assert_eq!(
            *media_inner(INNER_IMAGE, Some("cap"), std::slice::from_ref(&preview)),
            *preview_bare,
            "preview variants never emit fn"
        );
        let mut sanitized = sample_attachment();
        sanitized.filename = Some("../dir/ph\x00oto.jpg".into());
        let built = media_inner(INNER_IMAGE, Some("cap"), std::slice::from_ref(&sanitized));
        let parsed = parse_inner(&built).expect("sanitized parse");
        let InnerPayload::Media(media) = parsed else {
            panic!("media");
        };
        assert_eq!(media.attachments[0].filename.as_deref(), Some("photo.jpg"));

        // Inbound fn validation: valid main only; bad types/lengths/control/
        // empty/preview are ignored without rejecting the frame.
        let build_with_fn = |variant: u8, value: Value| {
            let mut attachment = sample_attachment();
            attachment.variant = variant;
            let mut fields = vec![
                ("aid", Value::Text(attachment.attachment_id.clone())),
                ("v", Value::from(u64::from(attachment.variant))),
                ("obj", Value::Text(attachment.media_id.clone())),
                ("k", Value::Bytes(attachment.content_key.to_vec())),
                ("hdr", Value::Bytes(attachment.header.clone())),
                ("sz", Value::from(attachment.ciphertext_size)),
                ("mime", Value::Text(attachment.mime.clone())),
                ("chunk", Value::from(u64::from(attachment.chunk_bytes))),
                ("chunks", Value::from(u64::from(attachment.chunks))),
                ("fn", value),
            ];
            // Keep fields unique; build inner map directly.
            let _ = &mut fields;
            let att = cbor::canonical_value_map(fields);
            cbor::canonical_map(vec![
                ("t", Value::from(INNER_IMAGE)),
                ("atts", Value::Array(vec![att])),
            ])
        };
        let parse_filename = |bytes: &[u8]| -> Option<String> {
            let parsed = parse_inner_with_meta(bytes).expect("frame must not be rejected");
            let InnerPayload::Media(media) = parsed.payload else {
                panic!("media");
            };
            media.attachments[0].filename.clone()
        };
        assert_eq!(
            parse_filename(&build_with_fn(0, Value::Text("photo.jpg".into()))).as_deref(),
            Some("photo.jpg")
        );
        assert_eq!(parse_filename(&build_with_fn(0, Value::from(5u64))), None);
        assert_eq!(
            parse_filename(&build_with_fn(0, Value::Bytes(b"photo.jpg".to_vec()))),
            None
        );
        assert_eq!(
            parse_filename(&build_with_fn(0, Value::Text(too_long))),
            None
        );
        assert_eq!(
            parse_filename(&build_with_fn(0, Value::Text("bad\nname".into()))),
            None
        );
        assert_eq!(
            parse_filename(&build_with_fn(0, Value::Text(String::new()))),
            None
        );
        assert_eq!(
            parse_filename(&build_with_fn(1, Value::Text("photo.jpg".into()))),
            None,
            "preview fn is not exposed"
        );
        // A v8-style frame without fn still parses with no filename.
        let mut no_fn = sample_attachment();
        no_fn.filename = None;
        let no_fn_bytes = media_inner(INNER_IMAGE, Some("cap"), std::slice::from_ref(&no_fn));
        assert_eq!(parse_filename(&no_fn_bytes), None);

        // Invalid UTF-8 inside fn is dropped as well (frame accepted).
        let mut invalid_utf8_attachment = sample_attachment();
        invalid_utf8_attachment.filename = Some("abcdefghi".into());
        let valid_bytes = media_inner(
            INNER_IMAGE,
            Some("cap"),
            std::slice::from_ref(&invalid_utf8_attachment),
        );
        let needle = b"abcdefghi";
        let position = valid_bytes
            .windows(needle.len())
            .position(|window| window == needle)
            .expect("fn payload");
        let mut invalid_bytes = valid_bytes.to_vec();
        invalid_bytes[position..position + needle.len()]
            .copy_from_slice(&[0xff, 0xfe, 0xfd, 0xfc, 0xfb, 0xfa, 0xf9, 0xf8, 0xf7]);
        assert!(cbor::decode(&invalid_bytes).is_none());
        assert_eq!(parse_filename(&invalid_bytes), None);

        // Invalid UTF-8 outside fn still rejects the frame (fail closed).
        let mut top_level = sample_attachment();
        top_level.filename = None;
        let bytes = media_inner(
            INNER_IMAGE,
            Some("abcdefghi"),
            std::slice::from_ref(&top_level),
        );
        let position = bytes
            .windows(needle.len())
            .position(|window| window == needle)
            .expect("caption payload");
        let mut bad_caption = bytes.to_vec();
        bad_caption[position..position + needle.len()][0] = 0xff;
        assert_eq!(
            parse_inner_with_meta(&bad_caption),
            Err(EnvelopeError::InvalidCbor)
        );
    }

    #[test]
    fn deeply_nested_cbor_is_rejected_without_exhausting_the_stack() {
        for depth in [512usize, 10_000] {
            let mut arrays = vec![0x81u8; depth];
            arrays.push(0x00);
            assert_eq!(
                parse_inner_with_meta(&arrays),
                Err(EnvelopeError::InvalidCbor),
                "nested arrays depth {depth}"
            );

            let mut maps = Vec::with_capacity(depth * 3 + 1);
            for _ in 0..depth {
                maps.extend_from_slice(&[0xa1, 0x00]);
            }
            maps.push(0x00);
            assert_eq!(
                parse_inner_with_meta(&maps),
                Err(EnvelopeError::InvalidCbor),
                "nested maps depth {depth}"
            );
        }
    }

    #[test]
    fn fn_tolerance_accepts_nesting_within_the_depth_limit() {
        let mut attachment = sample_attachment();
        attachment.filename = Some("abcdefghi".into());
        let mut bytes =
            media_inner(INNER_IMAGE, Some("cap"), std::slice::from_ref(&attachment)).to_vec();
        let needle = b"abcdefghi";
        let position = bytes
            .windows(needle.len())
            .position(|window| window == needle)
            .expect("fn payload");
        bytes[position..position + needle.len()]
            .copy_from_slice(&[0xff, 0xfe, 0xfd, 0xfc, 0xfb, 0xfa, 0xf9, 0xf8, 0xf7]);
        assert!(cbor::decode(&bytes).is_none());

        // Add an unknown key holding 255 nested arrays: with the top map this
        // reaches the 256-container limit; the invalid-UTF-8 `fn` must still
        // be sanitized and the frame accepted.
        assert_eq!(bytes[0], 0xa3, "media inner map starts with three entries");
        bytes[0] = 0xa4;
        bytes.extend_from_slice(&[0x61, b'x']);
        bytes.extend(std::iter::repeat_n(0x81u8, 255));
        bytes.push(0x00);
        let parsed = parse_inner_with_meta(&bytes).expect("depth-256 frame");
        let InnerPayload::Media(media) = parsed.payload else {
            panic!("media payload");
        };
        assert_eq!(media.attachments.len(), 1);
        assert_eq!(media.attachments[0].filename, None);
        assert_eq!(media.caption.as_deref(), Some("cap"));
    }

    #[test]
    fn inner_payloads_match_the_contract_shapes() {
        // Hex strings are the inner payloads from the frozen suite-1 vectors.
        assert_eq!(hex::encode(text_inner("hello")), "a261626568656c6c6f617401");
        let id = [0u8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        assert_eq!(
            hex::encode(ack_inner(&[id])),
            "a26174066361636b8150000102030405060708090a0b0c0d0e0f"
        );

        assert_eq!(
            parse_inner(&text_inner("hello")).expect("text"),
            InnerPayload::Text("hello".into())
        );
        assert_eq!(
            parse_inner(&ack_inner(&[id])).expect("ack"),
            InnerPayload::Ack(vec![id])
        );
        let unknown = cbor::canonical_map(vec![("t", Value::from(99u64))]);
        assert_eq!(
            parse_inner(&unknown).expect("unsupported"),
            InnerPayload::Unsupported(99)
        );
    }

    #[test]
    fn inner_text_debug_never_prints_the_text() {
        let payload = InnerPayload::Text("secret words".into());
        let debug = format!("{payload:?}");
        assert!(!debug.contains("secret words"));
        assert!(debug.contains("<redacted>"));
    }

    #[test]
    fn media_inner_round_trips_and_redacts_keys() {
        let attachment = InnerAttachment {
            attachment_id: "att-1".into(),
            variant: 0,
            media_id: "media-1".into(),
            content_key: [0x11; 32],
            header: vec![0x22; crate::media_stream::HEADER_BYTES],
            ciphertext_size: 1024,
            plaintext_sha256: Some([0x33; 32]),
            mime: "image/jpeg".into(),
            width: Some(640),
            height: Some(480),
            duration_ms: None,
            filename: None,
            chunk_bytes: crate::media_stream::CHUNK_BYTES as u32,
            chunks: 1,
        };
        let bytes = media_inner(
            INNER_IMAGE,
            Some("caption"),
            std::slice::from_ref(&attachment),
        );
        let parsed = parse_inner(&bytes).expect("parse");
        let InnerPayload::Media(inner) = parsed else {
            panic!("expected media");
        };
        assert_eq!(inner.kind, INNER_IMAGE);
        assert_eq!(inner.caption.as_deref(), Some("caption"));
        assert_eq!(inner.attachments.len(), 1);
        assert_eq!(inner.attachments[0], attachment);

        let debug = format!("{:?}", InnerPayload::Media(inner));
        assert!(!debug.contains("image/jpeg"));
        assert!(!debug.contains("media-1"));
        assert!(debug.contains("<redacted>"));
    }

    fn sample_attachment() -> InnerAttachment {
        InnerAttachment {
            attachment_id: "att-1".into(),
            variant: 0,
            media_id: "media-1".into(),
            content_key: [0x11; 32],
            header: vec![0x22; crate::media_stream::HEADER_BYTES],
            ciphertext_size: 1024,
            plaintext_sha256: None,
            mime: "image/jpeg".into(),
            width: None,
            height: None,
            duration_ms: None,
            filename: None,
            chunk_bytes: crate::media_stream::CHUNK_BYTES as u32,
            chunks: 1,
        }
    }

    fn sample_profile() -> ProfileFields {
        ProfileFields {
            nickname: Some("Alice".into()),
            avatar_id: Some(7),
        }
    }

    #[test]
    fn text_and_media_inner_carry_profile_round_trip() {
        let profile = sample_profile();
        let bytes = text_inner_with_profile("hello", Some(&profile));
        let parsed = parse_inner_with_meta(&bytes).expect("text");
        assert_eq!(parsed.payload, InnerPayload::Text("hello".into()));
        assert_eq!(parsed.profile, Some(profile.clone()));
        // `parse_inner` drops the profile but returns the same payload.
        assert_eq!(
            parse_inner(&bytes).expect("payload"),
            InnerPayload::Text("hello".into())
        );

        let attachment = sample_attachment();
        let media = media_inner_with_profile(
            INNER_IMAGE,
            Some("cap"),
            std::slice::from_ref(&attachment),
            Some(&profile),
        );
        let parsed = parse_inner_with_meta(&media).expect("media");
        assert!(matches!(parsed.payload, InnerPayload::Media(_)));
        assert_eq!(parsed.profile, Some(profile));
    }

    #[test]
    fn absent_or_empty_profile_fields_add_no_keys() {
        // No profile, or empty fields: byte-identical to the profile-less form.
        let bare = hex::encode(text_inner("hi"));
        assert_eq!(hex::encode(text_inner_with_profile("hi", None)), bare);
        let empty = ProfileFields {
            nickname: None,
            avatar_id: None,
        };
        assert_eq!(
            hex::encode(text_inner_with_profile("hi", Some(&empty))),
            bare
        );
        let empty_nick = ProfileFields {
            nickname: Some(String::new()),
            avatar_id: None,
        };
        assert_eq!(
            hex::encode(text_inner_with_profile("hi", Some(&empty_nick))),
            bare
        );

        // A text frame with neither key parses to an empty profile.
        let parsed = parse_inner_with_meta(&text_inner("hi")).expect("parse");
        assert_eq!(parsed.profile, Some(ProfileFields::default()));

        // One-sided profiles round-trip field by field.
        for profile in [
            ProfileFields {
                nickname: Some("N".into()),
                avatar_id: None,
            },
            ProfileFields {
                nickname: None,
                avatar_id: Some(3),
            },
        ] {
            let parsed =
                parse_inner_with_meta(&text_inner_with_profile("hi", Some(&profile))).expect("p");
            assert_eq!(parsed.profile, Some(profile));
        }
    }

    #[test]
    fn malformed_profile_fields_are_ignored() {
        let base = |field: (&str, Value)| {
            cbor::canonical_map(vec![
                ("b", Value::Text("hi".into())),
                ("t", Value::from(INNER_TEXT)),
                field,
            ])
        };
        // `n` not text, `a` not an integer, and `a` beyond u32 are all dropped.
        for (key, value) in [
            ("n", Value::from(5u64)),
            ("a", Value::Text("x".into())),
            ("a", Value::from(u64::from(u32::MAX) + 1)),
        ] {
            let parsed = parse_inner_with_meta(&base((key, value))).expect("parse");
            assert_eq!(
                parsed.profile,
                Some(ProfileFields::default()),
                "{key} must be ignored"
            );
        }
    }

    #[test]
    fn exp_inner_fields_round_trip_and_outbound_is_whitelisted() {
        let profile = sample_profile();
        let text = text_inner_with_exp("hello", Some(&profile), Some(86_400));
        let parsed = parse_inner_with_meta(&text).expect("text exp");
        assert_eq!(parsed.payload, InnerPayload::Text("hello".into()));
        assert_eq!(parsed.profile, Some(profile.clone()));
        assert_eq!(parsed.exp, Some(86_400));
        let three_days = text_inner_with_exp("hello", Some(&profile), Some(259_200));
        let parsed = parse_inner_with_meta(&three_days).expect("text 3d exp");
        assert_eq!(parsed.exp, Some(259_200));
        assert_ne!(
            three_days,
            text_inner_with_exp("hello", Some(&profile), None)
        );
        assert_eq!(
            parse_inner(&text).expect("payload"),
            InnerPayload::Text("hello".into())
        );

        // Absent/off and non-whitelist outbound values add no key and are
        // byte-identical to the legacy form.
        let bare_text = text_inner("hello");
        for exp in [
            None,
            Some(0),
            Some(1),
            Some(3_600),
            Some(604_801),
            Some(u64::MAX),
        ] {
            assert_eq!(
                text_inner_with_exp("hello", None, exp),
                bare_text,
                "text exp {exp:?}"
            );
        }

        let attachment = sample_attachment();
        let bare_media = media_inner(INNER_IMAGE, Some("cap"), std::slice::from_ref(&attachment));
        for exp in [None, Some(0), Some(3_600), Some(604_801), Some(u64::MAX)] {
            assert_eq!(
                *media_inner_with_exp(
                    INNER_IMAGE,
                    Some("cap"),
                    std::slice::from_ref(&attachment),
                    None,
                    exp,
                ),
                *bare_media,
                "media exp {exp:?}"
            );
        }
        let media = media_inner_with_exp(
            INNER_IMAGE,
            Some("cap"),
            std::slice::from_ref(&attachment),
            Some(&profile),
            Some(604_800),
        );
        let parsed = parse_inner_with_meta(&media).expect("media exp");
        assert_eq!(parsed.exp, Some(604_800));
        let media_3d = media_inner_with_exp(
            INNER_IMAGE,
            Some("cap"),
            std::slice::from_ref(&attachment),
            None,
            Some(259_200),
        );
        assert_eq!(
            parse_inner_with_meta(&media_3d).expect("media 3d").exp,
            Some(259_200)
        );
        assert!(matches!(parsed.payload, InnerPayload::Media(_)));
        assert_eq!(parsed.profile, Some(profile.clone()));

        // With profile and expiry, canonical key order is fixed by encoded
        // key bytes: single-char keys, then "exp", then "atts".
        let decoded = cbor::decode(&media).expect("decode media");
        let Value::Map(entries) = decoded else {
            panic!("media inner is a map");
        };
        let keys: Vec<_> = entries
            .iter()
            .map(|(key, _)| match key {
                Value::Text(text) => text.as_str(),
                _ => panic!("text key"),
            })
            .collect();
        assert_eq!(keys, ["a", "b", "n", "t", "exp", "atts"]);
    }

    #[test]
    fn reply_inner_fields_round_trip_and_unreferenced_bytes_are_unchanged() {
        let profile = sample_profile();
        let reply_id = [0x5Au8; MESSAGE_ID_BYTES];
        let attachment = sample_attachment();

        // Text: explicit reference round-trips; absent reference stays
        // byte-identical to the pre-reply encoder.
        assert_eq!(
            text_inner_with_reply("hello", Some(&profile), Some(86_400), None),
            text_inner_with_exp("hello", Some(&profile), Some(86_400))
        );
        assert_eq!(text_inner_with_reply("hello", None, None, None), text_inner("hello"));
        let text = text_inner_with_reply("hello", Some(&profile), Some(86_400), Some(&reply_id));
        let parsed = parse_inner_with_meta(&text).expect("text reply");
        assert_eq!(parsed.payload, InnerPayload::Text("hello".into()));
        assert_eq!(parsed.profile, Some(profile.clone()));
        assert_eq!(parsed.exp, Some(86_400));
        assert_eq!(parsed.reply_to, Some(reply_id));
        assert_eq!(
            parse_inner(&text).expect("payload"),
            InnerPayload::Text("hello".into())
        );

        // Media: explicit reference round-trips; absent reference stays
        // byte-identical; the returned buffer is `Zeroizing`.
        assert_eq!(
            *media_inner_with_reply(
                INNER_IMAGE,
                Some("cap"),
                std::slice::from_ref(&attachment),
                Some(&profile),
                Some(604_800),
                None,
            ),
            *media_inner_with_exp(
                INNER_IMAGE,
                Some("cap"),
                std::slice::from_ref(&attachment),
                Some(&profile),
                Some(604_800),
            )
        );
        let bare_media = media_inner(INNER_IMAGE, Some("cap"), std::slice::from_ref(&attachment));
        assert_eq!(
            *media_inner_with_reply(
                INNER_IMAGE,
                Some("cap"),
                std::slice::from_ref(&attachment),
                None,
                None,
                None,
            ),
            *bare_media
        );
        let media: Zeroizing<Vec<u8>> = media_inner_with_reply(
            INNER_IMAGE,
            Some("cap"),
            std::slice::from_ref(&attachment),
            Some(&profile),
            Some(604_800),
            Some(&reply_id),
        );
        let parsed = parse_inner_with_meta(&media).expect("media reply");
        assert!(matches!(parsed.payload, InnerPayload::Media(_)));
        assert_eq!(parsed.profile, Some(profile));
        assert_eq!(parsed.exp, Some(604_800));
        assert_eq!(parsed.reply_to, Some(reply_id));

        // Canonical key order includes `r` among the single-character keys.
        let decoded = cbor::decode(&media).expect("decode media");
        let Value::Map(entries) = decoded else {
            panic!("media inner is a map");
        };
        let keys: Vec<_> = entries
            .iter()
            .map(|(key, _)| match key {
                Value::Text(text) => text.as_str(),
                _ => panic!("text key"),
            })
            .collect();
        assert_eq!(keys, ["a", "b", "n", "r", "t", "exp", "atts"]);
    }

    #[test]
    fn malformed_or_duplicate_reply_fields_are_ignored() {
        let valid = [0x7Au8; MESSAGE_ID_BYTES];
        let other = [0x7Bu8; MESSAGE_ID_BYTES];
        let with_reply = |reply: Value| {
            cbor::canonical_map(vec![
                ("b", Value::Text("hi".into())),
                ("t", Value::from(INNER_TEXT)),
                ("r", reply),
            ])
        };

        // One malformed `r` never rejects the frame; body/profile/exp remain.
        let parsed = parse_inner_with_meta(&with_reply(Value::Bytes(valid.to_vec())))
            .expect("valid reply");
        assert_eq!(parsed.reply_to, Some(valid));
        for bad in [
            Value::Bytes(Vec::new()),
            Value::Bytes(vec![1; MESSAGE_ID_BYTES - 1]),
            Value::Bytes(vec![1; MESSAGE_ID_BYTES + 1]),
            Value::Text("hi".into()),
            Value::Integer(1.into()),
            Value::Null,
        ] {
            let parsed = parse_inner_with_meta(&with_reply(bad.clone()))
                .expect("malformed r must not reject the frame");
            assert_eq!(parsed.reply_to, None, "bad r={bad:?}");
            assert_eq!(parsed.payload, InnerPayload::Text("hi".into()));
        }
        let with_meta = cbor::canonical_map(vec![
            ("b", Value::Text("hi".into())),
            ("t", Value::from(INNER_TEXT)),
            ("n", Value::Text("Bob".into())),
            ("a", Value::from(3u64)),
            ("exp", Value::from(86_400u64)),
            ("r", Value::Bytes(vec![1; MESSAGE_ID_BYTES - 1])),
        ]);
        let parsed = parse_inner_with_meta(&with_meta).expect("malformed r meta");
        assert_eq!(parsed.reply_to, None);
        assert_eq!(
            parsed.profile,
            Some(ProfileFields {
                nickname: Some("Bob".into()),
                avatar_id: Some(3),
            })
        );
        assert_eq!(parsed.exp, Some(86_400));

        // Duplicate `r` entries always yield None, even when the first is valid
        // or the other is malformed.
        let duplicate = cbor::canonical_map(vec![
            ("b", Value::Text("hi".into())),
            ("t", Value::from(INNER_TEXT)),
            ("r", Value::Bytes(valid.to_vec())),
            ("r", Value::Bytes(other.to_vec())),
        ]);
        assert_eq!(
            parse_inner_with_meta(&duplicate).expect("dup").reply_to,
            None
        );
        let duplicate_second_bad = cbor::canonical_map(vec![
            ("b", Value::Text("hi".into())),
            ("t", Value::from(INNER_TEXT)),
            ("r", Value::Bytes(valid.to_vec())),
            ("r", Value::Text("bad".into())),
        ]);
        assert_eq!(
            parse_inner_with_meta(&duplicate_second_bad)
                .expect("dup bad")
                .reply_to,
            None
        );
        let duplicate_first_bad = cbor::canonical_map(vec![
            ("b", Value::Text("hi".into())),
            ("t", Value::from(INNER_TEXT)),
            ("r", Value::Bytes(vec![1])),
            ("r", Value::Bytes(valid.to_vec())),
        ]);
        assert_eq!(
            parse_inner_with_meta(&duplicate_first_bad)
                .expect("bad then valid")
                .reply_to,
            None
        );

        // Ack and unknown inner kinds ignore `r` entirely.
        let ack = cbor::canonical_map(vec![
            ("t", Value::from(INNER_CONTROL)),
            ("ack", Value::Array(vec![Value::Bytes(valid.to_vec())])),
            ("r", Value::Bytes(valid.to_vec())),
        ]);
        let parsed = parse_inner_with_meta(&ack).expect("ack");
        assert!(matches!(parsed.payload, InnerPayload::Ack(_)));
        assert_eq!(parsed.reply_to, None);
        let unknown = cbor::canonical_map(vec![
            ("t", Value::from(99u64)),
            ("r", Value::Bytes(valid.to_vec())),
        ]);
        let parsed = parse_inner_with_meta(&unknown).expect("unknown");
        assert_eq!(parsed.payload, InnerPayload::Unsupported(99));
        assert_eq!(parsed.reply_to, None);
    }

    #[test]
    fn parsed_inner_debug_redacts_reply_id_and_zeroize_clears_it() {
        use zeroize::Zeroize as _;

        let reply_id = [0xABu8; MESSAGE_ID_BYTES];
        let mut parsed = ParsedInner {
            payload: InnerPayload::Text("secret body".into()),
            profile: Some(sample_profile()),
            exp: Some(86_400),
            reply_to: Some(reply_id),
        };
        let debug = format!("{parsed:?}");
        assert!(!debug.contains("secret body"), "{debug}");
        assert!(!debug.contains("Alice"), "{debug}");
        assert!(!debug.contains("171, 171"), "{debug}");
        assert!(
            !debug.contains("q6urq6urq6urq6urq6urqw"),
            "base64url reply id leaked: {debug}"
        );
        assert!(debug.contains("reply_to: Some(\"<id>\")"), "{debug}");
        parsed.zeroize();
        assert_eq!(parsed.reply_to, None);
        assert!(parsed.payload == InnerPayload::Text(String::new()));
    }

    #[test]
    fn inbound_exp_is_bounded_and_malformed_values_are_ignored() {
        let with = |kind: u64, value: Option<Value>| {
            let mut pairs = vec![("t", Value::from(kind)), ("b", Value::Text("hi".into()))];
            if let Some(value) = value {
                pairs.push(("exp", value));
            }
            cbor::canonical_map(pairs)
        };
        for (raw, expected) in [
            (1u64, Some(1)),
            (86_400, Some(86_400)),
            (259_200, Some(259_200)),
            (604_800, Some(604_800)),
            (604_801, Some(604_800)),
            (u64::MAX, Some(604_800)),
        ] {
            let parsed =
                parse_inner_with_meta(&with(INNER_TEXT, Some(Value::from(raw)))).expect("text");
            assert_eq!(parsed.exp, expected, "raw={raw}");
            assert_eq!(parsed.payload, InnerPayload::Text("hi".into()));
        }
        for bad in [
            Value::from(0u64),
            Value::from(-1i64),
            Value::Text("86400".into()),
            Value::Float(86_400.0),
            Value::Bytes(vec![1]),
            Value::Bool(true),
        ] {
            let parsed = parse_inner_with_meta(&with(INNER_TEXT, Some(bad.clone())))
                .expect("bad exp must not reject the frame");
            assert_eq!(parsed.exp, None, "value={bad:?}");
            assert_eq!(parsed.payload, InnerPayload::Text("hi".into()));
        }

        let control = cbor::canonical_map(vec![
            ("t", Value::from(INNER_CONTROL)),
            (
                "ack",
                Value::Array(vec![Value::Bytes(vec![1; MESSAGE_ID_BYTES])]),
            ),
            ("exp", Value::from(86_400u64)),
        ]);
        let parsed = parse_inner_with_meta(&control).expect("control");
        assert!(matches!(parsed.payload, InnerPayload::Ack(_)));
        assert_eq!(parsed.exp, None);

        let unknown = cbor::canonical_map(vec![
            ("t", Value::from(99u64)),
            ("exp", Value::from(86_400u64)),
        ]);
        let parsed = parse_inner_with_meta(&unknown).expect("unsupported");
        assert_eq!(parsed.payload, InnerPayload::Unsupported(99));
        assert_eq!(parsed.exp, None);

        let media = cbor::canonical_map(vec![
            ("t", Value::from(INNER_IMAGE)),
            ("atts", Value::Array(vec![])),
            ("exp", Value::from(604_801u64)),
        ]);
        assert_eq!(
            parse_inner_with_meta(&media).expect("media").exp,
            Some(604_800)
        );
        let media_3d = cbor::canonical_map(vec![
            ("t", Value::from(INNER_IMAGE)),
            ("atts", Value::Array(vec![])),
            ("exp", Value::from(259_200u64)),
        ]);
        assert_eq!(
            parse_inner_with_meta(&media_3d).expect("media 3d").exp,
            Some(259_200)
        );
    }

    #[test]
    fn unknown_inner_keys_are_still_tolerated_with_profile() {
        let bytes = cbor::canonical_map(vec![
            ("b", Value::Text("hi".into())),
            ("t", Value::from(INNER_TEXT)),
            ("zz", Value::from(1u64)),
            ("n", Value::Text("Bob".into())),
        ]);
        let parsed = parse_inner_with_meta(&bytes).expect("parse");
        assert_eq!(parsed.payload, InnerPayload::Text("hi".into()));
        assert_eq!(
            parsed.profile,
            Some(ProfileFields {
                nickname: Some("Bob".into()),
                avatar_id: None,
            })
        );
    }

    #[test]
    fn control_frames_never_carry_profile() {
        let id = [1u8; MESSAGE_ID_BYTES];
        let bytes = cbor::canonical_map(vec![
            ("t", Value::from(INNER_CONTROL)),
            ("ack", Value::Array(vec![Value::Bytes(id.to_vec())])),
            ("n", Value::Text("ignored".into())),
            ("a", Value::from(1u64)),
        ]);
        let parsed = parse_inner_with_meta(&bytes).expect("parse");
        assert!(parsed.profile.is_none());
    }

    #[test]
    fn profile_debug_redacts_nickname() {
        let profile = sample_profile();
        assert!(!format!("{profile:?}").contains("Alice"));
        assert!(format!("{profile:?}").contains("<redacted>"));

        let parsed = ParsedInner {
            payload: InnerPayload::Text("body".into()),
            profile: Some(profile),
            exp: None,
            reply_to: None,
        };
        let debug = format!("{parsed:?}");
        assert!(!debug.contains("Alice"));
        assert!(!debug.contains("body"));
    }

    #[test]
    fn decode_rejects_signatures_unknown_fields_and_trailing_bytes() {
        let signed = cbor::canonical_map(vec![
            ("v", Value::from(1u64)),
            ("sig", Value::Bytes(vec![0u8; 64])),
        ]);
        assert_eq!(decode(&signed), Err(EnvelopeError::SignatureNotAllowed));

        let unknown =
            cbor::canonical_map(vec![("v", Value::from(1u64)), ("zz", Value::from(1u64))]);
        assert_eq!(decode(&unknown), Err(EnvelopeError::UnknownField));

        let missing = cbor::canonical_map(vec![("v", Value::from(1u64))]);
        assert_eq!(decode(&missing), Err(EnvelopeError::MissingField));

        let eph = encoded_public(&k256::SecretKey::from_slice(&[0x22u8; 32]).expect("key"));
        let envelope = Envelope {
            header: EnvelopeHeader {
                v: PROTOCOL_VERSION,
                suite: SUITE_V1,
                kind: KIND_TEXT,
                from: "a".into(),
                to: "b".into(),
                id: [0u8; MESSAGE_ID_BYTES],
                ts: 1,
                eph,
                nonce: [0u8; NONCE_BYTES],
            },
            ct: vec![0u8; 16],
        };
        let mut trailing = encode(&envelope);
        trailing.push(0x00);
        assert_eq!(decode(&trailing), Err(EnvelopeError::InvalidCbor));
    }
}
