import CoreGraphics
import XCTest

/// Drives the import branch of onboarding through the recovery-phrase textarea
/// and the system keyboard.
///
/// `testImportFlow` covers typing, partial word counts, checksum rejection, the
/// password-step round trip, the required nickname and lock/unlock with the
/// import password. The old paste-authorization test is gone with the in-app
/// Paste button: the UI now mounts a plain textarea, so system paste is a
/// platform gesture obeying the OS paste consent, not a shared-UI button.
final class KeelImportTests: XCTestCase {
    private var app: XCUIApplication!
    private let appBundleId = "com.huaxia.keel"
    private let password = TestCredentials.master
    /// Android acceptance lib.mjs TEST_MNEMONIC: valid BIP-39 checksum.
    private let words = Array(repeating: "abandon", count: 11) + ["about"]
    /// Every word is in the BIP-39 list and the count is valid, so only the
    /// checksum can reject it.
    private let wrongChecksum = Array(repeating: "abandon", count: 12)
    /// Zero 256-bit entropy: 23 × abandon + art, a valid 24-word checksum.
    private let words24 = Array(repeating: "abandon", count: 23) + ["art"]

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: appBundleId)
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
    }

    /// A clean install lands on the create/import choice; the suite uninstalls
    /// between classes.
    private func expectCleanOnboarding() {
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

    private var chatsRootAnchor: XCUIElement {
        app.buttons["Lock now"]
    }

    /// The import flow used to assert the "Unlocked" label, which the home
    /// screen no longer renders. Leaving the import flow proves the vault was
    /// created; landing on the Chats root or on the lock screen both count. A
    /// locked landing is unlocked with the import password so the rest of the
    /// flow (lock/unlock round trip) can run.
    private func waitForChatsRootAfterImport() {
        let locked = app.staticTexts["Locked"]
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            if chatsRootAnchor.exists || locked.exists {
                break
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        if !chatsRootAnchor.exists {
            let field = app.secureTextFields.firstMatch
            if field.waitForExistence(timeout: 5) {
                XCTAssertTrue(
                    TypedInput.typeVerified(
                        field, password, label: "post-import unlock", secret: true
                    ),
                    "could not get all \(password.count) characters into the post-import lock field"
                )
                dismissKeyboard()
                tap("Unlock")
            }
        }
        XCTAssertTrue(
            chatsRootAnchor.waitForExistence(timeout: 20),
            "import did not reach the Chats root\n\(app.debugDescription)"
        )
    }

    private func dismissKeyboard() {
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else {
            return
        }
        for label in ["Done", "完成", "Return", "Go", "return"] {
            let button = keyboard.buttons[label]
            if button.exists, button.isHittable {
                button.tap()
                break
            }
        }
        let gone = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"),
            object: keyboard
        )
        _ = XCTWaiter.wait(for: [gone], timeout: 5)
    }

    /// Opens the import page; the first visit asks for the terms gate.
    private func openImportPage() {
        tap("Import recovery phrase")
        let agree = app.buttons["Agree and continue"]
        if agree.waitForExistence(timeout: 5) {
            agree.tap()
        }
        app.waitForImportTextarea()
    }

    private func backToRoot() {
        app.dismissKeyboardByBackgroundTap()
        revealBack()
        tap("Back")
        waitForStaticText("Create or import", timeout: 15)
    }

    /// Waits for a control to be enabled before tapping it; import validation
    /// disables Continue while a check is in flight. Scrolls it above the
    /// bottom band first when the page is taller than the viewport.
    private func tapWhenEnabled(_ label: String, timeout: TimeInterval = 15) {
        let button = app.buttons[label]
        XCTAssertTrue(
            button.waitForExistence(timeout: timeout),
            "missing control: \(label)\n\(app.debugDescription)"
        )
        let enabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"),
            object: button
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [enabled], timeout: timeout), .completed,
            "\(label) stayed disabled\n\(app.debugDescription)"
        )
        reveal(button, name: label)
        button.tap()
    }

    /// Home-indicator strip below which the system swallows taps.
    private let bottomGestureBand: CGFloat = 34

    /// Scrolls the page until `element` sits fully inside the visible area
    /// above the home-indicator strip. `isHittable` reads true for a button
    /// under the indicator even though the tap never reaches it, so the frame
    /// is the only usable signal. Each swipe is short and slow, followed by a
    /// settle: a gesture still in flight would swallow the next tap
    /// (simulator 444E4F41).
    @discardableResult
    private func reveal(
        _ element: XCUIElement,
        name: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        XCTAssertTrue(
            element.waitForExistence(timeout: 10),
            "\(name) missing\n\(app.debugDescription)",
            file: file, line: line
        )
        let limit = app.frame.height - bottomGestureBand
        let scroller = app.scrollViews.firstMatch
        for attempt in 0..<8 {
            if element.frame.minY >= 0, element.frame.maxY <= limit {
                return element
            }
            if attempt.isMultiple(of: 2), scroller.exists {
                scroller.swipeUp(velocity: .slow)
            } else {
                app.swipeUp(velocity: .slow)
            }
            Thread.sleep(forTimeInterval: 0.6)
        }
        if element.frame.minY >= 0, element.frame.maxY <= limit {
            return element
        }
        shot("i06b-\(name)-unreachable")
        XCTFail(
            "\(name) frame \(element.frame) is outside the visible area " +
                "(limit \(limit), screen \(app.frame.height)); scrollviews " +
                "\(app.scrollViews.count)\n\(app.debugDescription)",
            file: file, line: line
        )
        return element
    }

    private func revealButton(
        _ label: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        let button = app.buttons[label]
        XCTAssertTrue(
            button.waitForExistence(timeout: 10),
            "missing control: \(label)\n\(app.debugDescription)",
            file: file, line: line
        )
        return reveal(button, name: label, file: file, line: line)
    }

    private func revealBack(file: StaticString = #filePath, line: UInt = #line) {
        revealButton("Back", file: file, line: line)
    }

    // MARK: - Simulator

    func testImportFlow() throws {
        #if !targetEnvironment(simulator)
        throw XCTSkip("simulator-only import flow")
        #else
        app.launch()
        expectCleanOnboarding()
        shot("i01-onboarding-root")

        // --- the import page mounts a textarea on the system keyboard ------
        openImportPage()
        app.assertImportTextareaReady()
        waitForStaticText("12, 15, 18, 21 or 24 words", timeout: 10)
        shot("i02-import-textarea")

        // --- partial typing updates the word count --------------------------
        app.typeMnemonicWordWithSpace("abandon")
        waitForStaticText("1 word · 12, 15, 18, 21 or 24", timeout: 10)
        shot("i03-import-partial")
        app.dismissKeyboardByBackgroundTap()

        // --- all-valid words with a wrong checksum are rejected ------------
        backToRoot()
        openImportPage()
        app.typeMnemonicPhrase(wrongChecksum)
        waitForStaticText("12 words ✓", timeout: 20)
        app.dismissKeyboardByBackgroundTap()
        tapWhenEnabled("Continue")
        // vault_validate_mnemonic reports reason=checksum; the shared UI maps
        // that to this copy rather than the INVALID_INPUT path.
        waitForStaticText(
            "The recovery phrase didn’t check out. Check the word order.",
            timeout: 20
        )
        shot("i05-checksum-rejected")

        // --- 24-word phrase typed into the textarea -------------------------
        backToRoot()
        openImportPage()
        app.typeMnemonicPhrase(words24)
        waitForStaticText("24 words ✓", timeout: 30)
        app.dismissKeyboardByBackgroundTap()
        XCTAssertTrue(
            app.waitForImportTextarea().exists,
            "import textarea missing at 24 words\n\(app.debugDescription)"
        )
        revealButton("Continue")
        XCTAssertTrue(app.buttons["Continue"].isHittable, "Continue must be reachable at 24 words")
        revealBack()
        XCTAssertTrue(app.buttons["Back"].isHittable, "Back must be tappable at 24 words")
        shot("i06-24-words")

        // --- 12-word phrase, typed, with a password-step round trip --------
        backToRoot()
        openImportPage()
        // First word followed by a space, then the rest into the same focus.
        app.typeMnemonicWordWithSpace("abandon")
        waitForStaticText("1 word · 12, 15, 18, 21 or 24", timeout: 10)
        app.typeMnemonicPhrase(Array(words.dropFirst()), append: true)
        waitForStaticText("12 words ✓", timeout: 20)
        app.dismissKeyboardByBackgroundTap()
        revealButton("Continue")
        XCTAssertTrue(app.buttons["Continue"].isHittable, "Continue must be reachable at 12 words")
        shot("i07-12-words")

        tapWhenEnabled("Continue")
        waitForStaticText("Set a local password", timeout: 20)
        // goBack's step === 3 branch keeps importText and returns to step 2,
        // where the textarea remounts with the words still in the box.
        revealBack()
        tap("Back")
        waitForStaticText("12 words ✓", timeout: 15)
        let restored = app.waitForImportTextarea()
        let restoredValue = TypedInput.fieldValue(restored)
        XCTAssertTrue(
            restoredValue.contains("about"),
            "entered words must still be in the textarea after back\n\(app.debugDescription)"
        )
        XCTAssertFalse(
            restoredValue.isEmpty,
            "word box must not read as empty after back"
        )
        shot("i08-back-preserved")
        tapWhenEnabled("Continue")
        waitForStaticText("Set a local password", timeout: 20)

        // --- password, then lock/unlock with the import password -----------
        let passwordFields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(
            passwordFields.count, 2,
            "expected two password fields, got \(passwordFields.count)"
        )
        XCTAssertTrue(
            TypedInput.typeVerified(
                passwordFields[0], password, label: "import password", secret: true
            ),
            "could not get all \(password.count) characters into the import password field"
                + " (value=\(TypedInput.masked(TypedInput.fieldValue(passwordFields[0]))))"
        )
        XCTAssertTrue(
            TypedInput.typeVerified(
                passwordFields[1], password,
                label: "import password confirmation", secret: true
            ),
            "could not get all \(password.count) characters into the confirmation field"
                + " (value=\(TypedInput.masked(TypedInput.fieldValue(passwordFields[1]))))"
        )
        dismissKeyboard()
        shot("i09-password-filled")
        tap("Continue")

        waitForStaticText("You’re set", timeout: 40)
        app.enterOnboardingNickname("Tester")
        let start = app.buttons["Start"]
        XCTAssertTrue(
            start.waitForExistence(timeout: 10),
            "Start missing on the Done page\n\(app.debugDescription)"
        )
        let startEnabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"),
            object: start
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [startEnabled], timeout: 10), .completed,
            "Start stayed disabled after entering the nickname\n\(app.debugDescription)"
        )
        shot("i10-imported")
        start.tap()
        waitForChatsRootAfterImport()
        shot("i11-home-unlocked")

        tap("Lock now")
        waitForStaticText("Locked", timeout: 15)
        shot("i12-locked")
        let lockField = app.secureTextFields.firstMatch
        XCTAssertTrue(lockField.waitForExistence(timeout: 10), "lock password field missing")
        XCTAssertTrue(
            TypedInput.typeVerified(lockField, password, label: "lock password", secret: true),
            "could not get all \(password.count) characters into the lock password field"
                + " (value=\(TypedInput.masked(TypedInput.fieldValue(lockField))))"
        )
        dismissKeyboard()
        tap("Unlock")
        XCTAssertTrue(
            chatsRootAnchor.waitForExistence(timeout: 20),
            "unlock with the import password did not reach the Chats root\n\(app.debugDescription)"
        )
        shot("i13-unlocked")
        #endif
    }
}
