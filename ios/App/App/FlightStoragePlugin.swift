import Foundation
import Capacitor

@objc(FlightStoragePlugin)
public final class FlightStoragePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "FlightStoragePlugin"
    public let jsName = "FlightStorage"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openStore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recoverStore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "commit", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise)
    ]
    private let queue = DispatchQueue(label: "flight-recorder.storage")
    private var store: FlightStore?
    private var readyForWrites = false
    private var recovery: FlightStoreRecoveryCapture?

    private func locations() throws -> (database: URL, vault: URL) {
        let manager = FileManager.default
        let support = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let directory = support.appendingPathComponent("FlightRecorderStorage", isDirectory: true)
        if !manager.fileExists(atPath: directory.path) {
            try manager.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            #if os(iOS)
            try manager.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: directory.path)
            #endif
        }
        return (directory.appendingPathComponent("store-v2.sqlite3"), support.appendingPathComponent("FlightRecorderRecovery", isDirectory: true))
    }

    private func retain(_ capture: FlightStoreRecoveryCapture, vault: URL) -> FlightStoreRecoveryCapture {
        var retained = capture
        do {
            try FileManager.default.createDirectory(at: vault, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let destination = vault.appendingPathComponent(capture.id, isDirectory: true)
            try FileManager.default.moveItem(at: capture.directory, to: destination)
            retained = FlightStoreRecoveryCapture(id: capture.id, directory: destination, report: capture.report, currentValues: capture.currentValues, legacyValues: capture.legacyValues)
        } catch { /* The captured temporary copy is retained for this session. */ }
        recovery = retained
        FlightRecoveryRegistry.register(retained)
        return retained
    }

    private func reject(_ call: CAPPluginCall, error: Error) {
        if let error = error as? FlightStoreError { call.reject(error.message, error.code) }
        else { call.reject(FlightStoreError.unavailable.message, FlightStoreError.unavailable.code) }
    }

    private func perform(_ call: CAPPluginCall, _ action: @escaping (FlightStore) throws -> [String: Any]) {
        queue.async {
            do {
                guard self.readyForWrites, let store = self.store else {
                    throw FlightStoreError(code: "STORE_NOT_READY", message: "本机存储处于只读保护，原值未改动，请导出救援文件。")
                }
                call.resolve(try action(store))
            } catch { self.reject(call, error: error) }
        }
    }

    @objc public func openStore(_ call: CAPPluginCall) {
        let legacy = call.getObject("legacy") ?? [:]
        let readable = call.getBool("legacyReadable") ?? false
        queue.async {
            var captured: FlightStoreRecoveryCapture?
            var vault: URL?
            do {
                let locations = try self.locations()
                vault = locations.vault
                // A missing main file does not make surviving WAL/journal
                // evidence a new empty store. Capture it before any SQLite open.
                if ["", "-wal", "-shm", "-journal"].contains(where: { FileManager.default.fileExists(atPath: locations.database.path + $0) }) {
                    let copy = FlightStoreRecovery.capture(sourceURL: locations.database, parentDirectory: FileManager.default.temporaryDirectory.appendingPathComponent("FlightStoreProbe", isDirectory: true))
                    captured = copy
                    guard copy.report["status"] as? String == "captured",
                          (copy.report["sourceStability"] as? [String: Any])?["status"] as? String == "stable" else {
                        throw FlightStoreError(code: "STORE_RECOVERY_REQUIRED", message: "数据库读取未能确认，原文件未改动，请导出救援文件。")
                    }
                    // Only the disposable analysis copy reaches the read-only
                    // validator. No live-source SQLite sidecars are touched.
                    _ = try FlightStore.inspectAnalysisCopy(at: copy.directory.appendingPathComponent("analysis/store-v2.sqlite3"))
                }
                if self.store == nil { self.store = try FlightStore(url: locations.database) }
                guard let store = self.store else { throw FlightStoreError.unavailable }
                let opened = try store.open(legacy: legacy, allowMigration: readable)
                self.readyForWrites = true
                if let captured = captured { try? FileManager.default.removeItem(at: captured.directory) }
                call.resolve(opened)
            } catch {
                self.readyForWrites = false
                if let captured = captured, let vault = vault { _ = self.retain(captured, vault: vault) }
                self.reject(call, error: error)
            }
        }
    }

    @objc public func recoverStore(_ call: CAPPluginCall) {
        let refresh = call.getBool("refresh") ?? false
        queue.async {
            self.readyForWrites = false
            do {
                if refresh || self.recovery == nil {
                    let locations = try self.locations()
                    let captured = FlightStoreRecovery.capture(sourceURL: locations.database, parentDirectory: FileManager.default.temporaryDirectory.appendingPathComponent("FlightStoreProbe", isDirectory: true))
                    _ = self.retain(captured, vault: locations.vault)
                }
                guard let capture = self.recovery else { throw FlightStoreError.unavailable }
                var result = capture.bridgeSummary()
                result["currentValues"] = capture.currentValues
                result["legacyValues"] = capture.legacyValues
                result["captureIDs"] = FlightRecoveryRegistry.ids()
                call.resolve(result)
            } catch { self.reject(call, error: error) }
        }
    }

    @objc public func commit(_ call: CAPPluginCall) {
        guard let token = call.getString("token"), let base = call.getInt("baseRevision"), let changes = call.getObject("changes") else {
            call.reject("保存请求不完整。", "STORE_INVALID_REQUEST"); return
        }
        perform(call) { try $0.commit(token: token, baseRevision: base, changes: changes) }
    }

    @objc public func status(_ call: CAPPluginCall) {
        guard let token = call.getString("token") else { call.reject("保存请求不完整。", "STORE_INVALID_REQUEST"); return }
        perform(call) { try $0.status(token: token) }
    }
}
