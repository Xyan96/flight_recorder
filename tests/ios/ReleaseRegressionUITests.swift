import XCTest

// Drives the installed formal Release product. No app fixtures or reset hooks.
@MainActor
final class ReleaseRegressionUITests: XCTestCase {
    private let bundle = "com.xiazhiyuan.flightrecorder"

    private func start() -> XCUIApplication {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication(bundleIdentifier: bundle)
        app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 20), app.debugDescription)
        return app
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
        alert.buttons.firstMatch.tap()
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

    func test20NativeExportCancel() {
        let app = start()
        app.buttons["记录夹"].tap()
        app.buttons["导出备份"].tap()
        let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "取消"])).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 15), app.debugDescription)
        attach(app, "Native Files export picker")
        print("EXPORT_PICKER_HIERARCHY\n" + app.debugDescription)
        cancel.tap()
        dismissAlert(app, containing: "取消导出")
        XCTAssertTrue(app.buttons["导出备份"].exists)
    }

    func test15MigratedLegacyRecordRetained() {
        let app = start()
        XCTAssertTrue((app.textFields["机号 B-"].value as? String ?? "").contains("0001"))
        XCTAssertTrue((app.textFields["航班号 CA"].value as? String ?? "").contains("9911"))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        XCTAssertTrue((app.textViews["第 1 行 / 联络记录"].value as? String ?? "").contains("QNH"))
        XCTAssertTrue(app.staticTexts["草稿已保存在本机"].waitForExistence(timeout: 10), app.debugDescription)
        app.buttons["记录夹"].tap()
        XCTAssertEqual(app.buttons.matching(identifier: "载入").count, 1)
        app.buttons.matching(identifier: "载入").firstMatch.tap()
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].waitForExistence(timeout: 10))
        app.buttons["保存"].tap()
        dismissAlert(app, containing: "已保存")
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        attach(app, "Legacy 1.1(12) data retained by native 1.2(13) migration")
    }

    func test30LegacyRecordSaveRestart() {
        let app = start()
        app.buttons["保存"].tap()
        dismissAlert(app, containing: "已保存")
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 15))
        app.buttons["记录夹"].tap()
        XCTAssertTrue(app.buttons.matching(identifier: "载入").firstMatch.waitForExistence(timeout: 5))
        attach(app, "Legacy record after save and restart")
    }

    func test40NativeExportSave() {
        let app = start()
        app.buttons["记录夹"].tap()
        XCTAssertTrue(app.buttons.matching(identifier: "载入").firstMatch.exists)
        app.buttons["导出备份"].tap()
        let save = app.navigationBars["FullDocumentManagerViewControllerNavigationBar"].buttons.matching(NSPredicate(format: "label IN %@", ["保存", "Save"])).firstMatch
        XCTAssertTrue(save.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(app.staticTexts.matching(identifier: "我的iPad").firstMatch.exists, "Export must remain on this isolated iPad")
        XCTAssertTrue(save.isEnabled, app.debugDescription)
        attach(app, "Native local Files save")
        print("NATIVE_EXPORTED_FILENAME " + String(describing: app.textFields["DOCPicker.filenameTextField"].value))
        save.tap()
        dismissAlert(app, containing: "备份已导出")
    }

    func test50RestoreVerifiedSyntheticBackup() {
        let app = start()
        app.buttons["记录夹"].tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'CA9911'")).firstMatch.exists)
        XCTAssertEqual(app.buttons.matching(identifier: "删除").count, 1, "Only the single synthetic record may be removed")
        app.buttons["删除"].tap()
        let confirmation = app.alerts.firstMatch
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        confirmation.buttons.matching(NSPredicate(format: "NOT (label IN %@)", ["取消", "Cancel"])).firstMatch.tap()
        dismissAlert(app, containing: "已删除")
        XCTAssertEqual(app.buttons.matching(identifier: "载入").count, 0)
        app.buttons["导入备份"].tap()
        let backup = app.cells.matching(NSPredicate(format: "label BEGINSWITH 'flight-log-local-records-'")).firstMatch
        if !backup.waitForExistence(timeout: 5) {
            let local = app.staticTexts.matching(identifier: "我的iPad").firstMatch
            XCTAssertTrue(local.waitForExistence(timeout: 5), app.debugDescription)
            local.tap()
        }
        XCTAssertTrue(backup.waitForExistence(timeout: 10), app.debugDescription)
        attach(app, "Native Files import")
        // File-name text is a separate accessibility element in the iPadOS27
        // Files provider. Select the actual document thumbnail in its cell.
        XCTAssertTrue(backup.isHittable, backup.debugDescription)
        backup.tap()
        attach(app, "Native document selection result")
        dismissAlert(app, containing: "备份已合并")
        XCTAssertTrue(app.buttons.matching(identifier: "载入").firstMatch.exists)
        app.buttons.matching(identifier: "载入").firstMatch.tap()
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].waitForExistence(timeout: 5))
        XCTAssertTrue((app.textViews["第 1 行 / 联络记录"].value as? String ?? "").contains("QNH"))
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        attach(app, "Restored synthetic ink after restart")
    }

    func test60NativeImportCancel() {
        let app = start()
        app.buttons["记录夹"].tap()
        let originalRecordCount = app.buttons.matching(identifier: "载入").count
        app.buttons["导入备份"].tap()
        let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "取消"])).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 15), app.debugDescription)
        attach(app, "Native Files import cancellation")
        cancel.tap()
        dismissAlert(app, containing: "取消导入")
        XCTAssertEqual(app.buttons.matching(identifier: "载入").count, originalRecordCount)
    }

    func test70RemarkInkBackgroundAndRestart() {
        let app = start()
        app.buttons["备注 · 展开手写"].tap()
        let canvas = app.images["手写画布"]
        XCTAssertTrue(canvas.waitForExistence(timeout: 5), app.debugDescription)
        canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.3))
            .press(forDuration: 0.1, thenDragTo: canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.7)))
        app.buttons["保存并收起 ↙"].tap()
        XCTAssertTrue(app.images["备注的笔迹"].exists)
        app.buttons["保存"].tap()
        dismissAlert(app, containing: "已保存")
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.images["备注的笔迹"].exists)
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["记录夹"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.images["备注的笔迹"].exists)
        XCTAssertTrue(app.images["第 2 行 / 联络记录的笔迹"].exists)
        attach(app, "Remark and communication ink after scene reactivation and restart")
    }

    func test80LargeNativeStoreSaveRestart() {
        let app = start()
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
