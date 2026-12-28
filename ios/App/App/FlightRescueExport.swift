import Foundation
import CryptoKit
import Darwin

struct FlightRegisteredRecovery {
    let capture: FlightStoreRecoveryCapture
    let manifestSHA256: String?
}

enum FlightRecoveryRegistry {
    private static let lock = NSLock()
    private static var captures: [String: FlightRegisteredRecovery] = [:]
    private static var order: [String] = []

    static func register(_ capture: FlightStoreRecoveryCapture) {
        let manifest = try? FlightRescueExport.digest(capture.directory.appendingPathComponent("manifest.json"))
        lock.lock(); defer { lock.unlock() }
        if captures[capture.id] == nil { order.append(capture.id) }
        captures[capture.id] = FlightRegisteredRecovery(capture: capture, manifestSHA256: manifest)
    }

    static func ids() -> [String] { lock.lock(); defer { lock.unlock() }; return order }

    static func entries(_ ids: [String]) throws -> [FlightRegisteredRecovery] {
        lock.lock(); defer { lock.unlock() }
        guard Set(ids).count == ids.count, ids.allSatisfy({ captures[$0] != nil }) else {
            throw FlightStoreError(code: "RECOVERY_CAPTURE_MISSING", message: "救援副本暂不可用，原数据库未改动，请重新读取救援副本。")
        }
        return ids.map { captures[$0]! }
    }
}

// Stream raw SQLite evidence into JSON without sending it through WKWebView or
// materializing the complete base64 archive in memory. v3 is deliberately not a
// normal importable backup: unknown raw values must never be silently ignored.
enum FlightRescueExport {
    static func digest(_ url: URL) throws -> String {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var hash = SHA256()
        while let block = try file.read(upToCount: 64 * 1024), !block.isEmpty { hash.update(data: block) }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func write(payload: [String: Any], entries: [FlightRegisteredRecovery], to url: URL) throws -> [String: Any] {
        guard JSONSerialization.isValidJSONObject(payload),
              entries.allSatisfy({ JSONSerialization.isValidJSONObject($0.capture.report) }),
              let version = payload["version"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version.doubleValue == 3,
              payload["kind"] as? String == "flight-log-rescue" else {
            throw FlightStoreError.unavailable
        }
        let descriptor = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL, S_IRUSR | S_IWUSR)
        guard descriptor >= 0 else { throw FlightStoreError.unavailable }
        let output = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var outputHash = SHA256(), bytes: Int = 0
        func put(_ data: Data) throws { try output.write(contentsOf: data); outputHash.update(data: data); bytes += data.count }
        func text(_ string: String) throws { try put(Data(string.utf8)) }
        func json(_ value: Any) throws { try put(JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys])) }
        func stream(_ file: URL, expected: String) throws {
            guard try digest(file) == expected else { throw FlightStoreError.unavailable }
            let input = try FileHandle(forReadingFrom: file)
            defer { try? input.close() }
            var hash = SHA256()
            while let block = try input.read(upToCount: 64 * 1024), !block.isEmpty { hash.update(data: block); try put(block) }
            guard hash.finalize().map({ String(format: "%02x", $0) }).joined() == expected else { throw FlightStoreError.unavailable }
        }
        func base64(_ file: URL, expected: String, expectedBytes: Int) throws {
            let input = try FileHandle(forReadingFrom: file)
            defer { try? input.close() }
            var hash = SHA256(), remainder = Data(), count = 0
            while let block = try input.read(upToCount: 48 * 1024), !block.isEmpty {
                hash.update(data: block); count += block.count; remainder.append(block)
                let length = remainder.count / 3 * 3
                if length > 0 { try put(remainder.prefix(length).base64EncodedData()); remainder.removeFirst(length) }
            }
            if !remainder.isEmpty { try put(remainder.base64EncodedData()) }
            guard count == expectedBytes, hash.finalize().map({ String(format: "%02x", $0) }).joined() == expected else {
                throw FlightStoreError(code: "RECOVERY_COPY_CHANGED", message: "救援副本校验未通过，未确认导出，请保留原应用。")
            }
        }
        do {
            try text("{")
            let keys = payload.keys.filter { $0 != "nativeRecoveryCaptures" }.sorted()
            for (index, key) in keys.enumerated() {
                if index > 0 { try text(",") }; try json(key); try text(":"); try json(payload[key]!)
            }
            if !keys.isEmpty { try text(",") }
            try text("\"nativeRecoveryCaptures\":[")
            for (index, entry) in entries.enumerated() {
                if index > 0 { try text(",") }
                let capture = entry.capture
                try text("{\"captureID\":"); try json(capture.id); try text(",\"manifestSHA256\":")
                if let expected = entry.manifestSHA256 {
                    try json(expected); try text(",\"manifest\":")
                    try stream(capture.directory.appendingPathComponent("manifest.json"), expected: expected)
                } else {
                    let bytes = try JSONSerialization.data(withJSONObject: capture.report, options: [.fragmentsAllowed, .sortedKeys])
                    try json(SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined())
                    try text(",\"manifest\":"); try put(bytes)
                }
                try text(",\"rawFiles\":[")
                let files = (capture.report["sourceFiles"] as? [[String: Any]] ?? []).filter { $0["captured"] as? Bool == true }
                for (fileIndex, file) in files.enumerated() {
                    guard let name = file["name"] as? String, name == (name as NSString).lastPathComponent,
                          let expected = file["sha256"] as? String, let size = file["bytes"] as? NSNumber else { throw FlightStoreError.unavailable }
                    if fileIndex > 0 { try text(",") }
                    try text("{\"name\":"); try json(name); try text(",\"sha256\":"); try json(expected)
                    try text(",\"bytes\":"); try json(size); try text(",\"dataBase64\":\"")
                    try base64(capture.directory.appendingPathComponent("source").appendingPathComponent(name), expected: expected, expectedBytes: size.intValue)
                    try text("\"}")
                }
                try text("]}")
            }
            try text("]}"); try output.synchronize(); try output.close()
            let digest = outputHash.finalize().map { String(format: "%02x", $0) }.joined()
            guard try self.digest(url) == digest else { throw FlightStoreError.unavailable }
            return ["sha256": digest, "bytes": bytes, "captures": entries.count]
        } catch {
            try? output.close()
            // Only the newly created incomplete export is removed. Captured
            // evidence and the source database are never cleaned here.
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }
}

enum FlightBackupInput {
    static let maximumBytes = 64 * 1024 * 1024

    static func read(_ url: URL, limit: Int = maximumBytes) throws -> String {
        if let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > limit {
            throw FlightStoreError(code: "BACKUP_TOO_LARGE", message: "文件过大，未导入任何记录。请保留原文件并在电脑离线检查。")
        }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var data = Data()
        while let block = try handle.read(upToCount: min(1024 * 1024, max(1, limit - data.count + 1))), !block.isEmpty {
            guard block.count <= limit - data.count else {
                throw FlightStoreError(code: "BACKUP_TOO_LARGE", message: "文件过大，未导入任何记录。请保留原文件并在电脑离线检查。")
            }
            data.append(block)
        }
        guard let text = String(data: data, encoding: .utf8) else {
            throw FlightStoreError(code: "BACKUP_ENCODING_UNSUPPORTED", message: "备份不是可识别的 UTF-8 文件，原记录未改动。")
        }
        return text
    }
}
