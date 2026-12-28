import Foundation
import SQLite3
import Dispatch

private enum SchemaTestFailure: Error { case failed(String) }
private func schemaExpect(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
    if try !condition() { throw SchemaTestFailure.failed(message) }
}
private func schemaReject(_ codes: Set<String> = ["STORE_INVALID_DATABASE"], _ action: () throws -> Void) throws {
    do { try action(); throw SchemaTestFailure.failed("unsafe schema was accepted") }
    catch let error as FlightStoreError { try schemaExpect(codes.contains(error.code), "expected protective rejection, got \(error.code)") }
}
private let schemaSQL: [String: String] = [
    "meta": "CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)",
    "legacy": "CREATE TABLE legacy(key TEXT PRIMARY KEY,value TEXT)",
    "kv": "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT)",
    "commits": "CREATE TABLE commits(token TEXT PRIMARY KEY,request_hash TEXT NOT NULL,revision INTEGER NOT NULL)"
]
private func schemaRaw(_ theme: String = "FICTIONAL legacy theme") -> [String: Any] {
    Dictionary(uniqueKeysWithValues: FlightStore.keys.map { ($0, $0 == FlightStore.keys[5] ? theme as Any : NSNull() as Any) })
}
private func schemaSQLite(_ url: URL, _ body: (OpaquePointer?) throws -> Void) throws {
    var db: OpaquePointer?
    guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil) == SQLITE_OK else { throw SchemaTestFailure.failed("fictional SQLite open") }
    defer { sqlite3_close_v2(db) }
    sqlite3_busy_timeout(db, 5000)
    try body(db)
}
private func schemaExecute(_ db: OpaquePointer?, _ sql: String) throws {
    var error: UnsafeMutablePointer<CChar>?
    let result = sqlite3_exec(db, sql, nil, nil, &error)
    defer { sqlite3_free(error) }
    try schemaExpect(result == SQLITE_OK, "fictional fixture SQL failed: \(error.map { String(cString: $0) } ?? String(result))")
}
private func schemaFixture(_ url: URL, replacement: String? = nil, extra: String = "", inactive: Bool = false) throws {
    try schemaSQLite(url) { db in
        try schemaExecute(db, "PRAGMA journal_mode=WAL; PRAGMA user_version=\(inactive ? 0 : 2);")
        for name in ["meta", "legacy", "kv", "commits"] { try schemaExecute(db, name == "kv" ? replacement ?? schemaSQL[name]! : schemaSQL[name]!) }
        if !inactive { try schemaExecute(db, "INSERT INTO meta VALUES ('active','2'),('revision','0')") }
        try schemaExecute(db, extra)
    }
}
private func schemaFiles(_ url: URL) throws -> [String: Data] {
    var result: [String: Data] = [:]
    for suffix in ["", "-wal", "-shm", "-journal"] {
        if FileManager.default.fileExists(atPath: url.path + suffix) { result[suffix] = try Data(contentsOf: URL(fileURLWithPath: url.path + suffix)) }
    }
    return result
}
private func schemaCopy(_ source: URL) throws -> URL {
    let directory = source.deletingLastPathComponent().appendingPathComponent("probe-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    for suffix in ["", "-wal", "-shm", "-journal"] {
        if FileManager.default.fileExists(atPath: source.path + suffix) { try FileManager.default.copyItem(at: URL(fileURLWithPath: source.path + suffix), to: directory.appendingPathComponent(source.lastPathComponent + suffix)) }
    }
    return directory.appendingPathComponent(source.lastPathComponent)
}
private func schemaPopulate(_ source: URL) throws {
    let store = try FlightStore(url: source)
    _ = try store.open(legacy: schemaRaw())
}
private final class SchemaOutcomes: @unchecked Sendable {
    private let lock = NSLock()
    private var failures: [String] = []
    private var values: [String] = []
    func record(_ value: String?, error: Error? = nil) { lock.lock(); defer { lock.unlock() }; if let error { failures.append(String(describing: error)) }; if let value { values.append(value) } }
    func verify(_ count: Int) throws { lock.lock(); defer { lock.unlock() }; try schemaExpect(failures.isEmpty, "concurrent constructors failed: \(failures)"); try schemaExpect(values.count == count && Set(values).count == 1, "concurrent opens disagree or missed a reply") }
}

@main struct NativeSchemaRecoveryTests {
    static func main() throws {
        if CommandLine.arguments.count == 6 && CommandLine.arguments[1] == "--concurrent-open" {
            let source = URL(fileURLWithPath: CommandLine.arguments[2]), ready = URL(fileURLWithPath: CommandLine.arguments[3]), go = URL(fileURLWithPath: CommandLine.arguments[4]), index = CommandLine.arguments[5]
            try schemaExpect(source.path.hasPrefix("/tmp/FlightSchema-FICTIONAL-"), "child fixture must be synthetic /tmp data")
            try Data().write(to: ready)
            let deadline = Date().addingTimeInterval(15)
            while !FileManager.default.fileExists(atPath: go.path) {
                try schemaExpect(Date() < deadline, "child start barrier expired")
                Thread.sleep(forTimeInterval: 0.01)
            }
            let store = try FlightStore(url: source), result = try store.open(legacy: schemaRaw("FICTIONAL process \(index)"))
            let values = result["values"] as! [String: Any]
            print(values[FlightStore.keys[5]] as! String)
            return
        }
        var results: [[String: Any]] = []
        func test(_ name: String, _ body: (URL) throws -> Void) throws {
            let directory = URL(fileURLWithPath: "/tmp/FlightSchema-FICTIONAL-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            defer { try? FileManager.default.removeItem(at: directory) }
            do { try body(directory); results.append(["name": name, "passed": true]); print("PASS \(name)") }
            catch { results.append(["name": name, "passed": false, "error": String(describing: error)]); print("FAIL \(name): \(error)") }
        }

        try test("canonical shipped schema still migrates commits and reopens") { root in
            let source = root.appendingPathComponent("native.sqlite3"), raw = schemaRaw()
            do {
                let store = try FlightStore(url: source), opened = try store.open(legacy: raw)
                try schemaExpect(opened["revision"] as? Int == 0, "migration revision")
                let receipt = try store.commit(token: "FICTIONAL commit", baseRevision: 0, changes: [FlightStore.keys[5]: "FICTIONAL current"])
                try schemaExpect(receipt["committed"] as? Bool == true, "durable commit")
            }
            let store = try FlightStore(url: source), state = try store.open(legacy: [:], allowMigration: false)
            try schemaExpect(state["revision"] as? Int == 1, "reopen revision")
            try schemaExpect((state["values"] as? [String: Any])?[FlightStore.keys[5]] as? String == "FICTIONAL current", "current value retained")
            try schemaExpect((state["legacy"] as? [String: Any])?[FlightStore.keys[5]] as? String == "FICTIONAL legacy theme", "legacy remains immutable")
        }

        try test("existing zero byte and valid empty SQLite files are never initialized") { root in
            for emptySQLite in [false, true] {
                let source = root.appendingPathComponent(emptySQLite ? "empty-header.sqlite3" : "zero.sqlite3")
                if emptySQLite { try schemaSQLite(source) { try schemaExecute($0, "VACUUM") } }
                else { try Data().write(to: source) }
                let before = try schemaFiles(source)
                try schemaReject { _ = try FlightStore(url: source) }
                try schemaExpect(try schemaFiles(source) == before, "existing empty source and sidecars changed")
                try schemaReject { let probe = try FlightStore(url: schemaCopy(source), readOnly: true); _ = try probe.inspectExisting() }
                try schemaExpect(try schemaFiles(source) == before, "empty source probe changed original bytes")
            }
        }

        try test("canonical fully initialized but inactive schema can resume migration") { root in
            let source = root.appendingPathComponent("inactive.sqlite3")
            try schemaFixture(source, inactive: true)
            let probe = try FlightStore(url: source, readOnly: true)
            try schemaExpect(try probe.inspectExisting()["inactive"] as? Bool == true, "known incomplete first activation recognized")
            let store = try FlightStore(url: source), opened = try store.open(legacy: schemaRaw())
            try schemaExpect(opened["revision"] as? Int == 0, "interrupted first activation can resume")
        }

        try test("missing main file with orphan sidecars never creates or changes any file") { root in
            for suffix in ["-wal", "-shm", "-journal"] {
                let source = root.appendingPathComponent("orphan-\(UUID().uuidString).sqlite3")
                try Data("FICTIONAL orphan \(suffix)\0".utf8).write(to: URL(fileURLWithPath: source.path + suffix))
                let before = try schemaFiles(source)
                try schemaReject { _ = try FlightStore(url: source) }
                try schemaExpect(!FileManager.default.fileExists(atPath: source.path), "orphan sidecar must not cause a new main database")
                try schemaExpect(try schemaFiles(source) == before, "orphan bytes and filenames must remain untouched")
            }
        }

        try test("closed WAL database without sidecars can be inspected on a disposable copy") { root in
            let source = root.appendingPathComponent("closed-wal.sqlite3")
            try schemaPopulate(source)
            try schemaSQLite(source) { try schemaExecute($0, "PRAGMA wal_checkpoint(TRUNCATE)") }
            // Apple SQLite can persist empty sidecars after close. Remove only
            // these checkpointed fictional fixture files to model their absence.
            for suffix in ["-wal", "-shm"] {
                let sidecar = URL(fileURLWithPath: source.path + suffix)
                if FileManager.default.fileExists(atPath: sidecar.path) { try FileManager.default.removeItem(at: sidecar) }
            }
            let before = try schemaFiles(source)
            try schemaExpect(before["-wal"] == nil && before["-shm"] == nil, "fixture closed and checkpointed all WAL sidecars")
            let state = try FlightStore.inspectAnalysisCopy(at: schemaCopy(source))
            try schemaExpect(state["revision"] as? Int == 0, "analysis-only sidecar preparation reads healthy snapshot")
            try schemaExpect(try schemaFiles(source) == before, "analysis-only inspection leaves closed WAL source byte exact")
        }

        let invalidTypes: [(String, String)] = [
            ("BLOB current value containing valid UTF8", "UPDATE kv SET value=CAST('FICTIONAL BLOB' AS BLOB) WHERE key='flight-log-theme'"),
            ("BLOB legacy value containing valid UTF8", "UPDATE legacy SET value=CAST('FICTIONAL BLOB' AS BLOB) WHERE key='flight-log-theme'"),
            ("BLOB current key containing valid UTF8", "UPDATE kv SET key=CAST(key AS BLOB) WHERE key='flight-log-theme'"),
            ("BLOB activation", "UPDATE meta SET value=CAST('2' AS BLOB) WHERE key='active'"),
            ("BLOB revision", "UPDATE meta SET value=CAST('0' AS BLOB) WHERE key='revision'")
        ]
        for (name, update) in invalidTypes {
            try test("reject \(name) without coercion or source writes") { root in
                let source = root.appendingPathComponent("wrong-type.sqlite3")
                try schemaPopulate(source)
                try schemaSQLite(source) { try schemaExecute($0, update) }
                let before = try schemaFiles(source)
                try schemaReject { _ = try FlightStore(url: source) }
                try schemaExpect(try schemaFiles(source) == before, "invalid SQL types leave original source and sidecars untouched")
            }
        }

        try test("inactive metadata or receipts cannot be replaced by legacy migration") { root in
            for residual in ["INSERT INTO meta VALUES ('active',NULL)", "INSERT INTO commits VALUES ('FICTIONAL old receipt','FICTIONAL hash',123)", "INSERT INTO meta VALUES ('revision','88')"] {
                let source = root.appendingPathComponent("inactive-residue-\(UUID().uuidString).sqlite3"), store = try FlightStore(url: source)
                // meta.value is NOT NULL, so a NULL active value itself requires
                // damaged schema. Other residual metadata uses shipped schema.
                if residual.contains("NULL") {
                    try schemaSQLite(source) { try schemaExecute($0, "PRAGMA ignore_check_constraints=ON; ALTER TABLE meta RENAME TO old_meta; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO meta VALUES ('active',NULL); DROP TABLE old_meta") }
                    try schemaReject { _ = try store.open(legacy: schemaRaw()) }
                } else {
                    try schemaSQLite(source) { try schemaExecute($0, residual) }
                    try schemaReject(["STORE_UNSUPPORTED"]) { _ = try store.open(legacy: schemaRaw()) }
                }
                let before = try schemaFiles(source)
                try schemaReject { _ = try FlightStore(url: source) }
                try schemaExpect(try schemaFiles(source) == before, "inactive residue cannot trigger reactivation or repair")
            }
        }

        let invalidSchemas: [(String, String?, String)] = [
            ("extra sqliteXfuture table is not mistaken for internal SQLite", nil, "CREATE TABLE sqliteXfuture(opaque BLOB)"),
            ("unknown view", nil, "CREATE VIEW future_view AS SELECT * FROM kv"),
            ("unknown trigger", nil, "CREATE TRIGGER future_trigger AFTER INSERT ON kv BEGIN UPDATE legacy SET value='FICTIONAL corrupted' WHERE key='flight-log-theme'; END"),
            ("unknown index", nil, "CREATE INDEX future_index ON kv(value)"),
            ("missing primary key", "CREATE TABLE kv(key TEXT,value TEXT)", ""),
            ("reordered columns", "CREATE TABLE kv(value TEXT,key TEXT PRIMARY KEY)", ""),
            ("extra column", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT,future BLOB)", ""),
            ("changed affinity", "CREATE TABLE kv(key TEXT PRIMARY KEY,value BLOB)", ""),
            ("changed not null", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT NOT NULL)", ""),
            ("default NULL", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT DEFAULT NULL)", ""),
            ("check constraint", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT CHECK(value IS NULL OR length(value)>0))", ""),
            ("foreign key constraint", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT REFERENCES meta(key))", ""),
            ("changed collation", "CREATE TABLE kv(key TEXT COLLATE NOCASE PRIMARY KEY,value TEXT)", ""),
            ("unique constraint", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT UNIQUE)", ""),
            ("without rowid", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT) WITHOUT ROWID", ""),
            ("hidden generated column", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT,future TEXT GENERATED ALWAYS AS (key) VIRTUAL)", "")
        ]
        for (name, replacement, extra) in invalidSchemas {
            try test("reject \(name) without source repair") { root in
                let source = root.appendingPathComponent("invalid.sqlite3")
                try schemaFixture(source, replacement: replacement, extra: extra)
                let before = try schemaFiles(source)
                try schemaReject { _ = try FlightStore(url: source) }
                try schemaExpect(try schemaFiles(source) == before, "schema rejection modified existing bytes")
                try schemaReject { let probe = try FlightStore(url: schemaCopy(source), readOnly: true); _ = try probe.inspectExisting() }
                try schemaExpect(try schemaFiles(source) == before, "schema probe modified existing bytes")
            }
        }

        try test("new trigger on an already opened store blocks open and commit") { root in
            let source = root.appendingPathComponent("changed-live.sqlite3"), store = try FlightStore(url: source)
            _ = try store.open(legacy: schemaRaw())
            try schemaSQLite(source) { try schemaExecute($0, "CREATE TRIGGER poison_legacy AFTER INSERT ON kv BEGIN UPDATE legacy SET value='FICTIONAL MUTATED' WHERE key='flight-log-theme'; END") }
            try schemaReject { _ = try store.open(legacy: schemaRaw()) }
            try schemaReject { _ = try store.commit(token: "blocked-trigger", baseRevision: 0, changes: [FlightStore.keys[5]: "FICTIONAL current"]) }
            try schemaExpect(try store.status(token: "blocked-trigger")["committed"] as? Bool == false, "rejected schema has no commit receipt")
        }

        try test("concurrent constructors share one complete store within a process") { root in
            for _ in 0..<3 {
                let source = root.appendingPathComponent("concurrent-\(UUID().uuidString).sqlite3"), ready = DispatchSemaphore(value: 0), go = DispatchSemaphore(value: 0), group = DispatchGroup(), results = SchemaOutcomes()
                for index in 0..<16 {
                    group.enter()
                    DispatchQueue.global().async {
                        ready.signal(); go.wait()
                        do { let store = try FlightStore(url: source), state = try store.open(legacy: schemaRaw("FICTIONAL thread \(index)")); results.record((state["values"] as? [String: Any])?[FlightStore.keys[5]] as? String) }
                        catch { results.record(nil, error: error) }
                        group.leave()
                    }
                }
                for _ in 0..<16 { ready.wait() }; for _ in 0..<16 { go.signal() }
                try schemaExpect(group.wait(timeout: .now() + 20) == .success, "concurrent constructors completed")
                try results.verify(16)
            }
            try schemaExpect(try FileManager.default.contentsOfDirectory(atPath: root.path).allSatisfy { !$0.hasPrefix(".flight-store-initializing-") }, "temporary initialization artifacts cleaned")
        }

        try test("cross process constructors atomically install one database") { root in
            let source = root.appendingPathComponent("process.sqlite3"), go = root.appendingPathComponent("go"), executable = URL(fileURLWithPath: CommandLine.arguments[0])
            var children: [(Process, URL, URL)] = []
            for index in 0..<8 {
                let ready = root.appendingPathComponent("ready-\(index)"), output = root.appendingPathComponent("output-\(index)")
                FileManager.default.createFile(atPath: output.path, contents: nil)
                let handle = try FileHandle(forWritingTo: output), process = Process()
                process.executableURL = executable
                process.arguments = ["--concurrent-open", source.path, ready.path, go.path, String(index)]
                process.standardOutput = handle; process.standardError = handle
                try process.run(); try handle.close(); children.append((process, ready, output))
            }
            let deadline = Date().addingTimeInterval(15)
            while !children.allSatisfy({ FileManager.default.fileExists(atPath: $0.1.path) }) {
                try schemaExpect(Date() < deadline, "child processes reached start barrier")
                Thread.sleep(forTimeInterval: 0.01)
            }
            try Data().write(to: go)
            var themes: [String] = []
            for (process, _, output) in children {
                process.waitUntilExit()
                let text = try String(contentsOf: output, encoding: .utf8)
                try schemaExpect(process.terminationStatus == 0, "child constructor failed: \(text)")
                themes.append(text.trimmingCharacters(in: .whitespacesAndNewlines))
            }
            try schemaExpect(Set(themes).count == 1 && themes.count == 8, "all processes read one winning activation")
            try schemaExpect(try FileManager.default.contentsOfDirectory(atPath: root.path).allSatisfy { !$0.hasPrefix(".flight-store-initializing-") }, "cross process temp artifacts cleaned")
        }

        let failed = results.filter { $0["passed"] as? Bool != true }.count
        let report: [String: Any] = ["suite": "NativeSchemaRecoveryTests", "syntheticOnly": true, "passed": results.count - failed, "failed": failed, "results": results]
        print(String(data: try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]), encoding: .utf8)!)
        if failed != 0 { throw SchemaTestFailure.failed("\(failed) schema recovery test(s) failed") }
    }
}
