import Foundation
import CryptoKit
import Darwin
import Dispatch

// Standalone tests: every input is invented beneath a fresh /tmp directory.
// Compile with FlightStore.swift, FlightStoreRecovery.swift, FlightRescueExport.swift.
private enum RescueTestFailure: Error, CustomStringConvertible {
    case failed(String)
    var description: String { switch self { case .failed(let message): return message } }
}

private func rescueRequire(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
    if try !condition() { throw RescueTestFailure.failed(message) }
}

private func rescueExpectError(_ code: String? = nil, _ action: () throws -> Void) throws {
    var caught = false
    do { try action() }
    catch {
        caught = true
        if let code {
            try rescueRequire((error as? FlightStoreError)?.code == code, "expected \(code), received \(error)")
        }
    }
    try rescueRequire(caught, "expected failure")
}

private func rescueDigest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private func rescueJSON(_ value: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .fragmentsAllowed])
}

private func rescueTree(_ directory: URL) throws -> [String: Data] {
    guard let iterator = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.isRegularFileKey]) else {
        throw RescueTestFailure.failed("fictional capture directory missing")
    }
    var result: [String: Data] = [:]
    for case let file as URL in iterator {
        if try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
            result[String(file.path.dropFirst(directory.path.count))] = try Data(contentsOf: file)
        }
    }
    return result
}

private func rescueFixture(_ root: URL, files: [(String, Data)], extra: [String: Any] = [:]) throws -> FlightStoreRecoveryCapture {
    let id = UUID().uuidString, directory = root.appendingPathComponent(id, isDirectory: true)
    let source = directory.appendingPathComponent("source", isDirectory: true)
    try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
    var inventory: [[String: Any]] = []
    for (name, data) in files {
        try data.write(to: source.appendingPathComponent(name))
        inventory.append(["name": name, "captured": true, "sourcePresent": true,
                          "bytes": data.count, "sha256": rescueDigest(data)])
    }
    var report: [String: Any] = ["version": 1, "format": "flight-recorder-native-recovery", "id": id,
                               "status": "captured", "sourceFiles": inventory,
                               "automaticRestoreVerified": false, "completeness": "notGuaranteed"]
    for (key, value) in extra { report[key] = value }
    try rescueJSON(report).write(to: directory.appendingPathComponent("manifest.json"))
    return FlightStoreRecoveryCapture(id: id, directory: directory, report: report, currentValues: [:], legacyValues: [:])
}

private func rescuePayload(_ extra: [String: Any] = [:]) -> [String: Any] {
    var result: [String: Any] = ["version": 3, "kind": "flight-log-rescue", "records": [],
                               "exportedAt": "2099-11-05T00:00:00Z", "fictional": true]
    for (key, value) in extra { result[key] = value }
    return result
}

private func rescueReadExport(_ url: URL, receipt: [String: Any]) throws -> [String: Any] {
    let data = try Data(contentsOf: url)
    try rescueRequire(receipt["sha256"] as? String == rescueDigest(data), "export receipt SHA256 matches exact bytes")
    try rescueRequire(receipt["bytes"] as? Int == data.count, "export receipt byte count matches exact bytes")
    guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw RescueTestFailure.failed("streamed export is a JSON object")
    }
    try rescueRequire(result["version"] as? Int == 3 && result["kind"] as? String == "flight-log-rescue", "v3 rescue identity retained")
    let captures = result["nativeRecoveryCaptures"] as? [[String: Any]] ?? []
    let manifests = try rescueManifestBytes(data)
    try rescueRequire(manifests.count == captures.count, "every capture has an exact manifest JSON span")
    for index in captures.indices {
        try rescueRequire(captures[index]["manifestSHA256"] as? String == rescueDigest(manifests[index]), "manifest SHA256 matches exact streamed JSON bytes")
    }
    return result
}

private func rescueManifestBytes(_ data: Data) throws -> [Data] {
    let marker = Data("\"manifest\":".utf8), bytes = [UInt8](data)
    var cursor = 0, results: [Data] = []
    while cursor < data.count, let range = data.range(of: marker, in: cursor..<data.count) {
        var index = range.upperBound
        while index < bytes.count && [UInt8(32), 9, 10, 13].contains(bytes[index]) { index += 1 }
        let start = index
        try rescueRequire(index < bytes.count && bytes[index] == 123, "manifest span starts with an object")
        var depth = 0, quoted = false, escaped = false, end: Int?
        while index < bytes.count {
            let byte = bytes[index]
            if quoted {
                if escaped { escaped = false }
                else if byte == 92 { escaped = true }
                else if byte == 34 { quoted = false }
            } else if byte == 34 { quoted = true }
            else if byte == 123 || byte == 91 { depth += 1 }
            else if byte == 125 || byte == 93 { depth -= 1; if depth == 0 { end = index + 1; break } }
            index += 1
        }
        guard let end else { throw RescueTestFailure.failed("manifest JSON span is balanced") }
        results.append(data.subdata(in: start..<end)); cursor = end
    }
    return results
}

private func rescueVerifyCapture(_ exported: [String: Any], capture: FlightStoreRecoveryCapture, files: [(String, Data)]) throws {
    try rescueRequire(exported["captureID"] as? String == capture.id, "capture token retained")
    try rescueRequire(try rescueJSON(exported["manifest"] as Any) == rescueJSON(capture.report), "manifest content preserved exactly as JSON")
    guard let raw = exported["rawFiles"] as? [[String: Any]] else { throw RescueTestFailure.failed("raw files array exists") }
    try rescueRequire(raw.count == files.count, "raw file count truthful")
    for (name, expected) in files {
        guard let file = raw.first(where: { $0["name"] as? String == name }), let base64 = file["dataBase64"] as? String else {
            throw RescueTestFailure.failed("raw file \(name) exported")
        }
        try rescueRequire(Data(base64Encoded: base64) == expected, "\(name) exact base64 round trip")
        try rescueRequire(file["bytes"] as? Int == expected.count, "\(name) exact raw size")
        try rescueRequire(file["sha256"] as? String == rescueDigest(expected), "\(name) SHA256 matches decoded bytes")
        try rescueRequire(!base64.contains("\n"), "\(name) base64 has no line breaks")
    }
}

@main struct NativeRescueExportTests {
    static func main() throws {
        var results: [[String: Any]] = []
        func test(_ name: String, _ action: (URL) throws -> Void) throws {
            let root = URL(fileURLWithPath: "/tmp/FlightRescueExport-FICTIONAL-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
            defer { try? FileManager.default.removeItem(at: root) }
            do { try action(root); results.append(["name": name, "passed": true]); print("PASS \(name)") }
            catch { results.append(["name": name, "passed": false, "error": String(describing: error)]); print("FAIL \(name): \(error)") }
        }

        try test("real capture exports invalid UTF8 evidence as valid v3 JSON") { root in
            let raw = Data([0xff, 0xc0, 0x80, 0, 0x61, 0x0a]), source = root.appendingPathComponent("store-v2.sqlite3")
            try raw.write(to: source)
            let capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: root.appendingPathComponent("captures"))
            let before = try rescueTree(capture.directory)
            FlightRecoveryRegistry.register(capture)
            let entries = try FlightRecoveryRegistry.entries([capture.id]), output = root.appendingPathComponent("rescue.json")
            let receipt = try FlightRescueExport.write(payload: rescuePayload(["quoted\"key\n": "FICTIONAL\0示例🙂", "nativeRecoveryCaptures": ["untrusted payload"]]), entries: entries, to: output)
            let json = try rescueReadExport(output, receipt: receipt)
            try rescueRequire(json["quoted\"key\n"] as? String == "FICTIONAL\0示例🙂", "payload JSON escaping and Unicode round trip")
            guard let captures = json["nativeRecoveryCaptures"] as? [[String: Any]], captures.count == 1 else { throw RescueTestFailure.failed("native capture replaces untrusted payload field") }
            try rescueVerifyCapture(captures[0], capture: capture, files: [(source.lastPathComponent, raw)])
            try rescueRequire(receipt["captures"] as? Int == 1, "receipt capture count")
            try rescueRequire(try rescueTree(capture.directory) == before, "successful export preserves complete capture")
            try rescueRequire(try Data(contentsOf: source) == raw, "successful export preserves original source bytes")
            if CommandLine.arguments.count > 1 {
                let artifacts = URL(fileURLWithPath: CommandLine.arguments[1]).deletingLastPathComponent()
                try FileManager.default.createDirectory(at: artifacts, withIntermediateDirectories: true)
                let fixture = artifacts.appendingPathComponent("cross-inspector-rescue.json")
                try Data(contentsOf: output).write(to: fixture, options: .atomic)
                try rescueJSON(["syntheticOnly": true, "receipt": receipt]).write(to: artifacts.appendingPathComponent("cross-inspector-receipt.json"), options: .atomic)
                print("CROSS_INSPECTOR \(fixture.path)")
            }
        }

        try test("base64 streaming preserves empty files and all chunk remainder lengths") { root in
            var captures: [FlightStoreRecoveryCapture] = [], fileSets: [[(String, Data)]] = []
            for size in [0, 1, 2, 3, 48 * 1024 - 1, 48 * 1024, 48 * 1024 + 1, 5 * 1024 * 1024 + 2] {
                let bytes = Data((0..<size).map { UInt8(truncatingIfNeeded: $0 &* 37 &+ 255) })
                let files = [("fictional-\(size).raw", bytes)]
                let capture = try rescueFixture(root, files: files)
                captures.append(capture); fileSets.append(files); FlightRecoveryRegistry.register(capture)
            }
            let output = root.appendingPathComponent("chunks.json")
            let receipt = try FlightRescueExport.write(payload: rescuePayload(), entries: try FlightRecoveryRegistry.entries(captures.map(\.id)), to: output)
            let json = try rescueReadExport(output, receipt: receipt)
            guard let exported = json["nativeRecoveryCaptures"] as? [[String: Any]] else { throw RescueTestFailure.failed("chunk exports") }
            try rescueRequire(exported.count == captures.count, "all captures streamed")
            for index in captures.indices { try rescueVerifyCapture(exported[index], capture: captures[index], files: fileSets[index]) }
        }

        try test("manifest streaming spans blocks and preserves requested capture ordering") { root in
            let first = try rescueFixture(root, files: [("one.raw", Data([1]))], extra: ["longFictionalMetadata": String(repeating: "虚构🙂\n", count: 40_000)])
            let second = try rescueFixture(root, files: [("two.raw", Data([2, 3]))])
            // Persisted whitespace differs from sorted serialization. The hash
            // must cover the actual JSON span, not a parsed/reserialized value.
            try JSONSerialization.data(withJSONObject: first.report, options: [.prettyPrinted]).write(to: first.directory.appendingPathComponent("manifest.json"))
            FlightRecoveryRegistry.register(first); FlightRecoveryRegistry.register(second)
            try rescueRequire(FlightRecoveryRegistry.ids().contains(first.id) && FlightRecoveryRegistry.ids().contains(second.id), "registered IDs remain addressable")
            let output = root.appendingPathComponent("ordered.json")
            let receipt = try FlightRescueExport.write(payload: rescuePayload(), entries: try FlightRecoveryRegistry.entries([second.id, first.id]), to: output)
            let json = try rescueReadExport(output, receipt: receipt)
            guard let exported = json["nativeRecoveryCaptures"] as? [[String: Any]], exported.count == 2 else { throw RescueTestFailure.failed("two ordered captures") }
            try rescueVerifyCapture(exported[0], capture: second, files: [("two.raw", Data([2, 3]))])
            try rescueVerifyCapture(exported[1], capture: first, files: [("one.raw", Data([1]))])
        }

        try test("existing output is never overwritten or removed") { root in
            let capture = try rescueFixture(root, files: [("data.raw", Data([1, 2, 3]))]); FlightRecoveryRegistry.register(capture)
            let before = try rescueTree(capture.directory), output = root.appendingPathComponent("existing.json"), sentinel = Data("FICTIONAL EXISTING FILE\0".utf8)
            try sentinel.write(to: output)
            try rescueExpectError("STORE_WRITE_FAILED") { _ = try FlightRescueExport.write(payload: rescuePayload(), entries: try FlightRecoveryRegistry.entries([capture.id]), to: output) }
            try rescueRequire(try Data(contentsOf: output) == sentinel, "preexisting destination survives byte exact")
            try rescueRequire(try rescueTree(capture.directory) == before, "no overwrite failure changes capture")
        }

        try test("raw source tampering fails hash verification and retains evidence") { root in
            let capture = try rescueFixture(root, files: [("data.raw", Data([1, 2, 3]))]); FlightRecoveryRegistry.register(capture)
            try Data([1, 9, 3]).write(to: capture.directory.appendingPathComponent("source/data.raw"))
            let before = try rescueTree(capture.directory), output = root.appendingPathComponent("tampered.json")
            try rescueExpectError("RECOVERY_COPY_CHANGED") { _ = try FlightRescueExport.write(payload: rescuePayload(), entries: try FlightRecoveryRegistry.entries([capture.id]), to: output) }
            try rescueRequire(!FileManager.default.fileExists(atPath: output.path), "new incomplete export removed after raw hash failure")
            try rescueRequire(try rescueTree(capture.directory) == before, "raw hash failure does not delete or rewrite capture")
        }

        try test("registered manifest tampering fails and retains altered evidence") { root in
            let capture = try rescueFixture(root, files: [("data.raw", Data([1]))]); FlightRecoveryRegistry.register(capture)
            let manifest = capture.directory.appendingPathComponent("manifest.json")
            var bytes = try Data(contentsOf: manifest); bytes.append(Data("\n ".utf8)); try bytes.write(to: manifest)
            let before = try rescueTree(capture.directory), output = root.appendingPathComponent("bad-manifest.json")
            try rescueExpectError("STORE_WRITE_FAILED") { _ = try FlightRescueExport.write(payload: rescuePayload(), entries: try FlightRecoveryRegistry.entries([capture.id]), to: output) }
            try rescueRequire(!FileManager.default.fileExists(atPath: output.path), "manifest mismatch does not leave a successful-looking export")
            try rescueRequire(try rescueTree(capture.directory) == before, "manifest hash failure preserves captured files")
        }

        try test("missing registered raw or manifest file fails without capture cleanup") { root in
            for missing in ["source/data.raw", "manifest.json"] {
                let capture = try rescueFixture(root, files: [("data.raw", Data([1]))]); FlightRecoveryRegistry.register(capture)
                try FileManager.default.removeItem(at: capture.directory.appendingPathComponent(missing))
                let before = try rescueTree(capture.directory), output = root.appendingPathComponent(UUID().uuidString + ".json")
                try rescueExpectError { _ = try FlightRescueExport.write(payload: rescuePayload(), entries: try FlightRecoveryRegistry.entries([capture.id]), to: output) }
                try rescueRequire(!FileManager.default.fileExists(atPath: output.path), "missing evidence leaves no output")
                try rescueRequire(try rescueTree(capture.directory) == before, "missing evidence failure retains all remaining capture files")
            }
        }

        try test("registry accepts no capture and rejects duplicate or unknown token requests") { root in
            let capture = try rescueFixture(root, files: []); FlightRecoveryRegistry.register(capture)
            let before = try rescueTree(capture.directory)
            try rescueRequire(try FlightRecoveryRegistry.entries([]).isEmpty, "missing native capture is an allowed explicit empty source")
            for ids in [[capture.id, capture.id], ["UNKNOWN-" + UUID().uuidString], [capture.id, "UNKNOWN-" + UUID().uuidString]] {
                try rescueExpectError("RECOVERY_CAPTURE_MISSING") { _ = try FlightRecoveryRegistry.entries(ids) }
            }
            try rescueRequire(try rescueTree(capture.directory) == before, "invalid registry request preserves capture")
            try rescueRequire(try FlightRecoveryRegistry.entries([capture.id]).first?.capture.id == capture.id, "valid token still resolves after rejection")
        }

        try test("export rejects invalid format before creating output") { root in
            let capture = try rescueFixture(root, files: []); FlightRecoveryRegistry.register(capture)
            let entries = try FlightRecoveryRegistry.entries([capture.id])
            for payload in [rescuePayload(["version": 2]), rescuePayload(["version": true]), rescuePayload(["version": 3.1]), rescuePayload(["kind": "wrong"]), ["kind": "flight-log-rescue"]] {
                let output = root.appendingPathComponent(UUID().uuidString + ".json")
                try rescueExpectError("STORE_WRITE_FAILED") { _ = try FlightRescueExport.write(payload: payload, entries: entries, to: output) }
                try rescueRequire(!FileManager.default.fileExists(atPath: output.path), "invalid format does not create output")
            }
        }

        try test("unavailable native capture exports explicit v3 diagnostics with an empty capture list") { root in
            let output = root.appendingPathComponent("no-native-capture.json")
            let payload = rescuePayload(["nativeRecovery": ["status": "unavailable"],
                                         "legacyStorageSnapshot": ["source": "legacy-webkit", "storage": [:]]])
            let receipt = try FlightRescueExport.write(payload: payload, entries: [], to: output)
            let json = try rescueReadExport(output, receipt: receipt)
            try rescueRequire((json["nativeRecoveryCaptures"] as? [Any])?.isEmpty == true, "no native evidence is fabricated")
            try rescueRequire((json["nativeRecovery"] as? [String: Any])?["status"] as? String == "unavailable", "native unavailability remains explicit")
            try rescueRequire(receipt["captures"] as? Int == 0, "receipt states zero native captures")
        }

        try test("missing manifest at registration uses an exactly hashed fallback report") { root in
            let capture = try rescueFixture(root, files: [("data.raw", Data([0xff, 0]))])
            try FileManager.default.removeItem(at: capture.directory.appendingPathComponent("manifest.json"))
            FlightRecoveryRegistry.register(capture)
            let before = try rescueTree(capture.directory), output = root.appendingPathComponent("fallback.json")
            let receipt = try FlightRescueExport.write(payload: rescuePayload(), entries: try FlightRecoveryRegistry.entries([capture.id]), to: output)
            let json = try rescueReadExport(output, receipt: receipt)
            guard let exported = (json["nativeRecoveryCaptures"] as? [[String: Any]])?.first else { throw RescueTestFailure.failed("fallback capture exists") }
            try rescueVerifyCapture(exported, capture: capture, files: [("data.raw", Data([0xff, 0]))])
            try rescueRequire(try rescueTree(capture.directory) == before, "fallback does not recreate or change evidence files")
        }

        try test("serialization failure removes only new incomplete output") { root in
            let capture = try rescueFixture(root, files: [("data.raw", Data([1, 2]))]); FlightRecoveryRegistry.register(capture)
            let before = try rescueTree(capture.directory), output = root.appendingPathComponent("invalid-payload.json")
            try rescueExpectError { _ = try FlightRescueExport.write(payload: rescuePayload(["invalidNumber": Double.nan]), entries: try FlightRecoveryRegistry.entries([capture.id]), to: output) }
            try rescueRequire(!FileManager.default.fileExists(atPath: output.path), "invalid JSON payload leaves no partial output")
            try rescueRequire(try rescueTree(capture.directory) == before, "invalid JSON payload does not alter capture")
            let invalidCapture = FlightStoreRecoveryCapture(id: UUID().uuidString, directory: capture.directory,
                                                            report: ["invalidNumber": Double.nan], currentValues: [:], legacyValues: [:])
            let entry = FlightRegisteredRecovery(capture: invalidCapture, manifestSHA256: nil)
            try rescueExpectError { _ = try FlightRescueExport.write(payload: rescuePayload(), entries: [entry], to: output) }
            try rescueRequire(!FileManager.default.fileExists(atPath: output.path), "invalid fallback report never creates output")
            try rescueRequire(try rescueTree(capture.directory) == before, "invalid fallback report preserves original capture")
        }

        try test("backup input accepts exact byte limits and rejects oversized or invalid UTF8 files") { root in
            let valid = root.appendingPathComponent("utf8.json"), bytes = Data("FICTIONAL\0示例🙂".utf8)
            try bytes.write(to: valid)
            try rescueRequire(try FlightBackupInput.read(valid, limit: bytes.count) == "FICTIONAL\0示例🙂", "exact custom limit accepts valid UTF8 including NUL")
            try rescueExpectError("BACKUP_TOO_LARGE") { _ = try FlightBackupInput.read(valid, limit: bytes.count - 1) }
            try rescueRequire(try Data(contentsOf: valid) == bytes, "size rejection preserves selected input")
            let empty = root.appendingPathComponent("empty.json"); try Data().write(to: empty)
            try rescueRequire(try FlightBackupInput.read(empty, limit: 0) == "", "empty file accepted at zero byte limit")
            let invalid = root.appendingPathComponent("invalid-utf8.json"), invalidBytes = Data([0xff, 0xc0, 0x80, 0])
            try invalidBytes.write(to: invalid)
            try rescueExpectError("BACKUP_ENCODING_UNSUPPORTED") { _ = try FlightBackupInput.read(invalid) }
            try rescueRequire(try Data(contentsOf: invalid) == invalidBytes, "encoding rejection preserves selected input")
        }

        try test("backup input bounds streaming reads when file size metadata cannot establish the limit") { root in
            let fifo = root.appendingPathComponent("FICTIONAL-input.fifo")
            try rescueRequire(Darwin.mkfifo(fifo.path, S_IRUSR | S_IWUSR) == 0, "create fictional stream")
            let finished = DispatchSemaphore(value: 0)
            DispatchQueue.global().async {
                defer { finished.signal() }
                if let writer = try? FileHandle(forWritingTo: fifo) {
                    try? writer.write(contentsOf: Data(repeating: 65, count: 128))
                    try? writer.close()
                }
            }
            try rescueExpectError("BACKUP_TOO_LARGE") { _ = try FlightBackupInput.read(fifo, limit: 64) }
            try rescueRequire(finished.wait(timeout: .now() + 2) == .success, "fictional writer finishes without blocking")
            try rescueRequire(FileManager.default.fileExists(atPath: fifo.path), "stream rejection does not remove selected input")
        }

        try test("backup input enforces actual default 64 MiB boundary") { root in
            try rescueRequire(FlightBackupInput.maximumBytes == 64 * 1024 * 1024, "declared default is 64 MiB")
            let boundary = root.appendingPathComponent("boundary.json")
            try rescueRequire(FileManager.default.createFile(atPath: boundary.path, contents: Data()), "create fictional boundary input")
            let file = try FileHandle(forWritingTo: boundary)
            try file.truncate(atOffset: UInt64(FlightBackupInput.maximumBytes)); try file.close()
            let exact = try FlightBackupInput.read(boundary)
            try rescueRequire(exact.utf8.count == FlightBackupInput.maximumBytes, "exactly 64 MiB is accepted")
            let append = try FileHandle(forWritingTo: boundary)
            try append.seekToEnd(); try append.write(contentsOf: Data([0])); try append.close()
            try rescueExpectError("BACKUP_TOO_LARGE") { _ = try FlightBackupInput.read(boundary) }
            let currentSize = (try FileManager.default.attributesOfItem(atPath: boundary.path)[.size] as? NSNumber)?.intValue
            try rescueRequire(currentSize == FlightBackupInput.maximumBytes + 1, "rejected large input remains intact")
        }

        let failed = results.filter { $0["passed"] as? Bool != true }.count
        let summary: [String: Any] = ["suite": "NativeRescueExportTests", "syntheticOnly": true,
                                      "passed": results.count - failed, "failed": failed, "results": results]
        let data = try rescueJSON(summary)
        if CommandLine.arguments.count > 1 {
            let destination = URL(fileURLWithPath: CommandLine.arguments[1])
            try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: destination, options: .atomic)
        }
        print(String(data: data, encoding: .utf8)!)
        if failed > 0 { Darwin.exit(1) }
    }
}
