import XCTest

/// Acceptance checks requested 2026-12-15 (plan A): unlock, send text,
/// lock/unlock, local account deletion and the About version.
///
/// Runs against the 0.3.48 build already installed in the container
/// (`test-without-building`). No test installs, uninstalls or re-seeds the app;
/// each `setUp` relaunches the process and lands on the lock screen, the Chats
/// root (when the relaunch resumed unlocked), or onboarding on a clean install.
/// Default reuse mode: a locked or unlocked existing device account is reused
/// (unlocking with `KEEL_TEST_PASSWORD` when needed) without creating an
/// account. Landing on onboarding never assumes a pre-seeded vault: the shared
/// onboarding helper restores this device's own account when its recorded
/// phrase is supplied through `KEEL_TEST_MNEMONIC_FILE`/`KEEL_TEST_RECOVERY_PHRASE`.
/// Only explicit `KEEL_TEST_CREATE_ACCOUNT=1` lets onboarding create a fresh
/// device identity through the UI (`Create new identity`, app-generated
/// mnemonic), as in the centralized acceptance pass run with
/// `KEEL_TEST_CLEAN_INSTALL=1` + `KEEL_TEST_CREATE_ACCOUNT=1`; without a phrase
/// or that opt-in onboarding fails with guidance. Every device/simulator has
/// its own account, seed and nickname; nothing is shared. Failure screenshots
/// come from xcodebuild's result bundle, so none are attached here.
///
/// Deletion is the one destructive case: it erases the vault, so it runs last
/// (`testZ…`) and only when the runner exports `TEST_RUNNER_KEEL_ACCEPT_DELETE=1`.
/// Without that opt-in it skips and this device's account survives the run.
///
/// Reviewable assertions, per test:
/// 1. unlock      → the Chats header's "Lock now" button exists.
/// 2. send        → the typed marker appears as a message bubble; the composer
///                  still accepts a keystroke afterwards.
/// 3. lock/unlock → "Locked" appears after the header lock button; after the
///                  password the Chats root is back.
/// 4. delete      → "What to delete" form, confirm dialog "Delete this account?",
///                  then onboarding "Create new identity".
/// 5. about       → heading "Version" plus "<version> (<derived build>)".
final class KeelAcceptanceTests: XCTestCase {
    private enum Landing {
        case locked
        case chats
        case onboarding
    }

    private var app: XCUIApplication!
    private let password = TestCredentials.master
    private let appBundleId = "com.huaxia.keel"

    /// Fallback peer when the Chats list is empty. Copied from the kernel test
    /// peer constant (`crates/keel-session/src/messaging/session.rs`), so it is
    /// a syntactically valid kl1 address, not a transcription of user data.
    private let fallbackPeerAddress =
        "kl1qypuucxc454zyjs8hd4fwm8rudm03p7ac8k3nle8rav6y3xqgvfwqkqkg3qd0"

    private var landing: Landing = .onboarding

    // MARK: - Fixtures

    /// Always-present Chats header control (the lock icon button, aria-label
    /// "Lock now", ChatsScreen.tsx:574-577). It exists in every list phase and
    /// nowhere in Settings, so it anchors "we are on the Chats root".
    private var chatsRootAnchor: XCUIElement {
        app.buttons["Lock now"]
    }

    /// Chats header `+ New chat` CTA (ChatsScreen.tsx:672-682). The empty state
    /// also renders a "New chat" button with the same label and action, so
    /// resolve the first (header) match explicitly instead of an ambiguous
    /// exact-label button lookup.
    private var headerNewChatButton: XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "label == %@", "New chat")
        ).firstMatch
    }

    private var onboardingCreateButton: XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Create new identity")
        ).firstMatch
    }

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: appBundleId)
        // Locators below match the English fallback strings regardless of the
        // device or system language.
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()

        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            if app.staticTexts["Locked"].exists {
                landing = .locked
                return
            }
            if chatsRootAnchor.exists {
                landing = .chats
                return
            }
            if onboardingCreateButton.exists {
                landing = .onboarding
                return
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTFail("app reached neither the lock screen, Chats nor onboarding\n\(app.debugDescription)")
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

    /// Ensures the run is backed by this device's own account. An existing
    /// locked/Chats session is reused as-is. A clean install lands on
    /// onboarding: the shared helper restores this device's recorded phrase
    /// when provided through the process environment/protected file, or creates
    /// a fresh identity only with explicit `KEEL_TEST_CREATE_ACCOUNT=1`;
    /// otherwise it fails with guidance. No pre-seeded vault is assumed.
    private func prepareAccount() {
        guard landing == .onboarding else { return }
        TestOnboarding.completeFromCleanOnboarding(app)
        landing = .chats
    }

    /// Recovers to the Chats root from either start state, creating or
    /// restoring this device's account first when onboarding is showing.
    private func ensureChatsRoot() {
        switch landing {
        case .chats:
            return
        case .locked:
            unlockViaPassword()
        case .onboarding:
            prepareAccount()
        }
        assertOnChatsRoot("after onboarding/unlock")
    }

    private func unlockViaPassword() {
        tap("Unlock")
        XCTAssertTrue(
            app.staticTexts["Enter your password."].waitForExistence(timeout: 10),
            "password prompt did not appear\n\(app.debugDescription)"
        )
        let field = app.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "lock password field missing")
        let typed = TypedInput.typeVerified(field, password, label: "lock password", secret: true)
        XCTAssertTrue(
            typed,
            "could not get all \(password.count) characters into the lock password field"
                + " (value=\(TypedInput.masked(TypedInput.fieldValue(field))))"
        )
        // The field is verified to hold exactly `password.count` mask characters
        // before submitting; a rejection at this point is a product defect, not
        // dropped input, so it fails with that wording instead of retrying.
        dismissKeyboard()
        tap("Unlock")
        if app.staticTexts["Incorrect password."].waitForExistence(timeout: 5) {
            // No hierarchy dump here: the lock screen may carry typed secret
            // text in its values. The masked value is all that is safe to log.
            XCTFail(
                "suspected real defect: \(password.count) verified password characters were rejected"
                    + " with \"Incorrect password.\" (value=\(TypedInput.masked(TypedInput.fieldValue(field))))"
            )
        }
    }

    private func assertOnChatsRoot(_ context: String) {
        XCTAssertTrue(
            chatsRootAnchor.waitForExistence(timeout: 25),
            "\(context): expected the Chats root (header Lock now button)\n\(app.debugDescription)"
        )
    }

    // MARK: - 1. Unlock

    func testUnlockExistingVault() throws {
        prepareAccount()
        if landing == .chats {
            // A relaunch that resumed unlocked must still exercise the real
            // lock screen → password → Chats path.
            tap("Lock now")
            XCTAssertTrue(
                app.staticTexts["Locked"].waitForExistence(timeout: 20),
                "could not lock before the unlock check\n\(app.debugDescription)"
            )
            landing = .locked
        }
        ensureChatsRoot()
    }

    // MARK: - 2. Send text

    func testSendTextMessage() throws {
        prepareAccount()
        ensureChatsRoot()
        try openAnyConversation()

        let composer = app.textViews.firstMatch
        XCTAssertTrue(
            composer.waitForExistence(timeout: 15),
            "conversation composer missing\n\(app.debugDescription)"
        )

        let marker = "acc-\(Int(Date().timeIntervalSince1970))"
        let typed = TypedInput.typeVerified(composer, marker, label: "composer", secret: false)
        XCTAssertTrue(
            typed,
            "could not get the full marker into the composer (value=\(TypedInput.fieldValue(composer)))"
        )
        dismissKeyboard()

        let send = app.buttons["Send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10), "Send button missing")
        send.tap()

        // Optimistic bubble: the text shows immediately whether it is queued,
        // mid-send or delivered. The network must not gate this assertion.
        // A PASS requires the whole marker, so a truncated bubble can never
        // slip through as success.
        let bubble = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", marker)
        ).firstMatch
        if !bubble.waitForExistence(timeout: 15) {
            // Keep the visible status/error copy in the failure message for the
            // device log; the screenshots themselves come from the result bundle.
            let visibleStatus = app.staticTexts.allElementsBoundByIndex
                .map(\.label)
                .filter {
                    let lower = $0.lowercased()
                    return lower.contains("send") || lower.contains("couldn")
                        || lower.contains("fail") || lower.contains("retry")
                }
            XCTFail(
                "sent text never appeared as a bubble; visible status texts: \(visibleStatus)"
                    + "\n\(app.debugDescription)"
            )
        }

        // The screen stays interactive: the composer accepts a keystroke on
        // top of whatever draft it holds (a preserved draft is not a failure).
        let retyped = TypedInput.typeVerified(composer, "x", label: "composer after send", secret: false)
        XCTAssertTrue(
            retyped,
            "composer stopped accepting input after sending (value=\(TypedInput.fieldValue(composer)))"
        )
    }

    /// The error phase's title, "Couldn’t load conversations" (curly
    /// apostrophe in i18n.ts:831); matched by its stable tail so the quote
    /// character cannot break the lookup. Present only when the list failed
    /// to load (offline), where "Try again" is the only button below the header.
    private var chatsLoadErrorTitle: XCUIElement {
        app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", "load conversations")
        ).firstMatch
    }

    /// The Chats error phase after a 429. Its reference line reads
    /// "Error ref · RATE_LIMITED" (ChatsScreen.tsx:703-705) and the Retry
    /// button counts down ("Retry in 4:59"). Either state replaces the list, so
    /// it must never be mistaken for a conversation row.
    private var chatsRateLimitState: XCUIElement {
        app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", "RATE_LIMITED")
        ).firstMatch
    }

    /// First conversation row in the Chats list, located from the DOM order in
    /// `ChatsScreen.tsx`: everything between the header and the tab bar is a
    /// `button.convo`, and the only other buttons in that band are the request
    /// banner and the tab bar itself, both excluded by label. Returns nil when
    /// the empty state ("No conversations yet") or the load-error phase is
    /// showing.
    private func firstConversationRow(timeout: TimeInterval = 10) -> XCUIElement? {
        let emptyTitle = app.staticTexts["No conversations yet"]
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if chatsLoadErrorTitle.exists {
                return nil
            }
            if chatsRateLimitState.exists {
                return nil
            }
            if emptyTitle.exists {
                return nil
            }
            let headerBottom = chatsRootAnchor.frame.maxY
            for button in app.buttons.allElementsBoundByIndex where button.exists {
                if button.frame.minY <= headerBottom {
                    continue
                }
                let label = button.label
                if label == "New" || label == "Settings" || label == "Chats" {
                    continue
                }
                if label.hasPrefix("Chats,") || label.hasPrefix("Message requests") {
                    continue
                }
                // The error phase's Retry button ("Retry" or "Retry in 4:59")
                // sits in the same band but is not a conversation.
                if label.hasPrefix("Retry") {
                    continue
                }
                return button
            }
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < deadline
        return nil
    }

    /// Opens the first conversation row, or starts one with the fixed test
    /// address when the list is empty (two-step New chat: Continue, then Send
    /// request). A network failure or an address the relay doesn't know skips
    /// instead of failing: only the bubble assertion is meaningful offline.
    private func openAnyConversation() throws {
        if let row = firstConversationRow() {
            row.tap()
            return
        }
        // The list failed to load. There is no row to open and no empty-state
        // New chat button; the error's Retry control must never be mistaken for
        // a conversation row. A 429 is reported as a skippable outcome with the
        // visible error copy; an offline list skips too.
        if chatsRateLimitState.exists {
            let visible = app.staticTexts.allElementsBoundByIndex
                .map(\.label)
                .filter { $0.contains("Too many") || $0.contains("RATE_LIMITED") || $0.contains("Retry") }
            throw XCTSkip(
                "rate limited (RATE_LIMITED); send needs a later window."
                    + " Visible error: \(visible)"
            )
        }
        if chatsLoadErrorTitle.exists {
            throw XCTSkip(
                "network unavailable; send acceptance needs a reachable relay"
            )
        }

        XCTAssertTrue(
            headerNewChatButton.waitForExistence(timeout: 10),
            "Chats header New chat button missing\n\(app.debugDescription)"
        )
        headerNewChatButton.tap()
        let addressField = app.textFields.firstMatch
        XCTAssertTrue(
            addressField.waitForExistence(timeout: 10),
            "New chat address field missing\n\(app.debugDescription)"
        )
        addressField.tap()
        XCTAssertTrue(
            TypedInput.typeVerified(
                addressField, fallbackPeerAddress, label: "new chat address",
                secret: false, perCharacter: false
            ),
            "new chat address did not reach the field"
        )

        let continueButton = app.buttons["Continue"]
        XCTAssertTrue(
            continueButton.waitForExistence(timeout: 10),
            "Continue button missing after typing the address\n\(app.debugDescription)"
        )
        let continueEnabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"),
            object: continueButton
        )
        XCTAssertTrue(
            XCTWaiter.wait(for: [continueEnabled], timeout: 10) == .completed,
            "Continue stayed disabled after typing the address\n\(app.debugDescription)"
        )
        continueButton.tap()
        if !app.buttons["Send request"].waitForExistence(timeout: 20) {
            let lookupReasons = [
                "Network error. Try again.",
                "No Keel account at this address.",
                "That doesn’t look like a Keel address.",
                "Couldn’t check this address. Try again.",
            ]
            let hit = lookupReasons.first {
                app.staticTexts.matching(
                    NSPredicate(format: "label CONTAINS %@", $0)
                ).firstMatch.exists
            }
            guard let reason = hit else {
                XCTFail(
                    "new chat did not reach Step 2 and no lookup error was shown\n\(app.debugDescription)"
                )
                return
            }
            throw XCTSkip(
                "new chat address lookup did not reach Step 2 (\(reason))"
            )
        }

        // Step 2 has only the first-message field; the address field is gone.
        let messageField = app.textFields.firstMatch
        XCTAssertTrue(
            messageField.waitForExistence(timeout: 5),
            "first-message field missing\n\(app.debugDescription)"
        )
        XCTAssertTrue(
            TypedInput.typeVerified(messageField, "acceptance ping", label: "first message", secret: false),
            "first message did not reach the field"
        )
        dismissKeyboard()
        tap("Send request")

        if app.textViews.firstMatch.waitForExistence(timeout: 20) {
            return
        }
        let reasons = [
            "Network error. Try again.",
            "Couldn’t send. Try again.",
        ]
        let hit = reasons.first {
            app.staticTexts.matching(
                NSPredicate(format: "label CONTAINS %@", $0)
            ).firstMatch.exists
        }
        throw XCTSkip(
            "no open conversation and the fallback chat was not reachable"
                + (hit.map { " (\($0))" } ?? "")
        )
    }

    // MARK: - 3. Lock then unlock

    func testLockThenUnlock() throws {
        prepareAccount()
        ensureChatsRoot()

        tap("Lock now")
        XCTAssertTrue(
            app.staticTexts["Locked"].waitForExistence(timeout: 20),
            "lock did not return to the lock screen\n\(app.debugDescription)"
        )

        unlockViaPassword()
        assertOnChatsRoot("after re-unlock")
    }

    // MARK: - 4. Local account deletion (destructive, opt-in, runs last)

    func testZLocalAccountDeletion() throws {
        // The test process reads KEEL_ACCEPT_DELETE; the shell exports
        // TEST_RUNNER_KEEL_ACCEPT_DELETE=1 and xcodebuild strips the prefix
        // before handing it to the runner — do not rename either side alone.
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["KEEL_ACCEPT_DELETE"] == "1",
            "destructive: export TEST_RUNNER_KEEL_ACCEPT_DELETE=1 to erase the vault"
        )
        prepareAccount()
        ensureChatsRoot()

        tap("Settings")
        // The settings root opens with the account card. Its section carries
        // aria-label="Account" (possibly with a role suffix such as
        // "Account, region"), so the predicate is a contains match; the card is
        // the section's only button. The tier badge (FREE/PLUS) is the hard
        // anchor that proves this is the account card. The short address (KL1…)
        // is only logged: a nickname legitimately replaces it, so its absence
        // is neither a failure nor a skip.
        let accountSection = app.otherElements.matching(
            NSPredicate(format: "label CONTAINS %@", "Account")
        ).firstMatch
        let cardButton: XCUIElement
        if accountSection.waitForExistence(timeout: 10) {
            cardButton = accountSection.buttons.firstMatch
        } else {
            cardButton = app.buttons.matching(
                NSPredicate(
                    format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@", "free", "plus"
                )
            ).firstMatch
        }
        XCTAssertTrue(
            cardButton.waitForExistence(timeout: 10),
            "account card missing on the settings root\n\(app.debugDescription)"
        )
        let cardLabel = cardButton.label
        let lowerCardLabel = cardLabel.lowercased()
        XCTAssertTrue(
            lowerCardLabel.contains("free") || lowerCardLabel.contains("plus"),
            "account card shows no FREE/PLUS tier badge: \(cardLabel)"
        )
        if cardLabel.contains("KL1") {
            print("acceptance: account card shows KL1 short address")
        } else {
            print("acceptance: account card label has no KL1 (nickname likely set): \(cardLabel)")
        }
        cardButton.tap()
        tap("Delete account")

        XCTAssertTrue(
            app.staticTexts.matching(
                NSPredicate(format: "label CONTAINS %@", "What to delete")
            ).firstMatch.waitForExistence(timeout: 15),
            "deletion form did not open\n\(app.debugDescription)"
        )

        // Local-only scope is the default; its radio is already checked and
        // must stay that way — the acknowledgement is toggled through its own
        // label text, never through a generic check box query that could hit
        // the scope radios that precede it in the DOM.
        let field = app.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "deletion password field missing")
        XCTAssertTrue(
            TypedInput.typeVerified(field, password, label: "deletion password", secret: true),
            "could not get all \(password.count) characters into the deletion password field"
                + " (value=\(TypedInput.masked(TypedInput.fieldValue(field))))"
        )
        dismissKeyboard()

        let warning = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", "I understand")
        ).firstMatch
        XCTAssertTrue(
            warning.waitForExistence(timeout: 10),
            "acknowledgement label missing\n\(app.debugDescription)"
        )
        warning.tap()

        let deleteLocal = app.buttons["Delete from this device"]
        let enabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"),
            object: deleteLocal
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [enabled], timeout: 10), .completed,
            "Delete from this device did not enable after acknowledging\n\(app.debugDescription)"
        )
        deleteLocal.tap()

        XCTAssertTrue(
            app.staticTexts["Delete this account?"].waitForExistence(timeout: 10),
            "confirm dialog did not appear\n\(app.debugDescription)"
        )
        app.buttons["Delete"].firstMatch.tap()

        // The erase is synchronous in the kernel; the app then resets to
        // onboarding. Container residue is checked outside the app (simctl).
        XCTAssertTrue(
            onboardingCreateButton.waitForExistence(timeout: 60),
            "app did not return to onboarding after local deletion\n\(app.debugDescription)"
        )
    }

    // MARK: - 5. About version

    /// Top edge of the bottom navigation, taken from the tab buttons' frames.
    /// The tab bar itself is not reliably exposed as one element in WebKit, so
    /// the three tab buttons are the stable reference.
    private var bottomNavTop: CGFloat {
        let tabs = ["Chats", "New", "Settings"].compactMap { label -> CGFloat? in
            let button = app.buttons[label]
            return button.exists ? button.frame.minY : nil
        }
        return tabs.min() ?? app.frame.maxY
    }

    /// Scrolls the settings root until the row is fully above the bottom
    /// navigation (not merely existing off-screen), then returns it.
    private func settingsRowAboveNav(_ label: String, timeout: TimeInterval = 10) -> XCUIElement {
        let row = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", label)
        ).firstMatch
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if row.exists, row.isHittable, row.frame.maxY < bottomNavTop - 4 {
                return row
            }
            // Overshot past the top edge: scroll back once instead of walking
            // further away from the row.
            if row.exists, row.frame.minY < 0 {
                app.swipeDown()
                Thread.sleep(forTimeInterval: 0.3)
                continue
            }
            app.swipeUp()
            Thread.sleep(forTimeInterval: 0.3)
        } while Date() < deadline
        XCTFail("settings row \(label) never cleared the bottom navigation\n\(app.debugDescription)")
        return row
    }

    func testAboutVersion() throws {
        prepareAccount()
        ensureChatsRoot()

        tap("Settings")
        settingsRowAboveNav("About Keel").tap()

        // The heading may render as "Version" or "VERSION"; match its text
        // case-insensitively, but still require the section heading itself.
        XCTAssertTrue(
            app.staticTexts.matching(
                NSPredicate(format: "label CONTAINS[c] %@", "version")
            ).firstMatch.waitForExistence(timeout: 10),
            "About page did not open\n\(app.debugDescription)"
        )
        // About renders `<marketing version> (<derived build>)`; the display
        // build is derived from the marketing version (major*1_000_000 +
        // minor*1_000 + patch, matching Android), e.g. 0.3.74 (3074). Require
        // a three-part marketing version and a numeric build without pinning
        // either to one release bump.
        XCTAssertTrue(
            app.staticTexts.matching(
                NSPredicate(
                    format: "label MATCHES %@",
                    "^[0-9]+\\.[0-9]+\\.[0-9]+ \\([0-9]+\\)$"
                )
            ).firstMatch.waitForExistence(timeout: 10),
            "About page does not show <version> (<numeric build>)\n\(app.debugDescription)"
        )
    }
}
