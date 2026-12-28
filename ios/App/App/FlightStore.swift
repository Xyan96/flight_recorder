import Foundation
import CoreFoundation
import CryptoKit
import SQLite3
import Darwin

struct FlightStoreError: Error {
    let code: String
    let message: String
    static let unavailable = FlightStoreError(code: "STORE_WRITE_FAILED", message: "本机存储暂不可用，请保留当前页面并导出恢复备份。")
}

// A native transactional store for the complete legacy JSON values. Keeping
// values opaque preserves unknown fields, vector coordinates and old envelopes.
// The original WebKit keys are never changed or deleted by this store.
final class FlightStore {
    static let keys = ["flight-log-pwa-v1", "flight-log-record-archive-v1", "flight-log-pending-records-v1", "flight-log-custom-license-v1", "flight-log-custom-license-last-sync", "flight-log-theme", "flight-log-upgrade-backup-v1.1"]
    private var db: OpaquePointer?
    private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    private static let tableSQL: [(name: String, sql: String)] = [
        ("meta", "CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)"),
        ("legacy", "CREATE TABLE legacy(key TEXT PRIMARY KEY,value TEXT)"),
        ("kv", "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT)"),
        ("commits", "CREATE TABLE commits(token TEXT PRIMARY KEY,request_hash TEXT NOT NULL,revision INTEGER NOT NULL)")
    ]
    #if FLIGHT_STORE_TESTING
    var fault: ((String) throws -> Void)?
    #endif

    init(url: URL, readOnly: Bool = false) throws {
        if !readOnly, !FileManager.default.fileExists(atPath: url.path) {
            guard !["-wal", "-shm", "-journal"].contains(where: { FileManager.default.fileExists(atPath: url.path + $0) }) else {
                throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "数据库主文件缺失但仍有附属文件，原文件已保留。")
            }
            try Self.installNewDatabaseIfMissing(at: url)
        }
        if !readOnly { try Self.validateSchemaOnDisposableCopy(at: url) }
        // CREATE is confined to a disposable new file. A disappearing source or
        // a pre-existing zero-byte file must never become a fresh native store.
        let flags = (readOnly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE) | SQLITE_OPEN_FULLMUTEX
        do {
            guard sqlite3_open_v2(url.path, &db, flags, nil) == SQLITE_OK else { throw FlightStoreError.unavailable }
            sqlite3_busy_timeout(db, 5000)
            let version = try scalar("PRAGMA user_version") ?? "0"
            guard version == "0" || version == "2" else {
                throw FlightStoreError(code: "STORE_UNSUPPORTED", message: "存储版本暂不支持，原数据已保留。")
            }
            if readOnly { return }
            // Never repair a damaged existing database by creating its missing
            // tables or changing its journal mode. Recovery uses a separate copy.
            try requireKnownTables()
            guard try scalar("PRAGMA journal_mode")?.lowercased() == "wal" else {
                throw FlightStoreError(code: "STORE_UNSUPPORTED", message: "现有数据库格式暂不支持，原文件已保留。")
            }
            try execute("PRAGMA synchronous=FULL")
        } catch {
            sqlite3_close_v2(db)
            db = nil
            throw error
        }
    }

    // Only disposable copies use this connection. Some SQLite builds need to
    // create missing WAL sidecars even to read a fully checkpointed WAL file.
    private init(analysisCopyURL url: URL) throws {
        do {
            guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else { throw FlightStoreError.unavailable }
            sqlite3_busy_timeout(db, 5000)
            try execute("PRAGMA query_only=ON")
            let version = try scalar("PRAGMA user_version") ?? "0"
            guard version == "0" || version == "2" else {
                throw FlightStoreError(code: "STORE_UNSUPPORTED", message: "存储版本暂不支持，原数据已保留。")
            }
        } catch {
            sqlite3_close_v2(db)
            db = nil
            throw error
        }
    }

    private static func installNewDatabaseIfMissing(at url: URL) throws {
        let temporary = url.deletingLastPathComponent().appendingPathComponent(".flight-store-initializing-\(UUID().uuidString).sqlite3")
        defer {
            for suffix in ["", "-wal", "-shm", "-journal"] {
                try? FileManager.default.removeItem(at: URL(fileURLWithPath: temporary.path + suffix))
            }
        }
        var connection: OpaquePointer?
        do {
            guard sqlite3_open_v2(temporary.path, &connection, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else { throw FlightStoreError.unavailable }
            let sql = "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; " + tableSQL.map(\.sql).joined(separator: "; ") + "; COMMIT; PRAGMA wal_checkpoint(TRUNCATE);"
            guard sqlite3_exec(connection, sql, nil, nil, nil) == SQLITE_OK else { throw FlightStoreError.unavailable }
            guard sqlite3_close(connection) == SQLITE_OK else { throw FlightStoreError.unavailable }
            connection = nil
            // link(2) installs a complete, closed database without replacing an
            // existing inode. Concurrent creators validate the winning store.
            if !FileManager.default.fileExists(atPath: url.path), ["-wal", "-shm", "-journal"].contains(where: { FileManager.default.fileExists(atPath: url.path + $0) }) {
                throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "数据库主文件缺失但仍有附属文件，原文件已保留。")
            }
            if Darwin.link(temporary.path, url.path) != 0, errno != EEXIST { throw FlightStoreError.unavailable }
        } catch {
            sqlite3_close_v2(connection)
            throw error
        }
    }

    private static func normalizedSchemaSQL(_ sql: String) -> String {
        sql.lowercased().filter { !$0.isWhitespace }
    }

    private static func validateSchemaOnDisposableCopy(at url: URL) throws {
        let fm = FileManager.default
        let directory = url.deletingLastPathComponent().appendingPathComponent(".flight-store-schema-check-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: directory) }
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let source = URL(fileURLWithPath: url.path + suffix)
            guard suffix.isEmpty || fm.fileExists(atPath: source.path) else { continue }
            // A copied symlink could still point back at the live source.
            guard try fm.attributesOfItem(atPath: source.path)[.type] as? FileAttributeType == .typeRegular else {
                throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "现有数据库文件类型暂不支持，原文件已保留。")
            }
            try fm.copyItem(at: source, to: directory.appendingPathComponent(source.lastPathComponent))
        }
        let probe = try FlightStore(analysisCopyURL: directory.appendingPathComponent(url.lastPathComponent))
        _ = try probe.inspectExisting()
        guard try probe.scalar("PRAGMA journal_mode")?.lowercased() == "wal" else {
            throw FlightStoreError(code: "STORE_UNSUPPORTED", message: "现有数据库格式暂不支持，原文件已保留。")
        }
    }

    private func requireKnownTables() throws {
        func invalid() -> FlightStoreError {
            FlightStoreError(code: "STORE_INVALID_DATABASE", message: "现有数据库结构校验未通过，原文件已保留。")
        }
        // The shipped v2 schema has exactly four tables and four implicit PK
        // indexes. Do not use LIKE 'sqlite_%': '_' also matches sqliteXfuture.
        guard try scalar("SELECT COUNT(*) FROM sqlite_master") == "8" else { throw invalid() }
        for (name, expectedSQL) in Self.tableSQL {
            guard try scalar("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=? AND tbl_name=? AND rootpage>0", [name, name]) == "1",
                  let actualSQL = try scalar("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", [name]),
                  Self.normalizedSchemaSQL(actualSQL) == Self.normalizedSchemaSQL(expectedSQL) else { throw invalid() }
            let columns: [(String, String, Int, Int)] = name == "commits"
                ? [("token", "TEXT", 0, 1), ("request_hash", "TEXT", 1, 0), ("revision", "INTEGER", 1, 0)]
                : [("key", "TEXT", 0, 1), ("value", "TEXT", name == "meta" ? 1 : 0, 0)]
            guard try scalar("SELECT COUNT(*) FROM pragma_table_xinfo(?)", [name]) == String(columns.count) else { throw invalid() }
            for (index, column) in columns.enumerated() {
                let (columnName, type, notNull, primaryKey) = column
                guard try scalar("SELECT COUNT(*) FROM pragma_table_xinfo(?) WHERE cid=\(index) AND name=? AND upper(type)=? AND \"notnull\"=\(notNull) AND dflt_value IS NULL AND pk=\(primaryKey) AND hidden=0", [name, columnName, type]) == "1" else { throw invalid() }
            }
            let indexName = "sqlite_autoindex_\(name)_1"
            guard try scalar("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=? AND tbl_name=? AND sql IS NULL AND rootpage>0", [indexName, name]) == "1",
                  try scalar("SELECT COUNT(*) FROM pragma_index_list(?)", [name]) == "1",
                  try scalar("SELECT COUNT(*) FROM pragma_index_list(?) WHERE seq=0 AND name=? AND \"unique\"=1 AND origin='pk' AND partial=0", [name, indexName]) == "1",
                  try scalar("SELECT COUNT(*) FROM pragma_index_xinfo(?)", [indexName]) == "2",
                  try scalar("SELECT COUNT(*) FROM pragma_index_xinfo(?) WHERE seqno=0 AND cid=0 AND name=? AND \"desc\"=0 AND coll='BINARY' AND \"key\"=1", [indexName, columns[0].0]) == "1",
                  try scalar("SELECT COUNT(*) FROM pragma_index_xinfo(?) WHERE seqno=1 AND cid=-1 AND name IS NULL AND \"desc\"=0 AND coll='BINARY' AND \"key\"=0", [indexName]) == "1" else { throw invalid() }
        }
    }

    // Called only against the disposable analysis copy, never the live source.
    static func inspectAnalysisCopy(at url: URL) throws -> [String: Any] {
        try FlightStore(analysisCopyURL: url).inspectExisting()
    }

    // Called only against the disposable analysis copy, never the live source.
    func inspectExisting() throws -> [String: Any] {
        try execute("BEGIN")
        defer { try? execute("ROLLBACK") }
        guard try scalar("PRAGMA quick_check") == "ok" else {
            throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "数据库完整性未确认，原文件已保留。")
        }
        try requireKnownTables()
        let active = try scalar("SELECT value FROM meta WHERE key='active'")
        if active == nil, try scalar("PRAGMA user_version") == "0",
           try scalar("SELECT COUNT(*) FROM meta") == "0", try scalar("SELECT COUNT(*) FROM kv") == "0",
           try scalar("SELECT COUNT(*) FROM legacy") == "0", try scalar("SELECT COUNT(*) FROM commits") == "0" {
            return ["inactive": true]
        }
        return try activeSnapshot(validateLegacy: true)
    }

    private func activeSnapshot(validateLegacy: Bool = false) throws -> [String: Any] {
        guard try scalar("PRAGMA user_version") == "2", try scalar("SELECT value FROM meta WHERE key='active'") == "2",
              try scalar("SELECT COUNT(*) FROM meta WHERE key='active' AND typeof(key)='text' AND typeof(value)='text'") == "1",
              try scalar("SELECT COUNT(*) FROM meta WHERE key='revision' AND typeof(key)='text' AND typeof(value)='text'") == "1",
              let text = try scalar("SELECT value FROM meta WHERE key='revision'"), let revision = Int(text), revision >= 0, revision < 9_007_199_254_740_991 else {
            throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "本机数据库激活信息校验未通过，原数据已保留。")
        }
        let current = try values(), original = try values("legacy")
        try validate(current)
        if validateLegacy { try validate(original) }
        return ["schema": 2, "revision": revision, "values": current, "legacy": original]
    }

    deinit { sqlite3_close_v2(db) }

    private func execute(_ sql: String, _ bindings: [String?] = []) throws {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw FlightStoreError.unavailable }
        defer { sqlite3_finalize(statement) }
        for (index, value) in bindings.enumerated() {
            let result: Int32
            if let value = value {
                result = value.withCString { sqlite3_bind_text(statement, Int32(index + 1), $0, Int32(value.utf8.count), transient) }
            } else { result = sqlite3_bind_null(statement, Int32(index + 1)) }
            guard result == SQLITE_OK else { throw FlightStoreError.unavailable }
        }
        let result = sqlite3_step(statement)
        guard result == SQLITE_DONE || result == SQLITE_ROW else { throw FlightStoreError.unavailable }
    }

    private func scalar(_ sql: String, _ bindings: [String?] = []) throws -> String? {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw FlightStoreError.unavailable }
        defer { sqlite3_finalize(statement) }
        for (index, value) in bindings.enumerated() {
            let result = value.map { text in text.withCString { sqlite3_bind_text(statement, Int32(index + 1), $0, Int32(text.utf8.count), transient) } } ?? sqlite3_bind_null(statement, Int32(index + 1))
            guard result == SQLITE_OK else { throw FlightStoreError.unavailable }
        }
        let result = sqlite3_step(statement)
        if result == SQLITE_DONE { return nil }
        guard result == SQLITE_ROW else { throw FlightStoreError.unavailable }
        guard sqlite3_column_type(statement, 0) != SQLITE_NULL else { return nil }
        let count = Int(sqlite3_column_bytes(statement, 0))
        if count == 0 { return "" }
        guard let pointer = sqlite3_column_text(statement, 0), let value = String(data: Data(bytes: pointer, count: count), encoding: .utf8) else { throw FlightStoreError.unavailable }
        return value
    }

    private func transaction<T>(_ body: () throws -> T) throws -> T {
        try execute("BEGIN IMMEDIATE")
        do { let result = try body(); try execute("COMMIT"); return result }
        catch { try? execute("ROLLBACK"); throw error }
    }

    private func point(_ name: String) throws {
        #if FLIGHT_STORE_TESTING
        try fault?(name)
        #endif
    }

    private func normalized(_ values: [String: Any]) throws -> [String: Any] {
        guard Set(values.keys).isSubset(of: Set(Self.keys)) else { throw FlightStoreError.unavailable }
        var result: [String: Any] = [:]
        for key in Self.keys {
            let value = values[key] ?? NSNull()
            guard value is String || value is NSNull else { throw FlightStoreError.unavailable }
            result[key] = value
        }
        return result
    }

    private func json(_ raw: Any?) throws -> Any? {
        guard let raw = raw as? String else { return nil }
        guard let bytes = raw.data(using: .utf8) else { throw FlightStoreError.unavailable }
        return try JSONSerialization.jsonObject(with: bytes, options: [.fragmentsAllowed])
    }

    private func validate(_ values: [String: Any]) throws {
        func invalid() -> FlightStoreError { FlightStoreError(code: "STORE_INVALID_LEGACY", message: "原数据格式暂不支持，已保留原值，请先导出恢复备份。") }
        do {
            if let value = try json(values[Self.keys[0]]) {
                guard let state = value as? [String: Any] else { throw invalid() }
                try validateInputRepresentations(state)
                if let pages = state["pages"] as? [Any] {
                    guard pages.allSatisfy({ $0 is [String: Any] }), state["common"] == nil || state["common"] is [String: Any] else { throw invalid() }
                } else if !(state["fields"] is [String: Any]) { throw invalid() }
            }
            for key in [Self.keys[1], Self.keys[2]] {
                if let value = try json(values[key]) {
                    guard let records = value as? [Any], records.allSatisfy({ item in
                        guard let item = item as? [String: Any] else { return false }
                        return item["meta"] is [String: Any] && item["state"] is [String: Any]
                    }) else { throw invalid() }
                    for record in records {
                        try validateInputRepresentations((record as! [String: Any])["state"] as! [String: Any])
                    }
                }
            }
            if let value = try json(values[Self.keys[3]]), !(value is [String: Any]) { throw invalid() }
            if let value = try json(values[Self.keys[6]]) {
                guard let backup = value as? [String: Any], let version = backup["version"] as? NSNumber,
                      CFGetTypeID(version) != CFBooleanGetTypeID(), version.doubleValue == 1,
                      let raw = backup["storage"] as? [String: Any], Self.keys.prefix(6).allSatisfy({ key in
                          guard let value = raw[key] else { return false }; return value is NSNull || value is String
                      }) else { throw invalid() }
            }
        } catch { throw invalid() }
    }

    private func validateInputRepresentations(_ state: [String: Any]) throws {
        let common: Set<String> = ["aircraftNo", "flightNo", "sectorFrom", "sectorTo", "captain", "captainFn", "dateUtc", "preOil", "oxygen", "releaseFuel", "actualFuel", "todo"]
        let comm: Set<String> = ["utc-time", "vhf-rest", "vhf-display", "comm-note"]
        let checks: Set<String> = ["check-time", "oil-l", "oil-r", "used-fuel", "onboard-fuel", "wind-dir", "wind-speed", "wind", "total-fuel", "takeoff-copy", "fuel-diff"]
        var groups: [[String: Any]] = []
        if let fields = state["fields"] as? [String: Any] { groups.append(fields) }
        if let fields = state["common"] as? [String: Any] { groups.append(fields) }
        if let pages = state["pages"] as? [[String: Any]] { groups.append(contentsOf: pages) }
        for fields in groups {
            for (key, value) in fields {
                var known = common.contains(key)
                if let dash = key.lastIndex(of: "-"), let row = Int(key[key.index(after: dash)...]), row >= 0 {
                    let prefix = String(key[..<dash])
                    known = known || (comm.contains(prefix) && row < 8) || (checks.contains(prefix) && row < 5)
                }
                if known && (value is [String: Any] || value is [Any]) { throw FlightStoreError.unavailable }
            }
        }
    }

    private func values(_ table: String = "kv") throws -> [String: Any] {
        // SQL NULL is a valid legacy value; a missing key is corruption. Count
        // every expected key as well as the total to reject substituted keys.
        guard try scalar("SELECT COUNT(*) FROM \(table)") == String(Self.keys.count) else {
            throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "本机数据库缺少记录，原数据已保留。")
        }
        guard try scalar("SELECT COUNT(*) FROM \(table) WHERE typeof(key)='text' AND typeof(value) IN ('text','null')") == String(Self.keys.count) else {
            throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "本机数据库值类型校验未通过，原数据已保留。")
        }
        var result: [String: Any] = [:]
        for key in Self.keys {
            guard try scalar("SELECT COUNT(*) FROM \(table) WHERE key=?", [key]) == "1" else {
                throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "本机数据库键校验未通过，原数据已保留。")
            }
            result[key] = try scalar("SELECT value FROM \(table) WHERE key=?", [key]) ?? (NSNull() as Any)
        }
        return result
    }

    private func equal(_ first: Any, _ second: Any) -> Bool {
        if first is NSNull && second is NSNull { return true }
        guard let first = first as? String, let second = second as? String else { return false }
        return Data(first.utf8) == Data(second.utf8)
    }

    func open(legacy: [String: Any], allowMigration: Bool = true) throws -> [String: Any] {
        // The activation decision and the snapshot must share the write lock.
        // Another instance may have activated/committed while we were waiting.
        return try transaction {
            try requireKnownTables()
            let active = try scalar("SELECT value FROM meta WHERE key='active'")
            if active != "2" {
                guard active == nil, try scalar("PRAGMA user_version") == "0",
                      try scalar("SELECT COUNT(*) FROM meta") == "0", try scalar("SELECT COUNT(*) FROM commits") == "0",
                      try scalar("SELECT COUNT(*) FROM kv") == "0", try scalar("SELECT COUNT(*) FROM legacy") == "0" else {
                    throw FlightStoreError(code: "STORE_UNSUPPORTED", message: "存储版本或激活标记暂不支持，原数据已保留。")
                }
                guard allowMigration else { throw FlightStoreError(code: "STORE_LEGACY_UNREADABLE", message: "旧数据暂时无法读取，已停止迁移。") }
                let raw = try normalized(legacy)
                try validate(raw)
                for key in Self.keys {
                    let value = raw[key] as? String
                    try execute("INSERT OR REPLACE INTO legacy(key,value) VALUES (?,?)", [key, value])
                    try execute("INSERT OR REPLACE INTO kv(key,value) VALUES (?,?)", [key, value])
                    try point("migration-key")
                }
                let readBack = try values()
                guard Self.keys.allSatisfy({ equal(raw[$0]!, readBack[$0]!) }) else { throw FlightStoreError.unavailable }
                try point("migration-before-activation")
                try execute("INSERT OR REPLACE INTO meta VALUES ('revision','0')")
                try execute("INSERT OR REPLACE INTO meta VALUES ('active','2')")
                try execute("PRAGMA user_version=2")
            }
            return try activeSnapshot()
        }
    }

    func commit(token: String, baseRevision: Int, changes: [String: Any]) throws -> [String: Any] {
        guard !token.isEmpty, token.count <= 128, baseRevision >= 0, !changes.isEmpty,
              Set(changes.keys).isSubset(of: Set(Self.keys)), changes.values.allSatisfy({ $0 is String || $0 is NSNull }) else { throw FlightStoreError.unavailable }
        let data = try JSONSerialization.data(withJSONObject: ["baseRevision": baseRevision, "changes": changes], options: [.sortedKeys, .fragmentsAllowed])
        let requestHash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        let receipt: [String: Any] = try transaction {
            try requireKnownTables()
            if let previous = try scalar("SELECT request_hash FROM commits WHERE token=?", [token]) {
                guard previous == requestHash else { throw FlightStoreError(code: "STORE_TOKEN_CONFLICT", message: "保存请求冲突，原数据已保留。") }
                return try status(token: token)
            }
            let revision = Int(try scalar("SELECT value FROM meta WHERE key='revision'") ?? "-1") ?? -1
            guard revision == baseRevision, revision < 9_007_199_254_740_990 else { throw FlightStoreError(code: "STORE_REVISION_CONFLICT", message: "保存版本发生冲突，请保留当前页面并导出恢复备份。") }
            guard try scalar("SELECT value FROM meta WHERE key='active'") == "2", try scalar("PRAGMA user_version") == "2" else {
                throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "本机存储激活信息校验未通过，原数据已保留。")
            }
            guard try scalar("SELECT COUNT(*) FROM meta WHERE key IN ('active','revision') AND typeof(key)='text' AND typeof(value)='text'") == "2" else {
                throw FlightStoreError(code: "STORE_INVALID_DATABASE", message: "本机存储激活值类型校验未通过，原数据已保留。")
            }
            try validate(values("legacy"))
            var candidate = try values()
            changes.forEach { candidate[$0] = $1 }
            try validate(candidate)
            for key in changes.keys.sorted() {
                try execute("INSERT OR REPLACE INTO kv(key,value) VALUES (?,?)", [key, changes[key] as? String])
                try point("commit-key")
            }
            let readBack = try values()
            guard Self.keys.allSatisfy({ equal(candidate[$0]!, readBack[$0]!) }) else { throw FlightStoreError.unavailable }
            try point("commit-before-activation")
            try execute("UPDATE meta SET value=? WHERE key='revision'", [String(revision + 1)])
            try execute("INSERT INTO commits VALUES (?,?,?)", [token, requestHash, String(revision + 1)])
            return ["token": token, "committed": true, "revision": revision + 1]
        }
        try point("commit-after-commit")
        return receipt
    }

    func status(token: String) throws -> [String: Any] {
        guard let revision = try scalar("SELECT revision FROM commits WHERE token=?", [token]) else { return ["token": token, "committed": false] }
        return ["token": token, "committed": true, "revision": Int(revision) ?? -1]
    }

    #if FLIGHT_STORE_TESTING
    func testExecute(_ sql: String) throws { try execute(sql) }
    func testLegacy() throws -> [String: Any] { try values("legacy") }
    func testTrace(_ callback: (@convention(c) (UInt32, UnsafeMutableRawPointer?, UnsafeMutableRawPointer?, UnsafeMutableRawPointer?) -> Int32)?, context: UnsafeMutableRawPointer?) {
        sqlite3_trace_v2(db, UInt32(SQLITE_TRACE_STMT), callback, context)
    }
    #endif
}
