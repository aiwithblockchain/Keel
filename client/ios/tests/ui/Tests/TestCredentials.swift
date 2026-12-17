import Foundation

enum TestCredentials {
    private static func required(_ key: String) -> String {
        guard let value = ProcessInfo.processInfo.environment[key],
              !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            fatalError("\(key) is required; export it before running UI tests")
        }
        return value
    }

    private static func optional(_ key: String) -> String? {
        guard let value = ProcessInfo.processInfo.environment[key] else {
            return nil
        }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    static var master: String { required("KEEL_TEST_PASSWORD") }
    static var changed: String { required("KEEL_TEST_NEW_PASSWORD") }
    static var duress: String { required("KEEL_TEST_DURESS") }

    /// Device-bound nickname (for example "iOS 模拟器 444E4F41" or
    /// "iOS 真机 <device>"). Required; there is no shared fixed nickname.
    static var nickname: String { required("KEEL_TEST_NICKNAME") }

    /// Explicit opt-in for creating a new identity through the onboarding UI.
    /// Default false: reuse this device's existing account, or restore its
    /// recorded phrase when supplied. Set `KEEL_TEST_CREATE_ACCOUNT=1` only
    /// when the run's acceptance checklist calls for a fresh install and a new
    /// account (for example the centralized acceptance pass).
    static var createAccountAllowed: Bool {
        optional("KEEL_TEST_CREATE_ACCOUNT") == "1"
    }

    /// Optional per-device recorded recovery phrase used to restore this
    /// device's own account from a clean install through the import UI. It is
    /// read only from the process environment (`KEEL_TEST_RECOVERY_PHRASE`) or
    /// an owner-only protected file path (`KEEL_TEST_MNEMONIC_FILE`) and is
    /// never printed, logged, written or embedded in failure output. Devices
    /// never share a phrase.
    static var recoveryPhrase: String? {
        if let path = optional("KEEL_TEST_MNEMONIC_FILE") {
            return readOwnerOnlyFile(path, key: "KEEL_TEST_MNEMONIC_FILE")
        }
        return optional("KEEL_TEST_RECOVERY_PHRASE")
    }

    /// Optional per-device phrase for import-flow tests. When provided it must
    /// be independent to this device; otherwise import tests generate a fresh
    /// in-memory BIP-39 phrase per run. Reads the process environment only.
    static var importPhrase: String? {
        optional("KEEL_TEST_IMPORT_PHRASE") ?? recoveryPhrase
    }

    /// Reads a recovery phrase from an owner-only file. Permission, existence,
    /// readability and emptiness failures are explicit and never echo the file
    /// contents.
    private static func readOwnerOnlyFile(_ path: String, key: String) -> String {
        let fileManager = FileManager.default
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: path, isDirectory: &isDirectory),
              !isDirectory.boolValue else {
            fatalError("\(key) does not point to a regular file")
        }
        let attributes: [FileAttributeKey: Any]
        do {
            attributes = try fileManager.attributesOfItem(atPath: path)
        } catch {
            fatalError("\(key) could not be inspected")
        }
        if let permissions = attributes[.posixPermissions] as? NSNumber {
            guard permissions.intValue & 0o077 == 0 else {
                fatalError("\(key) must be readable only by its owner (chmod 600)")
            }
        } else {
            fatalError("\(key) permissions could not be verified")
        }
        guard fileManager.isReadableFile(atPath: path) else {
            fatalError("\(key) is not readable")
        }
        let raw: String
        do {
            raw = try String(contentsOfFile: path, encoding: .utf8)
        } catch {
            fatalError("\(key) could not be read")
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            fatalError("\(key) is empty")
        }
        return trimmed
    }
}
