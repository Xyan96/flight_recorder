import Foundation
import SQLite3
import CryptoKit

// Standalone synthetic fixtures only. Compile with FlightStoreRecovery.swift;
// this suite never opens an application, device, backup, or existing store.
enum RecoveryTestFailure: Error, CustomStringConvertible {
    case failed(String)
    var description: String { switch self { case .failed(let value): return value } }
}

private func recoveryRequire(_ value: @autoclosure () throws -> Bool, _ message: String) throws {
    if try !value() { throw RecoveryTestFailure.failed(message) }
}

private let recoveryKeys = ["flight-log-pwa-v1", "flight-log-record-archive-v1", "flight-log-pending-records-v1", "flight-log-custom-license-v1", "flight-log-custom-license-last-sync", "flight-log-theme", "flight-log-upgrade-backup-v1.1"]
private let recoveryTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

private final class RecoveryFixtureDB {
    var handle: OpaquePointer?
    init(_ url: URL) throws {
        guard sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil) == SQLITE_OK else {
            throw RecoveryTestFailure.failed("cannot create fictional SQLite fixture")
        }
    }
    deinit { close() }
    func close() { if let handle { sqlite3_close(handle); self.handle = nil } }
    func execute(_ sql: String) throws {
        var error: UnsafeMutablePointer<CChar>?
        let result = sqlite3_exec(handle, sql, nil, nil, &error)
        defer { sqlite3_free(error) }
        if result != SQLITE_OK { throw RecoveryTestFailure.failed("fixture SQL: \(error.map { String(cString: $0) } ?? String(result))") }
    }
    func insert(_ key: String, bytes: Data?, type: Int32 = SQLITE_TEXT, table: String = "kv") throws {
        var statement: OpaquePointer?
        try recoveryRequire(sqlite3_prepare_v2(handle, "INSERT INTO \(table)(key,value) VALUES (?,?)", -1, &statement, nil) == SQLITE_OK, "prepare fixture insert")
        defer { sqlite3_finalize(statement) }
        try recoveryRequire(sqlite3_bind_text(statement, 1, key, -1, recoveryTransient) == SQLITE_OK, "bind fixture key")
        let result: Int32
        if let bytes {
            // A non-nil pointer distinguishes empty TEXT/BLOB from SQL NULL.
            let padded = bytes.isEmpty ? Data([0]) : bytes
            result = padded.withUnsafeBytes { buffer in
                if type == SQLITE_BLOB { return sqlite3_bind_blob(statement, 2, buffer.baseAddress, Int32(bytes.count), recoveryTransient) }
                return sqlite3_bind_text(statement, 2, buffer.baseAddress!.assumingMemoryBound(to: CChar.self), Int32(bytes.count), recoveryTransient)
            }
        } else { result = sqlite3_bind_null(statement, 2) }
        try recoveryRequire(result == SQLITE_OK, "bind fixture value")
        try recoveryRequire(sqlite3_step(statement) == SQLITE_DONE, "insert fixture row")
    }
}

private func makeRecoveryFixture(_ url: URL, encoding: String = "UTF-8") throws -> RecoveryFixtureDB {
    let db = try RecoveryFixtureDB(url)
    try db.execute("PRAGMA encoding='\(encoding)'")
    try db.execute("PRAGMA user_version=2; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE legacy(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE commits(token TEXT PRIMARY KEY,hash TEXT,revision INTEGER); INSERT INTO meta VALUES ('active','2'),('revision','7');")
    let values: [String?] = ["{\"common\":{\"captain\":\"FICTIONAL\"},\"pages\":[{}]}", "[]", "[]", "{}", nil, "dark", nil]
    for (index, key) in recoveryKeys.enumerated() {
        for table in ["kv", "legacy"] { try db.insert(key, bytes: values[index].map { Data($0.utf8) }, table: table) }
    }
    return db
}

private struct RecoveryTable {
    let columns: [String]
    let rows: [[String: Any]]
    func cell(_ row: [String: Any], _ column: String) throws -> [String: Any] {
        guard let index = columns.firstIndex(of: column), let cells = row["cells"] as? [[String: Any]], cells.indices.contains(index) else { throw RecoveryTestFailure.failed("missing raw cell for \(column)") }
        return cells[index]
    }
    func row(_ key: String) throws -> [String: Any]? {
        for row in rows {
            let keyCell = try cell(row, "key")
            if keyCell["text"] as? String == key { return row }
            if let bytes = keyCell["base64"] as? String, Data(base64Encoded: bytes) == Data(key.utf8) { return row }
        }
        return nil
    }
    func value(_ key: String) throws -> [String: Any] {
        guard let row = try row(key) else { throw RecoveryTestFailure.failed("missing fictional raw row \(key)") }
        return try cell(row, "value")
    }
}

private func recoveryTable(_ capture: FlightStoreRecoveryCapture, _ name: String) throws -> RecoveryTable {
    guard let sqlite = capture.report["sqlite"] as? [String: Any], let tables = sqlite["tables"] as? [[String: Any]], let table = tables.first(where: { $0["name"] as? String == name }), let columns = table["columns"] as? [String], let rows = table["rows"] as? [[String: Any]] else { throw RecoveryTestFailure.failed("raw table \(name) not captured") }
    try recoveryRequire(table["status"] as? String == "complete", "\(name) scan complete")
    try recoveryRequire(table["rowCount"] as? Int == rows.count, "\(name) row count truthful")
    return RecoveryTable(columns: columns, rows: rows)
}

private func recoveryBytes(_ cell: [String: Any], _ expected: Data, type: String, _ label: String) throws {
    try recoveryRequire(cell["type"] as? String == type, "\(label) SQL type")
    try recoveryRequire(cell["byteLength"] as? Int == expected.count, "\(label) byte length")
    try recoveryRequire((cell["base64"] as? String).flatMap { Data(base64Encoded: $0) } == expected, "\(label) exact original bytes")
}

private func recoverySourceBytes(_ url: URL) throws -> [String: Data] {
    var output: [String: Data] = [:]
    for suffix in ["", "-wal", "-shm"] {
        let file = URL(fileURLWithPath: url.path + suffix)
        if FileManager.default.fileExists(atPath: file.path) { output[file.lastPathComponent] = try Data(contentsOf: file) }
    }
    return output
}

private func recoveryArtifactBytes(_ directory: URL) throws -> [String: Data] {
    guard let enumerator = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.isRegularFileKey]) else { throw RecoveryTestFailure.failed("capture directory unavailable") }
    var output: [String: Data] = [:]
    for case let file as URL in enumerator {
        if try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true { output[String(file.path.dropFirst(directory.path.count))] = try Data(contentsOf: file) }
    }
    return output
}

private func recoveryContainsKey(_ value: Any, _ name: String) -> Bool {
    if let dictionary = value as? [String: Any] { return dictionary[name] != nil || dictionary.values.contains { recoveryContainsKey($0, name) } }
    if let array = value as? [Any] { return array.contains { recoveryContainsKey($0, name) } }
    return false
}

private func recoveryContainsPath(_ value: Any, _ path: String) -> Bool {
    if let string = value as? String { return string.contains(path) }
    if let dictionary = value as? [String: Any] { return dictionary.values.contains { recoveryContainsPath($0, path) } }
    if let array = value as? [Any] { return array.contains { recoveryContainsPath($0, path) } }
    return false
}

private func recoveryCheckManifest(_ capture: FlightStoreRecoveryCapture, source: URL, original: [String: Data]) throws {
    try recoveryRequire(JSONSerialization.isValidJSONObject(capture.report), "manifest is valid JSON")
    let summary = capture.bridgeSummary()
    try recoveryRequire(JSONSerialization.isValidJSONObject(summary), "bridge summary is valid JSON")
    try recoveryRequire(summary["captureID"] as? String == capture.id, "bridge summary identifies native capture")
    try recoveryRequire(!recoveryContainsKey(summary, "base64") && !recoveryContainsKey(summary, "rows"), "bridge summary excludes raw bytes and table rows")
    try recoveryRequire(!recoveryContainsPath(summary, source.path) && !recoveryContainsPath(summary, source.deletingLastPathComponent().path), "bridge summary excludes original source paths")
    try recoveryRequire(capture.report["id"] as? String == capture.id, "capture identity appears in manifest")
    try recoveryRequire((capture.report["format"] as? String)?.isEmpty == false, "manifest declares a format")
    try recoveryRequire(capture.report["version"] != nil && capture.report["createdAt"] is String, "manifest is versioned and dated")
    let writtenManifest = try JSONSerialization.jsonObject(with: Data(contentsOf: capture.directory.appendingPathComponent("manifest.json")))
    let actualJSON = try JSONSerialization.data(withJSONObject: writtenManifest, options: [.sortedKeys])
    let expectedJSON = try JSONSerialization.data(withJSONObject: capture.report, options: [.sortedKeys])
    try recoveryRequire(actualJSON == expectedJSON, "saved manifest JSON exactly matches returned report")
    guard let files = capture.report["sourceFiles"] as? [[String: Any]] else { throw RecoveryTestFailure.failed("manifest source file inventory") }
    for (name, bytes) in original {
        guard let file = files.first(where: { $0["name"] as? String == name }) else { throw RecoveryTestFailure.failed("manifest omits \(name)") }
        let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        try recoveryRequire(file["state"] as? String == "captured", "\(name) captured")
        try recoveryRequire(file["captured"] as? Bool == true && file["sourcePresent"] as? Bool == true, "\(name) capture and source presence explicit")
        try recoveryRequire(file["size"] as? Int == bytes.count, "\(name) captured byte count")
        try recoveryRequire(file["bytes"] as? Int == bytes.count, "\(name) native exporter byte count")
        try recoveryRequire(file["sha256"] as? String == digest, "\(name) captured SHA256")
        try recoveryRequire(try Data(contentsOf: capture.directory.appendingPathComponent("source", isDirectory: true).appendingPathComponent(name)) == bytes, "\(name) retained source artifact has exact original bytes")
    }
    try recoveryRequire(try recoverySourceBytes(source) == original, "capture leaves source db/WAL/SHM bytes and existence unchanged")
}

@main struct NativeRecoveryTests {
    static func main() throws {
        var results: [[String: Any]] = []
        func test(_ name: String, _ body: (URL, URL) throws -> Void) throws {
            let root = URL(fileURLWithPath: "/tmp/FlightRecovery-FICTIONAL-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
            defer { try? FileManager.default.removeItem(at: root) }
            let source = root.appendingPathComponent("fictional.sqlite3"), captures = root.appendingPathComponent("captures", isDirectory: true)
            do { try body(source, captures); results.append(["name": name, "passed": true]); print("PASS \(name)") }
            catch { results.append(["name": name, "passed": false, "error": String(describing: error)]); print("FAIL \(name): \(error)") }
        }

        try test("readable bad JSON preserves current raw value separately from legacy") { source, captures in
            let db = try makeRecoveryFixture(source)
            let broken = Data("  {FICTIONAL broken JSON\n".utf8)
            try db.execute("DELETE FROM kv WHERE key='flight-log-pwa-v1'")
            try db.insert(recoveryKeys[0], bytes: broken); db.close()
            let original = try recoverySourceBytes(source), capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            try recoveryBytes(try recoveryTable(capture, "kv").value(recoveryKeys[0]), broken, type: "text", "bad JSON")
            let legacy = try recoveryTable(capture, "legacy").value(recoveryKeys[0])
            try recoveryRequire(legacy["base64"] as? String != broken.base64EncodedString(), "current does not fall back to old legacy value")
        }

        try test("missing and unknown keys are preserved without activation or normalization") { source, captures in
            let db = try makeRecoveryFixture(source)
            try db.execute("DELETE FROM kv WHERE key='flight-log-record-archive-v1'; DELETE FROM meta WHERE key='active'")
            let value = Data("FICTIONAL unknown\0future key".utf8)
            try db.insert("unknown-future-key", bytes: value); db.close()
            let original = try recoverySourceBytes(source), capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            let table = try recoveryTable(capture, "kv")
            try recoveryRequire(try table.row(recoveryKeys[1]) == nil, "missing key is not fabricated as NULL")
            try recoveryRequire(capture.currentValues[recoveryKeys[1]] == nil && capture.currentValues["unknown-future-key"] == nil, "current projection fabricates no missing or unknown key")
            try recoveryBytes(try table.value("unknown-future-key"), value, type: "text", "unknown key")
            try recoveryRequire(try recoveryTable(capture, "meta").row("active") == nil, "missing activation is not recreated")
        }

        try test("typed cells retain invalid UTF8 embedded NUL empty text BLOB and SQL NULL") { source, captures in
            let db = try makeRecoveryFixture(source)
            let invalid = Data([0xff, 0xc0, 0x80, 0, 0x61]), unicode = Data("FICTIONAL\0e\u{301}示例🙂".utf8), blob = Data([0, 0xff, 0x41, 0])
            try db.insert("invalid-utf8", bytes: invalid)
            try db.insert("embedded-nul", bytes: unicode)
            try db.insert("empty-text", bytes: Data())
            try db.insert("binary-blob", bytes: blob, type: SQLITE_BLOB)
            try db.insert("empty-blob", bytes: Data(), type: SQLITE_BLOB)
            try db.insert("sql-null", bytes: nil)
            try db.execute("CREATE TABLE numeric_values(label TEXT,n INTEGER,r REAL); INSERT INTO numeric_values VALUES ('FICTIONAL',-9223372036854775808,0.1)"); db.close()
            let original = try recoverySourceBytes(source), capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            let table = try recoveryTable(capture, "kv")
            for (key, bytes, type) in [("invalid-utf8", invalid, "text"), ("embedded-nul", unicode, "text"), ("empty-text", Data(), "text"), ("binary-blob", blob, "blob"), ("empty-blob", Data(), "blob")] { try recoveryBytes(try table.value(key), bytes, type: type, key) }
            let null = try table.value("sql-null")
            try recoveryRequire(null["type"] as? String == "null" && null["base64"] == nil, "SQL NULL has explicit type and no fabricated bytes")
            try recoveryRequire(capture.currentValues[recoveryKeys[4]] is NSNull, "known SQL NULL remains explicit in current projection")
            let numeric = try recoveryTable(capture, "numeric_values")
            guard let row = numeric.rows.first else { throw RecoveryTestFailure.failed("numeric row") }
            let integer = try numeric.cell(row, "n"), real = try numeric.cell(row, "r")
            try recoveryRequire(integer["type"] as? String == "integer" && integer["decimal"] as? String == "-9223372036854775808", "Int64 remains decimal text")
            try recoveryRequire(real["type"] as? String == "real" && real["bitPattern"] as? String == String(format: "%016llx", Double(0.1).bitPattern), "REAL retains IEEE754 bits")
        }

        try test("UTF16 database retains original TEXT bytes and semantic current values") { source, captures in
            let db = try makeRecoveryFixture(source, encoding: "UTF-16le")
            let semantic = "FICTIONAL UTF16\0e\u{301}示例🙂"
            try db.execute("DELETE FROM kv WHERE key='flight-log-theme'")
            try db.insert(recoveryKeys[5], bytes: Data(semantic.utf8)); db.close()
            let original = try recoverySourceBytes(source), capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            let raw = try recoveryTable(capture, "kv").value(recoveryKeys[5])
            try recoveryBytes(raw, semantic.data(using: .utf16LittleEndian)!, type: "text", "UTF16 raw TEXT")
            try recoveryRequire(raw["text"] as? String == semantic, "TEXT semantic decode preserves NUL Unicode and combining marks")
            try recoveryRequire(capture.currentValues[recoveryKeys[5]] as? String == semantic, "known current projection uses semantic TEXT")
            try recoveryRequire(capture.legacyValues[recoveryKeys[5]] as? String == "dark", "UTF16 legacy projection remains independent")
            try recoveryRequire((capture.report["sqlite"] as? [String: Any])?["encoding"] as? String == "UTF-16le", "manifest states database encoding")
        }

        try test("future schema extra tables and all unknown columns remain raw") { source, captures in
            let db = try makeRecoveryFixture(source)
            try db.execute("PRAGMA user_version=812; UPDATE meta SET value='812' WHERE key='active'; CREATE TABLE \"future \"\"table\"(\"unknown column\" BLOB,number INTEGER,optional TEXT); INSERT INTO \"future \"\"table\" VALUES (X'00FF4100',17,NULL); ALTER TABLE kv RENAME TO original_kv; CREATE TABLE kv(key TEXT,value TEXT); INSERT INTO kv SELECT key,value FROM original_kv; DROP TABLE original_kv; DELETE FROM kv WHERE key='flight-log-theme'; INSERT INTO kv VALUES ('flight-log-theme','FICTIONAL duplicate A'),('flight-log-theme','FICTIONAL duplicate B')"); db.close()
            let original = try recoverySourceBytes(source), capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            let table = try recoveryTable(capture, "future \"table")
            try recoveryRequire(table.columns == ["unknown column", "number", "optional"] && table.rows.count == 1, "future table columns and row preserved")
            try recoveryBytes(try table.cell(table.rows[0], "unknown column"), Data([0,255,65,0]), type: "blob", "future binary column")
            try recoveryBytes(try recoveryTable(capture, "meta").value("active"), Data("812".utf8), type: "text", "future activation untouched")
            let rawKV = try recoveryTable(capture, "kv")
            let duplicateRows = try rawKV.rows.filter { try rawKV.cell($0, "key")["text"] as? String == recoveryKeys[5] }
            let duplicateValues = try duplicateRows.map { try rawKV.cell($0, "value")["text"] as? String }
            try recoveryRequire(duplicateRows.count == 2 && Set(duplicateValues.compactMap { $0 }) == Set(["FICTIONAL duplicate A", "FICTIONAL duplicate B"]), "both conflicting known-key rows retained raw")
            try recoveryRequire(capture.currentValues[recoveryKeys[5]] == nil, "ambiguous known key excluded from current projection")
            let projection = (capture.report["sqlite"] as? [String: Any])?["currentProjection"] as? [String: Any]
            try recoveryRequire((projection?["ambiguousKeys"] as? [String])?.contains(recoveryKeys[5]) == true, "duplicate known key explicitly reported as ambiguous")
        }

        try test("nonSQLite source keeps forensic bytes and reports inspection failure") { source, captures in
            let bytes = Data("FICTIONAL not SQLite\0\u{fffd}".utf8)
            try bytes.write(to: source)
            let original = try recoverySourceBytes(source), capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            let sqlite = capture.report["sqlite"] as? [String: Any], quick = sqlite?["quickCheck"] as? [String: Any]
            try recoveryRequire(quick?["status"] as? String != "ok", "unreadable SQLite is not marked healthy")
            try recoveryRequire(!(capture.report["issues"] as? [[String: Any]] ?? []).isEmpty, "inspection failure has a reported issue")
        }

        try test("missing source does not create a replacement database") { source, captures in
            let capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryRequire(!FileManager.default.fileExists(atPath: source.path), "missing source remains absent")
            try recoveryRequire(JSONSerialization.isValidJSONObject(capture.report), "missing-source manifest is exportable JSON")
            let files = capture.report["sourceFiles"] as? [[String: Any]] ?? []
            try recoveryRequire(files.contains { $0["name"] as? String == source.lastPathComponent && $0["state"] as? String == "missing" }, "absence is explicit")
            let quick = (capture.report["sqlite"] as? [String: Any])?["quickCheck"] as? [String: Any]
            try recoveryRequire(quick?["status"] as? String != "ok", "missing source is not marked healthy")
        }

        try test("damaged SQLite structure preserves original file and reports failure") { source, captures in
            let db = try makeRecoveryFixture(source); db.close()
            var bytes = try Data(contentsOf: source)
            try recoveryRequire(bytes.count > 108, "fictional SQLite header exists")
            bytes[100] = 0x7f // Invalid b-tree page type, retaining the SQLite header.
            try bytes.write(to: source)
            let original = try recoverySourceBytes(source), capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            let quick = (capture.report["sqlite"] as? [String: Any])?["quickCheck"] as? [String: Any]
            try recoveryRequire(quick?["status"] as? String != "ok", "structurally broken database is not healthy")
            try recoveryRequire(!(capture.report["issues"] as? [[String: Any]] ?? []).isEmpty, "structural damage has reported issue")
        }

        try test("uncheckpointed WAL current data is captured without touching db WAL or SHM") { source, captures in
            let db = try makeRecoveryFixture(source)
            defer { db.close() }
            try db.execute("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)")
            let latest = Data("FICTIONAL latest only in WAL\0示例".utf8)
            try db.execute("DELETE FROM kv WHERE key='flight-log-theme'")
            try db.insert(recoveryKeys[5], bytes: latest)
            let original = try recoverySourceBytes(source)
            try recoveryRequire(original[source.lastPathComponent + "-wal"]?.isEmpty == false && original[source.lastPathComponent + "-shm"] != nil, "fixture has live WAL and SHM")
            let capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            try recoveryBytes(try recoveryTable(capture, "kv").value(recoveryKeys[5]), latest, type: "text", "latest WAL value")
            let stability = capture.report["sourceStability"] as? [String: Any]
            try recoveryRequire(stability?["status"] as? String == "stable", "unchanged WAL source stability verified")
        }

        try test("checkpointed WAL main file without sidecars is inspected only on the disposable copy") { source, captures in
            let db = try makeRecoveryFixture(source)
            try db.execute("PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE)")
            db.close()
            // The checkpoint is complete and all fixture handles are closed.
            // Model a legitimate WAL-mode main file with no coordination files.
            for suffix in ["-wal", "-shm"] { try? FileManager.default.removeItem(atPath: source.path + suffix) }
            let original = try recoverySourceBytes(source)
            try recoveryRequire(original.count == 1, "fictional source has only the checkpointed main file")
            let capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            try recoveryBytes(try recoveryTable(capture, "kv").value(recoveryKeys[5]), Data("dark".utf8), type: "text", "closed WAL current value")
            try recoveryRequire(capture.currentValues[recoveryKeys[5]] as? String == "dark", "closed WAL current projection")
            try recoveryRequire(capture.legacyValues[recoveryKeys[5]] as? String == "dark", "closed WAL legacy projection")
            try recoveryRequire(!FileManager.default.fileExists(atPath: source.path + "-wal") && !FileManager.default.fileExists(atPath: source.path + "-shm"), "inspection creates no source sidecars")
        }

        try test("locked source remains locked and source bytes are not changed") { source, captures in
            let db = try makeRecoveryFixture(source)
            defer { try? db.execute("ROLLBACK"); db.close() }
            try db.execute("BEGIN EXCLUSIVE")
            let original = try recoverySourceBytes(source), started = Date()
            let capture = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(capture, source: source, original: original)
            try recoveryRequire(Date().timeIntervalSince(started) < 10, "locked capture is bounded")
            try recoveryRequire(sqlite3_get_autocommit(db.handle) == 0, "original source transaction remains open")
        }

        try test("successive captures retain every prior artifact and use distinct directories") { source, captures in
            let db = try makeRecoveryFixture(source); db.close()
            let original = try recoverySourceBytes(source), first = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(first, source: source, original: original)
            let firstBytes = try recoveryArtifactBytes(first.directory)
            try recoveryRequire(!firstBytes.isEmpty, "first capture has retained forensic artifacts")
            let second = FlightStoreRecovery.capture(sourceURL: source, parentDirectory: captures)
            try recoveryCheckManifest(second, source: source, original: original)
            try recoveryRequire(first.id != second.id && first.directory != second.directory, "captures never overwrite a prior directory")
            try recoveryRequire(try recoveryArtifactBytes(first.directory) == firstBytes, "second capture leaves first artifacts byte exact")
        }

        let failed = results.filter { $0["passed"] as? Bool != true }.count
        let summary: [String: Any] = ["suite": "NativeRecoveryTests", "syntheticOnly": true, "passed": results.count - failed, "failed": failed, "results": results]
        print(String(data: try JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]), encoding: .utf8)!)
        if failed > 0 { throw RecoveryTestFailure.failed("\(failed) native recovery test(s) failed") }
    }
}
