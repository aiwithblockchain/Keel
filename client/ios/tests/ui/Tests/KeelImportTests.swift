import XCTest

/// Drives the import branch of onboarding with the fixed BIP-39 vector the
/// Android acceptance suite uses: a checksum failure, then a successful
/// import, then a lock/unlock with the import password.
final class KeelImportTests: XCTestCase {
    private var app: XCUIApplication!
    private let appBundleId = "com.huaxia.keel"
    private let password = "importpass123"
    /// Android acceptance lib.mjs TEST_MNEMONIC: valid BIP-39 checksum.
    private let vector =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    /// The same words with the checksum word replaced: every word is in the
    /// BIP-39 list and the count is valid, so only the checksum can reject it.
    private let badChecksum =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon"

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: appBundleId)
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let create = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Create new identity")
        ).firstMatch
        XCTAssertTrue(
            create.waitForExistence(timeout: 30),
            "expected a clean install to reach onboarding, got:\n\(app.debugDescription)"
        )
    }

    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func tap(_ label: String, timeout: TimeInterval = 15) {
        let exact = app.buttons[label]
        if exact.waitForExistence(timeout: 3) {
            exact.tap()
            return
        }
        let any = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", label)
        ).firstMatch
        if any.waitForExistence(timeout: timeout) {
            any.tap()
            return
        }
        XCTFail("missing control: \(label)\n\(app.debugDescription)")
    }

    private func waitForStaticText(_ label: String, timeout: TimeInterval = 15) {
        XCTAssertTrue(
            app.staticTexts[label].waitForExistence(timeout: timeout),
            "missing text: \(label)\n\(app.debugDescription)"
        )
    }

    private func dismissKeyboard() {
        let done = app.buttons["Done"]
        if done.waitForExistence(timeout: 2), done.isHittable {
            done.tap()
        } else {
            let localizedDone = app.buttons["完成"]
            if localizedDone.waitForExistence(timeout: 2), localizedDone.isHittable {
                localizedDone.tap()
            }
        }
        let keyboard = app.keyboards.firstMatch
        let gone = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"),
            object: keyboard
        )
        _ = XCTWaiter.wait(for: [gone], timeout: 5)
    }

    private func typeText(_ field: XCUIElement, _ text: String) {
        for _ in 0..<3 {
            field.tap()
            let focus = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "hasKeyboardFocus == true"),
                object: field
            )
            if XCTWaiter.wait(for: [focus], timeout: 3) == .completed {
                field.typeText(text)
                return
            }
        }
        XCTFail("field did not take keyboard focus\n\(app.debugDescription)")
    }

    private func importField() -> XCUIElement {
        let area = app.textViews.firstMatch
        if area.waitForExistence(timeout: 5) {
            return area
        }
        // A one-line variant would surface as a text field; keep the fallback
        // so a future layout change fails on the assertion, not on confusion.
        let line = app.textFields.firstMatch
        if line.waitForExistence(timeout: 5) {
            return line
        }
        XCTFail("recovery phrase field missing\n\(app.debugDescription)")
        return area
    }

    private func openImportPage() {
        tap("Import recovery phrase")
        // The first visit opens the terms gate; accepting it persists for the
        // rest of the onboarding session.
        let agree = app.buttons["Agree and continue"]
        if agree.waitForExistence(timeout: 5) {
            agree.tap()
        }
        XCTAssertTrue(
            importField().waitForExistence(timeout: 10),
            "import page did not appear\n\(app.debugDescription)"
        )
    }

    func testImportFlow() throws {
        shot("i01-onboarding-root")

        // --- wrong checksum ------------------------------------------------
        openImportPage()
        let field = importField()
        typeText(field, badChecksum)
        dismissKeyboard()
        shot("i02-checksum-entered")
        tap("Continue")
        // vault_validate_mnemonic reports reason=checksum (see keel-core
        // classify_recovery_phrase); the shared UI maps that to this copy, not
        // to the INVALID_INPUT path.
        waitForStaticText(
            "The recovery phrase didn’t check out. Check the word order.",
            timeout: 15
        )
        shot("i03-checksum-rejected")

        // --- valid vector --------------------------------------------------
        tap("Back")
        waitForStaticText("Create or import", timeout: 15)
        openImportPage()
        typeText(importField(), vector)
        dismissKeyboard()
        tap("Continue")

        waitForStaticText("Set a local password", timeout: 15)
        let passwordFields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(
            passwordFields.count, 2,
            "expected two password fields, got \(passwordFields.count)"
        )
        typeText(passwordFields[0], password)
        typeText(passwordFields[1], password)
        dismissKeyboard()
        shot("i04-password-filled")
        tap("Continue")

        waitForStaticText("You’re set", timeout: 40)
        shot("i05-imported")
        tap("Start")
        waitForStaticText("Unlocked", timeout: 15)
        shot("i06-home-unlocked")

        // --- lock and unlock with the import password ----------------------
        tap("Lock now")
        waitForStaticText("Locked", timeout: 15)
        shot("i07-locked")
        let lockField = app.secureTextFields.firstMatch
        XCTAssertTrue(lockField.waitForExistence(timeout: 10), "lock password field missing")
        typeText(lockField, password)
        dismissKeyboard()
        tap("Unlock")
        waitForStaticText("Unlocked", timeout: 20)
        shot("i08-unlocked")
    }
}
