import XCTest

/// Keyboard-only, read-back-verified typing shared by the UI test suites.
///
/// Every character is typed through the keyboard and read back from the field;
/// a dropped keystroke is retyped, and the whole string is re-entered (up to
/// three passes) when a pass does not hold. Nothing assigns `value` directly,
/// so a passing check proves the characters reached the DOM the way a user
/// enters them. Secrets never reach a log: `masked` keeps only the length.
enum TypedInput {
    /// What a field's `value` reads as after `count` characters were typed.
    /// Password fields mask each character (the mask glyph is host-defined, so
    /// only the length is trusted); plain fields return their text. A dropped
    /// or doubled keystroke shows up as a length (or content) mismatch, which
    /// is the whole point.
    static func valueHolds(
        _ value: String,
        count: Int,
        plaintext: String,
        secret: Bool
    ) -> Bool {
        if secret {
            if value.count == count {
                return true
            }
            // Some hosts surface the plaintext; accept that form too.
            return value == plaintext
        }
        return value == plaintext
    }

    static func fieldValue(_ field: XCUIElement) -> String {
        (field.value as? String) ?? ""
    }

    /// Length-only stand-in for a secret value, so failure messages never carry
    /// the password itself.
    static func masked(_ value: String) -> String {
        String(repeating: "•", count: value.count)
    }

    private static func takeFocus(_ field: XCUIElement) -> Bool {
        for _ in 0..<3 {
            field.tap()
            let focus = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "hasKeyboardFocus == true"),
                object: field
            )
            if XCTWaiter.wait(for: [focus], timeout: 3) == .completed {
                return true
            }
        }
        return false
    }

    /// Empties the field through the keyboard (never by assigning a value).
    private static func clearField(_ field: XCUIElement) {
        let current = fieldValue(field)
        guard !current.isEmpty else {
            return
        }
        field.tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count))
    }

    /// Types the text through the keyboard and proves it reached the DOM.
    /// Returns false only after the third failed pass, so callers can fail with
    /// their own context instead of silently proceeding on partial input.
    @discardableResult
    static func typeVerified(
        _ field: XCUIElement,
        _ text: String,
        label: String,
        secret: Bool,
        perCharacter: Bool = true
    ) -> Bool {
        for _ in 1...3 {
            guard takeFocus(field) else {
                XCTFail("\(label): field did not take keyboard focus")
                return false
            }
            clearField(field)

            var typed = ""
            var passHolds = true
            for character in text {
                typed.append(character)
                if perCharacter {
                    field.typeText(String(character))
                    // Let the DOM apply the keystroke before reading it back;
                    // slow hosts sometimes report the previous value.
                    Thread.sleep(forTimeInterval: 0.05)
                    if !valueHolds(
                        fieldValue(field), count: typed.count, plaintext: typed, secret: secret
                    ) {
                        // One keystroke may have been dropped; retype it once.
                        field.typeText(String(character))
                        Thread.sleep(forTimeInterval: 0.05)
                    }
                    if !valueHolds(
                        fieldValue(field), count: typed.count, plaintext: typed, secret: secret
                    ) {
                        passHolds = false
                        break
                    }
                }
            }
            if !perCharacter {
                field.typeText(text)
            }
            Thread.sleep(forTimeInterval: 0.05)
            if passHolds && valueHolds(
                fieldValue(field), count: text.count, plaintext: text, secret: secret
            ) {
                return true
            }
        }
        return false
    }
}
