import Capacitor
import UIKit
import UniformTypeIdentifiers
import CoreFoundation
import WebKit

// The installed WKWebView cannot rely on a browser download attribute to save
// a Blob. Export a local file through the system Files picker instead.
@objc(FlightBackupPlugin)
public final class FlightBackupPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    public let identifier = "FlightBackupPlugin"
    public let jsName = "FlightBackup"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "exportBackup", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exportRescue", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "importBackup", returnType: CAPPluginReturnPromise)
    ]
    private enum Operation { case preparingExport, exporting, selectingImport, readingImport }
    private var pendingCall: CAPPluginCall?
    private var operation: Operation?
    private var temporaryDirectory: URL?
    private weak var activePicker: UIDocumentPickerViewController?

    @objc public func exportBackup(_ call: CAPPluginCall) { beginExport(call, rescue: false) }
    @objc public func exportRescue(_ call: CAPPluginCall) { beginExport(call, rescue: true) }

    private func beginExport(_ call: CAPPluginCall, rescue: Bool) {
        guard let text = call.getString("data"), let data = text.data(using: .utf8),
              let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = payload["version"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(),
              rescue ? (version.doubleValue == 3 && payload["kind"] as? String == "flight-log-rescue") : ([1.0, 2.0].contains(version.doubleValue) && payload["records"] is [Any]) else {
            call.reject("备份数据格式不正确，原记录未改动。", "BACKUP_INVALID_DATA"); return
        }
        let ids = call.getArray("captureIDs", String.self) ?? []
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { call.reject("导出窗口不可用。", "BACKUP_UNAVAILABLE"); return }
            guard self.pendingCall == nil else { call.reject("已有备份窗口，请先完成或取消。", "BACKUP_BUSY"); return }
            guard let presenter = self.bridge?.viewController, presenter.viewIfLoaded?.window != nil,
                  presenter.presentedViewController == nil else {
                call.reject("暂时无法显示保存窗口，请关闭其他系统窗口后重试。", "BACKUP_NO_PRESENTER"); return
            }
            let filename = call.getString("filename") ?? "flight-log-backup.json"
            guard filename == (filename as NSString).lastPathComponent, filename.hasSuffix(".json"), filename.count <= 160 else {
                call.reject("备份文件名不正确。", "BACKUP_INVALID_FILENAME"); return
            }
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("FlightBackup-" + UUID().uuidString, isDirectory: true)
            self.temporaryDirectory = folder; self.pendingCall = call; self.operation = .preparingExport
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                    let file = folder.appendingPathComponent(filename)
                    if rescue { _ = try FlightRescueExport.write(payload: payload, entries: FlightRecoveryRegistry.entries(ids), to: file) }
                    else { try data.write(to: file, options: .atomic); guard try Data(contentsOf: file) == data else { throw CocoaError(.fileWriteUnknown) } }
                    DispatchQueue.main.async {
                        guard self.pendingCall === call else { try? FileManager.default.removeItem(at: folder); return }
                        guard presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil,
                              UIApplication.shared.applicationState == .active else {
                            self.fail(call, message: "导出准备期间应用已离开前台，文件未确认保存。请回到应用后重试，原值与救援副本均保留。", code: "BACKUP_NOT_FOREGROUND"); return
                        }
                        let picker = UIDocumentPickerViewController(forExporting: [file], asCopy: true)
                        picker.delegate = self; picker.modalPresentationStyle = .formSheet
                        if let popover = picker.popoverPresentationController {
                            popover.sourceView = presenter.view; popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1); popover.permittedArrowDirections = []
                        }
                        self.operation = .exporting; self.activePicker = picker
                        presenter.view.endEditing(true)
                        presenter.present(picker, animated: true) { picker.presentationController?.delegate = self }
                    }
                } catch {
                    DispatchQueue.main.async {
                        guard self.pendingCall === call else { try? FileManager.default.removeItem(at: folder); return }
                        self.fail(call, message: "无法创建或校验导出文件，请保留当前页面和原应用后重试。", code: "BACKUP_WRITE_FAILED")
                    }
                }
            }
        }
    }

    private func fail(_ call: CAPPluginCall, message: String, code: String) {
        guard pendingCall === call else { return }
        pendingCall = nil; operation = nil; activePicker = nil; cleanTemporaryFile(); call.reject(message, code)
    }

    @objc public func importBackup(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { call.reject("导入窗口不可用。", "BACKUP_UNAVAILABLE"); return }
            guard self.pendingCall == nil else { call.reject("已有备份窗口，请先完成或取消。", "BACKUP_BUSY"); return }
            guard let presenter = self.bridge?.viewController,
                  presenter.viewIfLoaded?.window != nil,
                  presenter.presentedViewController == nil else {
                call.reject("暂时无法显示文件窗口，请关闭其他系统窗口后重试。", "BACKUP_NO_PRESENTER")
                return
            }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.json], asCopy: true)
            picker.allowsMultipleSelection = false
            picker.delegate = self
            picker.modalPresentationStyle = .formSheet
            self.pendingCall = call
            self.operation = .selectingImport
            self.activePicker = picker
            presenter.view.endEditing(true)
            presenter.present(picker, animated: true) {
                picker.presentationController?.delegate = self
            }
        }
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard controller === activePicker else { return }
        guard !urls.isEmpty else { finish(cancelled: true); return }
        guard operation == .selectingImport, let file = urls.first else { finish(cancelled: false); return }
        operation = .readingImport
        let selectedCall = pendingCall
        // Access only the file explicitly selected in the system picker. Do not
        // retain a security-scoped bookmark or modify/delete the selected file.
        DispatchQueue.global(qos: .userInitiated).async {
            let scoped = file.startAccessingSecurityScopedResource()
            defer { if scoped { file.stopAccessingSecurityScopedResource() } }
            var coordinationError: NSError?
            var readResult: Result<String, Error>?
            NSFileCoordinator().coordinate(readingItemAt: file, options: [], error: &coordinationError) { url in
                readResult = Result {
                    return try FlightBackupInput.read(url)
                }
            }
            DispatchQueue.main.async {
                guard let call = self.pendingCall, call === selectedCall, controller === self.activePicker else { return }
                self.pendingCall = nil
                self.operation = nil
                self.activePicker = nil
                if coordinationError == nil, case .success(let text) = readResult {
                    call.resolve(["status": "selected", "data": text])
                } else {
                    if case .failure(let error as FlightStoreError) = readResult { call.reject(error.message, error.code) }
                    else { call.reject("无法读取所选备份文件，原记录未改动。请确认文件已下载到本机后重试。", "BACKUP_READ_FAILED") }
                }
            }
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard controller === activePicker else { return }
        finish(cancelled: true)
    }

    public func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard presentationController.presentedViewController === activePicker, operation != .readingImport else { return }
        finish(cancelled: true)
    }

    private func finish(cancelled: Bool) {
        guard let call = pendingCall else { return }
        pendingCall = nil
        operation = nil
        activePicker = nil
        call.resolve(["status": cancelled ? "cancelled" : "saved"])
        cleanTemporaryFile()
    }

    private func cleanTemporaryFile() {
        if let folder = temporaryDirectory { try? FileManager.default.removeItem(at: folder) }
        temporaryDirectory = nil
    }
}

class FlightBridgeViewController: CAPBridgeViewController {
    private static let defaultLightBackground = UIColor(red: 231.0 / 255.0, green: 225.0 / 255.0, blue: 212.0 / 255.0, alpha: 1.0)
    private var themeColorObservation: NSKeyValueObservation?
    private var pageLoadObservation: NSKeyValueObservation?
    private var lastCornerInset: CGFloat?
    private var currentStatusBarStyle: UIStatusBarStyle = .darkContent

    override var preferredStatusBarStyle: UIStatusBarStyle {
        currentStatusBarStyle
    }

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(FlightBackupPlugin())
        bridge?.registerPluginInstance(FlightStoragePlugin())
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        applyChromeAppearance(Self.defaultLightBackground)
        guard let webView else { return }
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        if #available(iOS 26.0, *) {
            // A new document loses its CSS variables even if the window hasn't moved.
            pageLoadObservation = webView.observe(\.isLoading, options: [.initial, .new]) { [weak self] webView, _ in
                guard !webView.isLoading else { return }
                self?.lastCornerInset = nil
                self?.updateWindowCornerInset()
            }
        }
        if let themeColor = webView.themeColor {
            applyChromeAppearance(themeColor)
        }
        themeColorObservation = webView.observe(\.themeColor, options: [.new]) { [weak self] webView, _ in
            guard let color = webView.themeColor else { return }
            DispatchQueue.main.async {
                self?.applyChromeAppearance(color)
            }
        }
    }

    deinit {
        pageLoadObservation?.invalidate()
        themeColorObservation?.invalidate()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateWindowCornerInset()
    }

    private func updateWindowCornerInset() {
        guard #available(iOS 26.0, *), let webView, webView.window != nil, !webView.isLoading else { return }
        // The ordinary safe area can include the iPad window controls. Keep the
        // web view edge-to-edge and let only the first caption avoid that corner.
        let inset = webView.edgeInsets(for: .safeArea(cornerAdaptation: .horizontal)).left
        guard inset != lastCornerInset else { return }
        lastCornerInset = inset
        webView.evaluateJavaScript("document.documentElement.style.setProperty('--window-corner-left', '\(inset)px')")
    }

    private func applyChromeAppearance(_ color: UIColor) {
        view.backgroundColor = color
        if let webView {
            webView.backgroundColor = color
            webView.scrollView.backgroundColor = color
            webView.underPageBackgroundColor = color
        }
        let nextStyle: UIStatusBarStyle = Self.isDark(color) ? .lightContent : .darkContent
        if nextStyle != currentStatusBarStyle {
            currentStatusBarStyle = nextStyle
            setNeedsStatusBarAppearanceUpdate()
        }
    }

    private static func isDark(_ color: UIColor) -> Bool {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard color.getRed(&r, green: &g, blue: &b, alpha: &a) else { return false }
        let luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
        return luminance < 0.5
    }
}
