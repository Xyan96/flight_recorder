import XCTest

// Drives the installed formal Release product. No app fixtures or reset hooks.
@MainActor
final class RecoveryUITests: XCTestCase {
    private let bundle = "com.xiazhiyuan.flightrecorder"

    private func start(expectReadOnly: Bool = false) -> XCUIApplication {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication(bundleIdentifier: bundle)
        app.launch()
        dismissReadOnlyNotice(app, required: expectReadOnly)
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 20), app.debugDescription)
        return app
    }

    private func dismissReadOnlyNotice(_ app: XCUIApplication, required: Bool = false) {
        // A damaged JSON projection can show a blocking notice; a valid
        // checkpoint may leave only the persistent read-only banner. Handle
        // the optional alert, then assert the actual safety state in each test.
        let alert = app.alerts.firstMatch
        let present = alert.waitForExistence(timeout: required ? 15 : 1)
        if present {
            let notice = alert.staticTexts.matching(NSPredicate(format: "label CONTAINS '只读保护'" )).firstMatch
            if required { XCTAssertTrue(notice.exists, "Unexpected startup alert") }
            if notice.exists { tapNativeAlertButton(app, alert) }
        }
    }

    private func tapNativeAlertButton(_ app: XCUIApplication, _ alert: XCUIElement) {
        // Use the native button's known bounds. On this simulator a booting
        // WKWebView can make XCTest's interruption scan wait 60 seconds, so
        // the driver explicitly allows two cold-start confirmations.
        alert.buttons.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    private func attach(_ app: XCUIApplication, _ name: String) {
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
    }

    private func dismissAlert(_ app: XCUIApplication, containing text: String? = nil) {
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10), app.debugDescription)
        if let text = text { XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch.exists, alert.debugDescription) }
        attach(app, "Native feedback")
        tapNativeAlertButton(app, alert)
    }

    func test00FormalReleaseMainScreen() {
        let app = start()
        print("FORMAL_UI_HIERARCHY\n" + app.debugDescription)
        attach(app, "Formal Release main screen")
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label ENDSWITH '联络记录 · 展开手写'")).count + app.images.matching(NSPredicate(format: "label ENDSWITH '联络记录的笔迹'")).count, 8)
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 15))
    }

    func test10SyntheticQuickPhraseInkSaveRestart() {
        let app = start()
        XCTAssertGreaterThan(app.textFields.count, 4)
        let firstNote = app.textViews["第 1 行 / 联络记录"]
        firstNote.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5),
                      "Test prerequisite missing: simulator software keyboard is not displayed")
        XCTAssertTrue(app.buttons["HD"].waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["HD"].tap()
        app.buttons["QNH"].tap()
        XCTAssertTrue((firstNote.value as? String ?? "").contains("HD"))
        XCTAssertTrue((firstNote.value as? String ?? "").contains("QNH"))
        app.buttons["第 2 行 / 联络记录 · 展开手写"].tap()
        let canvas = app.images["手写画布"]
        XCTAssertTrue(canvas.waitForExistence(timeout: 5), app.debugDescription)
        canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.3))
            .press(forDuration: 0.1, thenDragTo: canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.7)))
        XCTAssertTrue(app.buttons["↶ 撤销"].isEnabled)
        app.buttons["↶ 撤销"].tap()
        XCTAssertFalse(app.buttons["↶ 撤销"].isEnabled)
        canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.7))
            .press(forDuration: 0.1, thenDragTo: canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.25)))
        app.buttons["保存并收起 ↙"].tap()
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        // XCTest typeText can connect a simulated hardware keyboard. Keep it
        // after the touch-only quick-phrase and handwriting checks.
        let aircraft = app.textFields["机号 B-"]
        XCTAssertTrue(aircraft.waitForExistence(timeout: 5), app.debugDescription)
        aircraft.tap(); aircraft.typeText("0001")
        let flight = app.textFields["航班号 CA"]
        flight.tap(); flight.typeText("9911")
        attach(app, "Synthetic ink and quick phrase")
        app.buttons["保存"].tap()
        dismissAlert(app, containing: "已保存")
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        XCTAssertTrue((app.textViews["第 1 行 / 联络记录"].value as? String ?? "").contains("QNH"))
        app.buttons["记录夹"].tap()
        XCTAssertTrue(app.buttons.matching(identifier: "载入").firstMatch.waitForExistence(timeout: 5))
        attach(app, "Saved synthetic record after restart")
        app.buttons["关闭"].tap()
    }

    func test20HealthyUpgradeRetained() {
        let app = start()
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9911"))
        XCTAssertTrue((app.textViews["第 1 行 / 联络记录"].value as? String ?? "").contains("QNH"))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        XCTAssertTrue(app.staticTexts["草稿已保存在本机"].waitForExistence(timeout: 10), app.debugDescription)
        app.buttons["保存"].tap(); dismissAlert(app, containing: "已保存")
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 15))
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9911"))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        app.buttons["记录夹"].tap()
        XCTAssertEqual(app.buttons.matching(identifier: "载入").count, 1)
        attach(app, "Version13 to14 retained text ink and one archive")
    }

    func test30DamagedStoreReadOnlyColdStart() {
        let app = start(expectReadOnly: true)
        let protected = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '本机记录处于只读保护'" )).firstMatch
        XCTAssertTrue(protected.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9914"), app.debugDescription)
        app.buttons["保存"].tap()
        dismissAlert(app, containing: "未确认完成")
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9914"))
        attach(app, "Readable current projection rejects save with raw source untouched")
        XCUIDevice.shared.press(.home); app.activate()
        XCTAssertTrue(protected.waitForExistence(timeout: 10))
        app.terminate(); app.launch()
        dismissReadOnlyNotice(app, required: true)
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 15))
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9914"))
        XCTAssertTrue(protected.waitForExistence(timeout: 10))
    }

    func test40RescueExportCancel() {
        let app = start(expectReadOnly: true)
        app.buttons["记录夹"].tap()
        let rescue = app.buttons["导出救援文件"]
        XCTAssertTrue(rescue.waitForExistence(timeout: 10), app.debugDescription)
        rescue.tap()
        let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "取消"])).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 20), app.debugDescription)
        attach(app, "Version3 native export picker")
        cancel.tap(); dismissAlert(app, containing: "取消导出")
        XCTAssertTrue(rescue.exists); XCTAssertTrue(rescue.isEnabled)
        app.buttons["关闭"].tap()
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9914"))
    }

    func test50RescueExportSave() {
        let app = start(expectReadOnly: true)
        app.buttons["记录夹"].tap(); app.buttons["导出救援文件"].tap()
        let save = app.navigationBars["FullDocumentManagerViewControllerNavigationBar"].buttons.matching(NSPredicate(format: "label IN %@", ["保存", "Save"])).firstMatch
        XCTAssertTrue(save.waitForExistence(timeout: 20), app.debugDescription)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label IN %@ OR identifier IN %@", ["我的iPad", "我的 iPad", "On My iPad"], ["我的iPad", "我的 iPad", "On My iPad"])).firstMatch.exists, app.debugDescription)
        XCTAssertTrue(save.isEnabled, app.debugDescription)
        attach(app, "Saving forensic rescue file only to isolated provider")
        save.tap(); dismissAlert(app, containing: "救援文件已导出")
        XCTAssertTrue(app.buttons["导出救援文件"].exists)
    }
    func test60HealthyNativeImportCancel() {
        let app = start()
        app.buttons["记录夹"].tap()
        let original = app.buttons.matching(identifier: "载入").count
        XCTAssertEqual(original, 1)
        app.buttons["导入备份"].tap()
        let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "取消"])).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 15), app.debugDescription)
        attach(app, "Healthy native import picker cancel")
        cancel.tap(); dismissAlert(app, containing: "取消导入")
        XCTAssertEqual(app.buttons.matching(identifier: "载入").count, original)
        app.buttons["关闭"].tap()
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9911"))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
    }

    func test70HealthyRejectsRescueImport() {
        let app = start()
        app.buttons["记录夹"].tap()
        let original = app.buttons.matching(identifier: "载入").count
        XCTAssertEqual(original, 1)
        app.buttons["导入备份"].tap()
        let rescue = app.cells.matching(NSPredicate(format: "label BEGINSWITH 'flight-log-rescue-native-verified'" )).firstMatch
        if !rescue.waitForExistence(timeout: 5) {
            let local = app.staticTexts.matching(NSPredicate(format: "label IN %@ OR identifier IN %@", ["我的iPad", "我的 iPad", "On My iPad"], ["我的iPad", "我的 iPad", "On My iPad"])).firstMatch
            XCTAssertTrue(local.waitForExistence(timeout: 5), app.debugDescription)
            local.tap()
        }
        XCTAssertTrue(rescue.waitForExistence(timeout: 15), app.debugDescription)
        rescue.tap(); dismissAlert(app, containing: "这是救援文件")
        XCTAssertEqual(app.buttons.matching(identifier: "载入").count, original)
        app.buttons["关闭"].tap()
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9911"))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        attach(app, "Native version3 import explicitly rejected without changing history or draft")
    }

    func test90LargeNativeStoreSaveRestart() {
        let app = start()
        XCTAssertTrue(app.staticTexts["草稿已保存在本机"].waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9984"))
        XCTAssertTrue(app.staticTexts["第 1 页 / 共 5 页"].exists)
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        app.buttons["保存"].tap()
        dismissAlert(app, containing: "已保存")
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        XCTAssertTrue(app.staticTexts["草稿已保存在本机"].waitForExistence(timeout: 15))
        app.buttons["记录夹"].tap()
        XCTAssertEqual(app.buttons.matching(identifier: "载入").count, 1)
        attach(app, "Large native vector draft and archive after restart")
    }
}
