import CoreGraphics
import XCTest

/// Drives the import branch of onboarding through the in-app BIP-39 keyboard.
///
/// The two entry paths are split by platform:
/// - `testImportFlow` (simulator): typing, checksum rejection and the whole
///   password/lock flow. The iOS 27 simulator refuses programmatic pasteboard
///   reads (PBErrorDomain 13, no authorization prompt), so the refused-paste
///   notice is asserted here and every phrase is typed.
/// - `testPasteAuthorization` (device): the authorized read and the system
///   "Allow Paste" prompt only exist on a real device.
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
    private let pasteFailed = "Couldn’t read the clipboard. Type the words instead."
    private let emptyHint = "Type each word with the keyboard below."

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: appBundleId)
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        // Launching is left to each test: the device test must write the
        // pasteboard from the runner before the app comes to the foreground.
    }

    /// A clean install lands on the create/import choice. Both tests need one;
    /// the suite uninstalls between classes.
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
        XCTAssertTrue(
            app.buttons["a"].waitForExistence(timeout: 10),
            "import keyboard did not appear\n\(app.debugDescription)"
        )
    }

    private func backToRoot() {
        tap("Back")
        waitForStaticText("Create or import", timeout: 15)
    }

    /// Waits for a control to be enabled before tapping it; import validation
    /// disables Continue while a check is in flight.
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
        button.tap()
    }

    /// Home-indicator strip below which the system swallows taps.
    private let bottomGestureBand: CGFloat = 34

    /// Scrolls the page until Back's frame clears the home-indicator strip.
    /// `isHittable` reads true for a button under the indicator even though the
    /// tap never reaches it, so the frame is the only usable signal. Each
    /// swipe is short and slow, followed by a settle: a gesture still in
    /// flight would swallow the next tap (simulator 444E4F41).
    private func revealBack(file: StaticString = #filePath, line: UInt = #line) {
        let back = app.buttons["Back"]
        XCTAssertTrue(
            back.waitForExistence(timeout: 10),
            "Back missing\n\(app.debugDescription)",
            file: file, line: line
        )
        let limit = app.frame.height - bottomGestureBand
        let scroller = app.scrollViews.firstMatch
        for attempt in 0..<8 {
            if back.frame.maxY <= limit {
                return
            }
            if attempt.isMultiple(of: 2), scroller.exists {
                scroller.swipeUp(velocity: .slow)
            } else {
                app.swipeUp(velocity: .slow)
            }
            Thread.sleep(forTimeInterval: 0.6)
        }
        if back.frame.maxY <= limit {
            return
        }
        shot("i06b-back-unreachable")
        XCTFail(
            "Back frame \(back.frame) still inside the bottom \(bottomGestureBand)pt " +
                "band (screen \(app.frame.height)); scrollviews \(app.scrollViews.count)" +
                "\n\(app.debugDescription)",
            file: file, line: line
        )
    }

    // MARK: - Simulator

    func testImportFlow() throws {
        #if !targetEnvironment(simulator)
        throw XCTSkip("simulator-only import flow; testPasteAuthorization covers device paste")
        #else
        app.launch()
        expectCleanOnboarding()
        shot("i01-onboarding-root")

        // --- the built-in keyboard is the only entry surface ---------------
        openImportPage()
        app.assertNoSystemKeyboard()
        XCTAssertTrue(app.buttons["Space"].exists, "Space key missing")
        XCTAssertTrue(app.buttons["Backspace"].exists, "Backspace key missing")
        XCTAssertTrue(app.buttons["Paste"].exists, "Paste button missing")
        let initialKeyFrame = app.buttons["a"].frame
        let initialSpaceFrame = app.buttons["Space"].frame
        shot("i02-import-keyboard")

        // --- a refused paste reports and leaves the box empty --------------
        // iOS 27 simulator: pasted lacks the CFUserNotification entitlement,
        // so the read fails with PBErrorDomain 13 and no prompt is shown.
        tap("Paste")
        waitForStaticText(pasteFailed, timeout: 20)
        XCTAssertTrue(
            app.staticTexts["0 words"].exists,
            "word count must stay 0 after a refused paste\n\(app.debugDescription)"
        )
        waitForStaticText(emptyHint, timeout: 5)
        shot("i03-paste-rejected")

        // --- candidates appear, backspace restores the hint ----------------
        tap("z")
        XCTAssertTrue(app.buttons["zebra"].waitForExistence(timeout: 5), "candidate strip missing")
        XCTAssertEqual(app.buttons["a"].frame, initialKeyFrame, "candidates moved the keyboard")
        app.assertNoSystemKeyboard()
        shot("i04-candidates")
        tap("Backspace")
        waitForStaticText(emptyHint, timeout: 5)
        XCTAssertFalse(app.buttons["zebra"].exists, "candidate strip should be gone after backspace")
        XCTAssertFalse(
            app.staticTexts[pasteFailed].exists, "paste notice should clear once typing resumes"
        )

        // --- all-valid words with a wrong checksum are rejected ------------
        app.enterMnemonicPhrase(wrongChecksum)
        waitForStaticText("12 words", timeout: 20)
        tap("Continue")
        // vault_validate_mnemonic reports reason=checksum; the shared UI maps
        // that to this copy rather than the INVALID_INPUT path.
        waitForStaticText(
            "The recovery phrase didn’t check out. Check the word order.",
            timeout: 20
        )
        shot("i05-checksum-rejected")

        // --- 24-word phrase typed on the keyboard --------------------------
        backToRoot()
        openImportPage()
        app.enterMnemonicPhrase(words24)
        waitForStaticText("24 words", timeout: 30)
        XCTAssertTrue(app.buttons["Continue"].isHittable, "Continue must be reachable at 24 words")
        // The 140px word box keeps the keyboard in place as words fill it.
        XCTAssertEqual(app.buttons["a"].frame, initialKeyFrame, "keyboard moved at 24 words")
        XCTAssertEqual(app.buttons["Space"].frame, initialSpaceFrame, "keyboard moved at 24 words")
        // No drag/swipe is used to prove the inner scroll: a gesture still in
        // progress swallows the next tap (simulator 444E4F41).
        XCTAssertTrue(app.buttons["Continue"].isHittable, "Continue must stay reachable at 24 words")
        // The page is taller than the viewport here, so the footer can sit
        // below the fold even with the shell's bottom inset: scroll Back into
        // reach before navigating away.
        revealBack()
        XCTAssertTrue(app.buttons["Back"].isHittable, "Back must be tappable at 24 words")
        app.assertNoSystemKeyboard()
        shot("i06-24-words")

        // --- 12-word phrase, typed, with a password-step round trip --------
        backToRoot()
        openImportPage()
        // First word commits through letters + Space (no candidate pick).
        app.typeMnemonicWordWithSpace("abandon")
        waitForStaticText("1 word", timeout: 10)
        app.enterMnemonicPhrase(Array(repeating: "abandon", count: 10) + ["about"])
        waitForStaticText("12 words", timeout: 20)
        XCTAssertEqual(app.buttons["a"].frame, initialKeyFrame, "keyboard moved at 12 words")
        XCTAssertEqual(app.buttons["Space"].frame, initialSpaceFrame, "keyboard moved at 12 words")
        XCTAssertTrue(app.buttons["Continue"].isHittable, "Continue must be reachable at 12 words")
        app.assertNoSystemKeyboard()
        shot("i07-12-words")

        tap("Continue")
        waitForStaticText("Set a local password", timeout: 20)
        // goBack's step === 3 branch keeps importText and returns to step 2,
        // where the keyboard remounts from it with the words still in the box.
        tap("Back")
        waitForStaticText("12 words", timeout: 15)
        XCTAssertTrue(
            app.staticTexts.matching(
                NSPredicate(format: "label CONTAINS %@", "about")
            ).count > 0,
            "entered words must still be shown after back\n\(app.debugDescription)"
        )
        XCTAssertFalse(
            app.staticTexts[emptyHint].exists,
            "word box must not read as empty after back"
        )
        app.assertNoSystemKeyboard()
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
        shot("i10-imported")
        tap("Start")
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

    // MARK: - Device

    func testPasteAuthorization() throws {
        #if targetEnvironment(simulator)
        throw XCTSkip("iOS 27 simulator paste authorization is broken: PBErrorDomain 13")
        #else
        // The runner is only allowed to write the pasteboard while it is
        // frontmost, i.e. before the app launches: write first, then launch.
        // --- valid phrase ---------------------------------------------------
        app.terminate()
        XCTAssertTrue(
            app.wait(for: .notRunning, timeout: 10),
            "AUT did not terminate before pasteboard write"
        )
        app.writePasteboardFromRunner(words.joined(separator: " "))
        app.launch()
        expectCleanOnboarding()
        shot("p01-onboarding-root")
        openImportPage()
        app.assertNoSystemKeyboard()
        shot("p02-import-keyboard")
        // The "Allow Paste" consent appears because the pasteboard was
        // written by another bundle; the helper answers it when shown.
        app.tapPaste(expectingWordCount: 12)
        XCTAssertTrue(
            app.buttons["Continue"].isHittable,
            "Continue must be usable after an authorized paste"
        )
        app.assertNoSystemKeyboard()
        shot("p03-paste-allowed")

        // --- empty clipboard reports instead of clearing --------------------
        app.terminate()
        XCTAssertTrue(
            app.wait(for: .notRunning, timeout: 10),
            "AUT did not terminate before pasteboard write"
        )
        app.writePasteboardFromRunner("")
        app.launch()
        openImportPage()
        app.pasteExpectingNotice(pasteFailed, timeout: 30)
        XCTAssertTrue(
            app.staticTexts["0 words"].exists,
            "an empty clipboard must leave the word box empty\n\(app.debugDescription)"
        )
        shot("p04-paste-empty")

        // --- words outside the BIP-39 list are flagged per word -------------
        app.terminate()
        XCTAssertTrue(
            app.wait(for: .notRunning, timeout: 10),
            "AUT did not terminate before pasteboard write"
        )
        app.writePasteboardFromRunner(
            (Array(repeating: "abandon", count: 11) + ["zzzz"]).joined(separator: " ")
        )
        app.launch()
        openImportPage()
        app.tapPaste(expectingWordCount: 12)
        waitForStaticText("Word #12 isn’t in the BIP-39 list.", timeout: 10)
        app.assertNoSystemKeyboard()
        shot("p05-paste-invalid")
        #endif
    }
}
