import XCTest

final class KeelFlowTests: XCTestCase {
    private var app: XCUIApplication!
    private let fakeWords = [
        "anchor", "brisket", "candle", "drift", "ember", "fathom",
        "granite", "hollow", "ivory", "juniper", "kettle", "lantern",
    ]

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: "com.huaxia.keel")
        app.launch()
        sleep(2)
    }

    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func tap(_ label: String, timeout: TimeInterval = 6) {
        let button = app.buttons[label]
        if button.waitForExistence(timeout: timeout) {
            button.tap()
            return
        }
        let predicate = NSPredicate(format: "label CONTAINS %@", label)
        let any = app.descendants(matching: .any).matching(predicate).firstMatch
        if any.waitForExistence(timeout: 2) {
            any.tap()
            return
        }
        XCTFail("missing control: \(label)")
    }

    private func tapWordAnswer(for position: Int, labelFrame: CGRect) {
        let answer = fakeWords[position - 1]
        let candidates = app.buttons.allElementsBoundByIndex.filter { $0.label == answer }
        XCTAssertFalse(candidates.isEmpty, "no options for word #\(position)")
        if candidates.count == 1 {
            candidates[0].tap()
            return
        }
        let below = candidates
            .filter { $0.frame.midY >= labelFrame.midY }
            .sorted { $0.frame.midY < $1.frame.midY }
        (below.first ?? candidates[0]).tap()
    }

    private func typePassword(_ field: XCUIElement, _ text: String) {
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
        XCTFail("password field did not take keyboard focus")
    }

    func testOnboardingLockUnlock() throws {
        print("HIERARCHY-START")
        print(app.debugDescription)
        print("HIERARCHY-END")
        shot("01-onboarding-root")

        tap("Create new identity")
        sleep(1)
        shot("02-terms-gate")

        tap("Agree and continue")
        sleep(1)
        shot("03-mnemonic")

        tap("I wrote it down")
        sleep(1)
        shot("04-confirm")

        let prompts = app.staticTexts.allElementsBoundByIndex
            .filter { $0.label.hasPrefix("Word #") }
        print("CONFIRM-PROMPTS: \(prompts.map { "\($0.label)@\($0.frame)" })")
        print("BUTTONS: \(app.buttons.allElementsBoundByIndex.map { "\($0.label)@\($0.frame)" })")
        for prompt in prompts {
            let position = Int(prompt.label.replacingOccurrences(of: "Word #", with: "")) ?? 0
            tapWordAnswer(for: position, labelFrame: prompt.frame)
            sleep(1)
        }
        sleep(1)
        tap("Continue")
        sleep(1)
        shot("05-password")

        let secureFields = app.secureTextFields.allElementsBoundByIndex
        print("SECURE-FIELDS: \(secureFields.count)")
        if secureFields.count >= 2 {
            typePassword(secureFields[0], "keelpass123")
            typePassword(secureFields[1], "keelpass123")
        } else {
            XCTFail("secure fields not exposed: \(secureFields.count)")
        }
        shot("06-password-filled")
        tap("Continue")
        sleep(1)
        shot("07-done")

        tap("Start")
        sleep(1)
        shot("08-home")

        tap("Lock now")
        sleep(1)
        shot("09-lock")

        let lockField = app.secureTextFields.firstMatch
        XCTAssertTrue(lockField.waitForExistence(timeout: 5), "lock password field missing")
        tap("Unlock")
        sleep(1)
        shot("10-lock-empty")

        XCTAssertTrue(lockField.waitForExistence(timeout: 5), "lock password field missing")
        typePassword(lockField, "keelpass123")
        tap("Unlock")
        sleep(1)
        shot("11-unlocked")
    }
}
