import XCTest

// Used only by the unsigned simulator fixture prepared by the Python runner.
// The fixture clears synthetic storage at launch in a dedicated test simulator.
@MainActor
final class QuickPhraseUITests: XCTestCase {
    private func requireSoftwareKeyboard(_ app: XCUIApplication) {
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5),
                      "Software keyboard unavailable: use a fresh dedicated simulator, not a hardware-keyboard accessory session")
    }

    private func start(row: Int = 2, portrait: Bool = false) -> (XCUIApplication, XCUIElement) {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = portrait ? .portrait : .landscapeLeft
        let app = XCUIApplication(bundleIdentifier: "com.xiazhiyuan.flightrecorder.handwriting.h5")
        app.launch()
        let note = app.textViews["record-row-\(row)"]
        XCTAssertTrue(note.waitForExistence(timeout: 15))
        note.tap()
        requireSoftwareKeyboard(app)
        XCTAssertTrue(app.buttons["HD"].waitForExistence(timeout: 5))
        app.buttons["HD"].tap()
        return (app, note)
    }

    private func tap(_ point: CGPoint, in app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
            .withOffset(CGVector(dx: point.x, dy: point.y)).tap()
    }

    private func value(_ note: XCUIElement) -> String { note.value as? String ?? "" }

    private func assertOtherRowsEmpty(_ app: XCUIApplication, except selected: Int) {
        for index in 1...8 where index != selected {
            XCTAssertEqual(value(app.textViews["record-row-\(index)"]), "", "Unexpected input in row \(index)")
        }
    }

    func testAHandwritingModalTouchAndRotation() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication(bundleIdentifier: "com.xiazhiyuan.flightrecorder.handwriting.h5")
        app.launch()
        let entry = app.buttons["第 2 行 / 联络记录 · 展开手写"]
        XCTAssertTrue(entry.waitForExistence(timeout: 15))
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label ENDSWITH '联络记录 · 展开手写'")).count, 8)
        entry.tap()
        let canvas = app.images["手写画布"]
        XCTAssertTrue(canvas.waitForExistence(timeout: 5))
        let from = canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.3))
        from.press(forDuration: 0.05, thenDragTo: canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.7)))
        XCTAssertTrue(app.buttons["↶ 撤销"].isEnabled)
        tap(CGPoint(x: 3, y: 3), in: app)
        XCTAssertTrue(app.buttons["保存并收起 ↙"].exists, "Backdrop tap closed the editor")
        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(canvas.exists)
        app.buttons["保存并收起 ↙"].tap()
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        XCTAssertFalse(app.textViews["record-row-2"].exists)
        app.buttons["TEST 保留下一次启动"].tap()
        app.terminate()
        app.launch()
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].waitForExistence(timeout: 15), "Stored ink was lost on app relaunch")
        app.buttons["下一页"].tap()
        XCTAssertFalse(app.images["第 2 行 / 联络记录的笔迹"].exists)
        app.buttons["上一页"].tap()
        entry.tap()
        XCTAssertTrue(app.buttons["清空笔迹"].isEnabled)
        app.buttons["清空笔迹"].tap()
        XCTAssertTrue(app.buttons["↶ 撤销"].isEnabled)
        app.buttons["↶ 撤销"].tap()
        let restored = NSPredicate(format: "enabled == true")
        expectation(for: restored, evaluatedWith: app.buttons["清空笔迹"])
        waitForExpectations(timeout: 4)
        app.buttons["清空笔迹"].tap()
        app.buttons["保存并收起 ↙"].tap()
        XCTAssertTrue(app.textViews["record-row-2"].exists)
    }

    func testToolbarSurfaceKeepsKeyboard() {
        let (app, note) = start()
        let up = app.buttons["↑"].frame
        let down = app.buttons["↓"].frame
        let qnh = app.buttons["QNH"].frame
        let points = [
            CGPoint(x: (up.maxX + down.minX) / 2, y: down.midY),
            CGPoint(x: down.midX, y: down.minY - 4),
            CGPoint(x: down.midX, y: down.maxY + 4),
            CGPoint(x: qnh.maxX + 20, y: qnh.midY),
        ]
        for (index, point) in points.enumerated() {
            tap(point, in: app)
            print("SURFACE_STEP \(index) keyboard=\(app.keyboards.count) row2=\(value(note))")
            XCTAssertTrue(app.keyboards.firstMatch.exists, "Toolbar surface dismissed keyboard at \(index)")
            XCTAssertEqual(value(note), "HD ")
        }
        assertOtherRowsEmpty(app, except: 2)
    }

    func testRepeatedGapTapsCannotSelectUnderlyingRow() {
        let (app, note) = start()
        let up = app.buttons["↑"].frame
        let down = app.buttons["↓"].frame
        let gap = CGPoint(x: (up.maxX + down.minX) / 2, y: down.midY)
        tap(gap, in: app)
        print("GAP_CHAIN_FIRST keyboard=\(app.keyboards.count)")
        tap(gap, in: app)
        XCTAssertTrue(app.buttons["↓"].waitForExistence(timeout: 5))
        app.buttons["↓"].tap()
        print("GAP_CHAIN_RESULT row2=\(value(note)) row4=\(value(app.textViews["record-row-4"]))")
        XCTAssertEqual(value(note), "HD ↓", "Repeated surface taps changed the shortcut owner")
        assertOtherRowsEmpty(app, except: 2)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
    }

    func testLowerRowShortcutsAfterNativeViewportPan() {
        let (app, note) = start(row: 6)
        app.buttons["↓"].tap(withNumberOfTaps: 5, numberOfTouches: 1)
        app.buttons["RCD"].tap()
        XCTAssertEqual(value(note), "HD ↓ ↓ ↓ ↓ ↓ RCD ")
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        assertOtherRowsEmpty(app, except: 6)
    }

    func testPortraitSwipeDoesNotInsertOrLoseFocus() {
        let (app, note) = start(row: 4, portrait: true)
        let before = app.buttons["RCD"].frame.minX
        let from = app.buttons["DR"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        from.press(forDuration: 0.1, thenDragTo: from.withOffset(CGVector(dx: -160, dy: 0)))
        XCTAssertEqual(value(note), "HD ", "Horizontal panning inserted a shortcut")
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        XCTAssertLessThan(app.buttons["RCD"].frame.minX, before, "Toolbar horizontal scrolling was lost")
        app.buttons["QNH"].tap()
        XCTAssertEqual(value(note), "HD QNH ")
        assertOtherRowsEmpty(app, except: 4)
    }

    func testZYNotesAndFifthCruiseSurviveHistory() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication(bundleIdentifier: "com.xiazhiyuan.flightrecorder.handwriting.h5")
        app.launch()
        let notesEntry = app.buttons["备注 · 展开手写"]
        XCTAssertTrue(notesEntry.waitForExistence(timeout: 15))
        notesEntry.tap()
        let canvas = app.images["手写画布"]
        XCTAssertTrue(canvas.waitForExistence(timeout: 5))
        canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.3)).press(forDuration: 0.05,
            thenDragTo: canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.6)))
        app.buttons["保存并收起 ↙"].tap()
        XCTAssertTrue(app.images["备注的笔迹"].exists)
        app.buttons["下一页"].tap()
        XCTAssertFalse(app.images["备注的笔迹"].exists)
        app.buttons["上一页"].tap()
        XCTAssertTrue(app.images["备注的笔迹"].exists)
        let fifth = app.textFields["check-4-oil-l"]
        XCTAssertTrue(fifth.waitForExistence(timeout: 5))
        for _ in 0..<3 where !fifth.isHittable {
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.67))
            from.press(forDuration: 0.1, thenDragTo: from.withOffset(CGVector(dx: 0, dy: -220)))
        }
        fifth.tap(); fifth.typeText("17.7")
        let flight = app.textFields["flightNo"]
        flight.tap(); flight.typeText("9875")
        app.buttons["保存"].tap()
        if app.alerts.firstMatch.waitForExistence(timeout: 3) { app.alerts.firstMatch.buttons.firstMatch.tap() }
        app.buttons["下一页"].tap()
        XCTAssertEqual(fifth.value as? String, "")
        XCTAssertFalse(app.images["备注的笔迹"].exists)
        app.buttons["记录夹"].tap()
        XCTAssertTrue(app.buttons["载入"].waitForExistence(timeout: 5))
        app.buttons["载入"].tap()
        XCTAssertEqual(fifth.value as? String, "17.7")
        XCTAssertTrue(app.images["备注的笔迹"].exists)
    }

    // Typing can enable the simulator's hardware-keyboard accessory. Keep this
    // storage test last so it does not alter the touch-only cases' setup.
    func testZZSyntheticRecordSaveAndLoad() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication(bundleIdentifier: "com.xiazhiyuan.flightrecorder.handwriting.h5")
        app.launch()
        let note = app.textViews["record-row-2"]
        XCTAssertTrue(note.waitForExistence(timeout: 15))
        note.tap()
        note.typeText("SYNTHETIC H5")
        let flight = app.textFields["flightNo"]
        flight.tap()
        flight.typeText("9876")
        app.buttons["保存"].tap()
        if app.alerts.firstMatch.waitForExistence(timeout: 3) { app.alerts.firstMatch.buttons.firstMatch.tap() }
        note.tap()
        note.typeText("RCD")
        XCTAssertTrue(value(note).contains("RCD"))
        XCTAssertNotEqual(value(note), "SYNTHETIC H5")
        app.buttons["记录夹"].tap()
        XCTAssertTrue(app.buttons["载入"].waitForExistence(timeout: 5))
        app.buttons["载入"].tap()
        XCTAssertEqual(value(note), "SYNTHETIC H5")
        XCTAssertEqual(flight.value as? String, "9876")
        assertOtherRowsEmpty(app, except: 2)
    }
}
