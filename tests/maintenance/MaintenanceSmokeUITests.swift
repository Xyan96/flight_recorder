import XCTest

// One fictional-only smoke against the untouched unsigned Release artifact.
@MainActor
final class MaintenanceSmokeUITests: XCTestCase {
    func test15FictionalTextInkSaveRestart() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication(bundleIdentifier: "com.xiazhiyuan.flightrecorder")
        app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 20), app.debugDescription)
        XCTAssertTrue(app.staticTexts["草稿已保存在本机"].waitForExistence(timeout: 60), app.debugDescription)
        let note = app.textViews["第 1 行 / 联络记录"]
        note.tap(); note.typeText("FICTIONAL MAINTENANCE 15")
        app.buttons["第 2 行 / 联络记录 · 展开手写"].tap()
        let canvas = app.images["手写画布"]
        XCTAssertTrue(canvas.waitForExistence(timeout: 5))
        canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.3))
            .press(forDuration: 0.1, thenDragTo: canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.6)))
        app.buttons["保存并收起 ↙"].tap()
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        let aircraft = app.textFields["机号 B-"]
        aircraft.tap(); aircraft.typeText("0015")
        let flight = app.textFields["航班号 CA"]
        flight.tap(); flight.typeText("9915")
        app.buttons["保存"].tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 15))
        XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS '已保存'" )).firstMatch.exists)
        alert.buttons.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts["草稿已保存在本机"].waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9915"))
        XCTAssertTrue((app.textFields["机号 B-"].value as? String ?? "").contains("0015"))
        XCTAssertTrue((app.textViews["第 1 行 / 联络记录"].value as? String ?? "").contains("FICTIONAL MAINTENANCE 15"))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        app.buttons["记录夹"].tap()
        XCTAssertEqual(app.buttons.matching(identifier: "载入").count, 1)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Final maintenance Release fictional record after cold restart"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        app.buttons["关闭"].tap()
    }
}
