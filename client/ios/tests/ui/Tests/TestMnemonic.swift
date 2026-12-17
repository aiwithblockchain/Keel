import CryptoKit
import Foundation
import Security

/// Test-only BIP-39 mnemonic generator.
///
/// Import-flow suites generate a fresh, valid English mnemonic in memory per
/// test run: entropy comes from `SecRandomCopyBytes` (the OS CSPRNG) and the
/// trailing checksum bits come from SHA-256 (CryptoKit). A device's own
/// recorded phrase may be supplied through the test environment instead; in
/// either case the phrase is never printed, logged, persisted or embedded in
/// failure output.
enum TestMnemonic {
    private static let validWordCounts: Set<Int> = [12, 15, 18, 21, 24]

    private static let indexByWord: [String: Int] = {
        var map: [String: Int] = [:]
        map.reserveCapacity(BIP39EnglishWordlist.words.count)
        for (index, word) in BIP39EnglishWordlist.words.enumerated() {
            map[word] = index
        }
        return map
    }()

    /// Fresh valid BIP-39 words (12 or 24 words for the import suite), drawn
    /// from OS CSPRNG entropy and encoded with a SHA-256 checksum.
    static func freshWords(count: Int = 12) -> [String] {
        precondition(validWordCounts.contains(count), "unsupported BIP-39 word count")
        let totalBits = count * 11
        let checksumBits = totalBits / 33
        let entropyBits = totalBits - checksumBits
        let entropyByteCount = entropyBits / 8

        var entropy = [UInt8](repeating: 0, count: entropyByteCount)
        let byteCount = entropy.count
        let status = entropy.withUnsafeMutableBytes { buffer in
            SecRandomCopyBytes(kSecRandomDefault, byteCount, buffer.baseAddress!)
        }
        precondition(status == errSecSuccess, "system CSPRNG unavailable")
        return encode(entropy: entropy, checksumBits: checksumBits)
    }

    /// Words for an import test of `count` words. When the device operator
    /// supplied an independent per-device phrase through the process
    /// environment and it matches the requested length, that phrase is used;
    /// otherwise a fresh mnemonic is generated in memory for this run. The
    /// configured phrase is never echoed anywhere.
    static func wordsForImport(count: Int) -> [String] {
        if let configured = TestCredentials.importPhrase {
            let configuredWords = configured
                .split(whereSeparator: { $0.isWhitespace })
                .map(String.init)
            if configuredWords.count == count {
                precondition(
                    isValid(configuredWords),
                    "configured per-device import phrase is not a valid BIP-39 mnemonic"
                )
                return configuredWords
            }
        }
        return freshWords(count: count)
    }

    /// Validates word membership, length and the BIP-39 checksum without
    /// exposing the phrase in any message.
    static func isValid(_ words: [String]) -> Bool {
        guard validWordCounts.contains(words.count) else {
            return false
        }
        var bits: [Int] = []
        bits.reserveCapacity(words.count * 11)
        for word in words {
            guard let index = indexByWord[word] else {
                return false
            }
            for shift in stride(from: 10, through: 0, by: -1) {
                bits.append((index >> shift) & 1)
            }
        }
        let totalBits = bits.count
        let checksumBits = totalBits / 33
        let entropyBits = totalBits - checksumBits
        let entropyByteCount = entropyBits / 8
        var entropy = [UInt8](repeating: 0, count: entropyByteCount)
        for bitIndex in 0..<entropyBits where bits[bitIndex] == 1 {
            entropy[bitIndex / 8] |= UInt8(1 << (7 - (bitIndex % 8)))
        }
        let digest = Array(SHA256.hash(data: Data(entropy)))
        for offset in 0..<checksumBits {
            let expected = (digest[0] >> (7 - offset)) & 1
            if bits[entropyBits + offset] != expected {
                return false
            }
        }
        return true
    }

    private static func encode(entropy: [UInt8], checksumBits: Int) -> [String] {
        let entropyBits = entropy.count * 8
        let digest = Array(SHA256.hash(data: Data(entropy)))
        var bits: [Int] = []
        bits.reserveCapacity(entropyBits + checksumBits)
        for byte in entropy {
            for shift in stride(from: 7, through: 0, by: -1) {
                bits.append(Int((byte >> shift) & 1))
            }
        }
        for offset in 0..<checksumBits {
            bits.append(Int((digest[0] >> (7 - offset)) & 1))
        }
        var words: [String] = []
        words.reserveCapacity(bits.count / 11)
        var index = 0
        while index < bits.count {
            var value = 0
            for offset in 0..<11 {
                value = (value << 1) | bits[index + offset]
            }
            words.append(BIP39EnglishWordlist.words[value])
            index += 11
        }
        precondition(isValid(words), "generated BIP-39 mnemonic failed self-check")
        return words
    }
}
