//! Shared spam-preview filter spec (mirrored by `packages/contracts`).
//!
//! The table and vectors are verified against the TypeScript package by
//! `packages/contracts/scripts/check-contracts.mjs`; the kernel computes
//! `MessageRequest::filtered` with [`is_possible_spam`].

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SpamFilterTable {
    pub keywords: &'static [&'static str],
    pub domains: &'static [&'static str],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SpamFilterVector {
    pub preview: Option<&'static str>,
    pub filtered: bool,
}

/// v1 minimal zh/en table; extending it means replacing the table, never the
/// matcher.
pub const SPAM_FILTER_TABLE: SpamFilterTable = SpamFilterTable {
    keywords: &[
        "gift card",
        "casino",
        "crypto giveaway",
        "礼品卡",
        "刷单",
        "博彩",
    ],
    domains: &["bit.ly"],
};

/// Cases verified against both the Rust and TypeScript matchers.
pub const SPAM_FILTER_VECTORS: &[SpamFilterVector] = &[
    SpamFilterVector {
        preview: None,
        filtered: false,
    },
    SpamFilterVector {
        preview: Some(""),
        filtered: false,
    },
    SpamFilterVector {
        preview: Some("   "),
        filtered: false,
    },
    SpamFilterVector {
        preview: Some("hello there"),
        filtered: false,
    },
    SpamFilterVector {
        preview: Some("GIFT CARD please"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("casino night"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("crypto giveaway"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("礼品卡 送"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("刷单返现"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("博彩网站"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("visit https://bit.ly/abc"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("evil.bit.ly/x"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("BIT.LY/x"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("hello bit.ly"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("bit.ly.evil.com"),
        filtered: false,
    },
    SpamFilterVector {
        preview: Some("notbit.ly"),
        filtered: false,
    },
    SpamFilterVector {
        preview: Some("a.b.com1"),
        filtered: false,
    },
    SpamFilterVector {
        preview: Some("gift  card"),
        filtered: false,
    },
    SpamFilterVector {
        preview: Some("bit.ly."),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("a-b.bit.ly"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("foo_bar.bit.ly"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("bit.ly123"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("not-bit.ly"),
        filtered: false,
    },
    SpamFilterVector {
        preview: Some("x.bit.ly and safe.example.com"),
        filtered: true,
    },
    SpamFilterVector {
        preview: Some("safe.example.com and other.org"),
        filtered: false,
    },
];

/// Case-insensitive keyword substring or URL-hostname domain match.
/// Missing/blank previews never match.
pub fn is_possible_spam(preview: Option<&str>, table: &SpamFilterTable) -> bool {
    let Some(preview) = preview else {
        return false;
    };
    let text = preview.trim().to_lowercase();
    if text.is_empty() {
        return false;
    }
    let keywords: Vec<String> = table
        .keywords
        .iter()
        .map(|keyword| keyword.trim().to_lowercase())
        .filter(|keyword| !keyword.is_empty())
        .collect();
    if keywords.iter().any(|keyword| text.contains(keyword)) {
        return true;
    }
    let domains: Vec<String> = table
        .domains
        .iter()
        .map(|domain| domain.trim().to_lowercase())
        .filter(|domain| !domain.is_empty())
        .collect();
    if domains.is_empty() {
        return false;
    }
    hostnames(&text).iter().any(|host| {
        domains
            .iter()
            .any(|domain| host == domain || host.ends_with(&format!(".{domain}")))
    })
}

fn is_label_byte(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
}

fn is_alnum_byte(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit()
}

/// Parses one hostname label ending in `.`; returns the index after the dot.
fn parse_label(bytes: &[u8], start: usize) -> Option<usize> {
    if start >= bytes.len() || !is_alnum_byte(bytes[start]) {
        return None;
    }
    let mut end = start;
    while end < bytes.len() && is_label_byte(bytes[end]) {
        end += 1;
    }
    while end > start && bytes[end - 1] == b'-' {
        end -= 1;
    }
    if end >= bytes.len() || bytes[end] != b'.' {
        return None;
    }
    Some(end + 1)
}

/// Mirrors `/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}/g` over the
/// lowercased preview, returning non-overlapping leftmost hostnames.
fn hostnames(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut hosts = Vec::new();
    let mut index = 0usize;
    while index < bytes.len() {
        let mut label_start = index;
        let mut labels = 0usize;
        let mut tld_start = None;
        loop {
            let Some(after_dot) = parse_label(bytes, label_start) else {
                break;
            };
            labels += 1;
            let mut tld_end = after_dot;
            while tld_end < bytes.len() && bytes[tld_end].is_ascii_lowercase() {
                tld_end += 1;
            }
            if tld_end.saturating_sub(after_dot) >= 2 {
                tld_start = Some((after_dot, tld_end));
                // A longer label chain may still follow the TLD; keep trying.
            }
            label_start = after_dot;
        }
        if labels > 0 {
            if let Some((_, tld_end)) = tld_start {
                let matched = String::from_utf8_lossy(&bytes[index..tld_end]).into_owned();
                hosts.push(matched);
                index = tld_end;
                continue;
            }
        }
        index += 1;
    }
    hosts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_vectors_match_expected_verdicts() {
        for vector in SPAM_FILTER_VECTORS {
            assert_eq!(
                is_possible_spam(vector.preview, &SPAM_FILTER_TABLE),
                vector.filtered,
                "{:?}",
                vector.preview
            );
        }
    }

    #[test]
    fn custom_domain_rules_and_hostname_boundaries_hold() {
        let table = SpamFilterTable {
            keywords: &[],
            domains: &["bit.ly"],
        };
        assert!(is_possible_spam(Some("go.to.bit.ly/x"), &table));
        assert!(!is_possible_spam(Some("bit.ly.evil.com"), &table));
        assert!(!is_possible_spam(Some("notbit.ly"), &table));
        assert!(!is_possible_spam(Some("a.b.com1"), &table));
        assert!(!is_possible_spam(Some("a.b.com"), &table));
    }
}
