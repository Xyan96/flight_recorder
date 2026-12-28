import Foundation
import CryptoKit
import SQLite3

// Recovery never opens the application's source database with SQLite. The
// source/ files are evidence; only disposable analysis/ copies reach SQLite.
struct FlightStoreRecoveryCapture {
    let id: String
    let directory: URL
    let report: [String: Any]
    let currentValues: [String: Any]
    let legacyValues: [String: Any]

    // Keep row bytes and files out of the Capacitor response. They remain in
    // manifest.json and source/ for the native streaming exporter.
    func bridgeSummary() -> [String: Any] {
        let sqlite = report["sqlite"] as? [String: Any] ?? [:]
        let tables = sqlite["tables"] as? [[String: Any]] ?? []
        return [
            "id": id,
            "captureID": id,
            "status": report["status"] ?? "unavailable",
            "createdAt": report["createdAt"] ?? NSNull(),
            "manifest": report["manifest"] ?? ["name": "manifest.json", "state": "unavailable"],
            "sourceStability": report["sourceStability"] ?? ["status": "unverified"],
            "sourceFiles": report["sourceFiles"] ?? [],
            "tables": tables.map { table in
                ["name": table["name"] ?? NSNull(), "status": table["status"] ?? "unavailable",
                 "rowCount": table["rowCount"] ?? 0] as [String: Any]
            },
            "quickCheck": sqlite["quickCheck"] ?? ["status": "unavailable"],
            "userVersion": sqlite["userVersion"] ?? NSNull(),
            "currentProjection": sqlite["currentProjection"] ?? ["keys": [], "ambiguousKeys": []],
            "legacyProjection": sqlite["legacyProjection"] ?? ["keys": [], "ambiguousKeys": []],
            "missingExpectedTables": sqlite["missingExpectedTables"] ?? [],
            "issues": report["issues"] ?? [],
            "automaticRestoreVerified": false,
            "completeness": "notGuaranteed"
        ]
    }
}

enum FlightStoreRecovery {
    private static let knownKeys: Set<String> = [
        "flight-log-pwa-v1", "flight-log-record-archive-v1", "flight-log-pending-records-v1",
        "flight-log-custom-license-v1", "flight-log-custom-license-last-sync", "flight-log-theme",
        "flight-log-upgrade-backup-v1.1"
    ]

    private struct Probe {
        var state: String
        var size: UInt64?
        var sha256: String?
        var error: [String: Any]?

        var json: [String: Any] {
            var result: [String: Any] = ["state": state]
            if let size = size { result["size"] = NSNumber(value: size) }
            if let sha256 = sha256 { result["sha256"] = sha256 }
            if let error = error { result["error"] = error }
            return result
        }
    }

    private struct Scan {
        var columns: [String] = []
        var rows: [[String: Any]] = []
        var status = "unavailable"
        var error: [String: Any]?
        var columnNamesDecoded = true

        var json: [String: Any] {
            var result: [String: Any] = ["status": status, "columns": columns,
                                       "rows": rows, "rowCount": rows.count,
                                       "columnNamesDecoded": columnNamesDecoded]
            if let error = error { result["error"] = error }
            return result
        }
    }

    static func capture(sourceURL: URL, parentDirectory: URL) -> FlightStoreRecoveryCapture {
        let fm = FileManager.default
        let id = UUID().uuidString
        let directory = parentDirectory.appendingPathComponent(id, isDirectory: true)
        let originals = directory.appendingPathComponent("source", isDirectory: true)
        let analysis = directory.appendingPathComponent("analysis", isDirectory: true)
        var issues: [[String: Any]] = []
        var report: [String: Any] = [
            "version": 1, "format": "flight-recorder-native-recovery", "id": id,
            "createdAt": ISO8601DateFormatter().string(from: Date()),
            "status": "unavailable", "automaticRestoreVerified": false,
            "completeness": "notGuaranteed", "businessValidation": "notPerformed",
            "manifest": ["name": "manifest.json", "state": "unavailable"]
        ]
        var current: [String: Any] = [:]
        var legacy: [String: Any] = [:]

        func finish() -> FlightStoreRecoveryCapture {
            report["issues"] = issues
            // No raw source path is placed in the portable manifest.
            report["manifest"] = ["name": "manifest.json", "state": "written"]
            do {
                let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
                try data.write(to: directory.appendingPathComponent("manifest.json"), options: .atomic)
            } catch {
                report["manifest"] = ["name": "manifest.json", "state": "unavailable"]
                issues.append(issue("MANIFEST_WRITE_FAILED", error: error))
                report["issues"] = issues
                report["status"] = "unavailable"
            }
            return FlightStoreRecoveryCapture(id: id, directory: directory, report: report,
                                              currentValues: current, legacyValues: legacy)
        }

        do {
            try fm.createDirectory(at: parentDirectory, withIntermediateDirectories: true)
            // UUID directories are new captures. Existing captures are never
            // removed or reused, even after a failed previous attempt.
            try fm.createDirectory(at: directory, withIntermediateDirectories: false)
            try fm.createDirectory(at: originals, withIntermediateDirectories: false)
            try fm.createDirectory(at: analysis, withIntermediateDirectories: false)
        } catch {
            issues.append(issue("CAPTURE_DIRECTORY_UNAVAILABLE", error: error))
            return finish()
        }

        let suffixes = ["", "-wal", "-shm", "-journal"]
        let urls = suffixes.map { URL(fileURLWithPath: sourceURL.path + $0) }
        let before = urls.map(probe)
        var captured: [Probe] = []
        var fileReports: [[String: Any]] = []
        var analysisReady = false

        for (index, url) in urls.enumerated() {
            let name = url.lastPathComponent
            let destination = originals.appendingPathComponent(name)
            var file: [String: Any] = ["name": name, "role": ["database", "wal", "shm", "journal"][index],
                                       "sourcePresent": before[index].state != "missing", "captured": false,
                                       "before": before[index].json]
            var didCopy = false
            if before[index].state == "readable" {
                do {
                    try fm.copyItem(at: url, to: destination)
                    didCopy = true
                } catch {
                    file["copyError"] = errorInfo(error)
                    issues.append(issue("SOURCE_COPY_FAILED", name: name, error: error))
                }
            } else if before[index].state != "missing" {
                issues.append(issue("SOURCE_UNREADABLE", name: name))
            }
            let copied = probe(destination)
            captured.append(copied)
            if copied.state == "readable" {
                file["size"] = copied.json["size"]
                file["bytes"] = copied.json["size"]
                file["sha256"] = copied.sha256
                file["captured"] = didCopy
                file["state"] = didCopy ? "captured" : "partial"
                do {
                    // SQLite is allowed to create/modify sidecars only here.
                    try fm.copyItem(at: destination, to: analysis.appendingPathComponent(name))
                    if index == 0 { analysisReady = true }
                } catch {
                    file["analysisCopyError"] = errorInfo(error)
                    issues.append(issue("ANALYSIS_COPY_FAILED", name: name, error: error))
                }
            } else {
                file["state"] = before[index].state == "missing" ? "missing" : "unreadable"
            }
            fileReports.append(file)
        }

        let after = urls.map(probe)
        var stability = "stable"
        for index in urls.indices {
            fileReports[index]["after"] = after[index].json
            let a = before[index], b = after[index], c = captured[index]
            if a.state == "missing" && b.state == "missing" && c.state == "missing" { continue }
            if a.state == "readable", b.state == "readable", c.state == "readable" {
                if a.size != b.size || a.sha256 != b.sha256 || a.size != c.size || a.sha256 != c.sha256 {
                    stability = "changed"
                    issues.append(issue("SOURCE_CHANGED_DURING_CAPTURE", name: urls[index].lastPathComponent))
                }
            } else if a.state == "missing" || b.state == "missing" {
                stability = "changed"
                issues.append(issue("SOURCE_FILE_SET_CHANGED", name: urls[index].lastPathComponent))
            } else if stability != "changed" {
                stability = "unverified"
            }
        }
        report["sourceFiles"] = fileReports
        report["sourceStability"] = ["status": stability, "method": "before-captured-after-sha256",
                                       "atomicSnapshotGuaranteed": false]

        if analysisReady {
            let result = inspect(url: analysis.appendingPathComponent(sourceURL.lastPathComponent))
            report["sqlite"] = result.report
            current = result.current
            legacy = result.legacy
            issues.append(contentsOf: result.issues)
            let allCopies = fileReports.allSatisfy { ["captured", "missing"].contains($0["state"] as? String ?? "") }
            let allTables = result.report["tableScanStatus"] as? String == "readable"
            let check = (result.report["quickCheck"] as? [String: Any])?["status"] as? String == "ok"
            if allTables && check && allCopies && stability == "stable" {
                report["status"] = "captured"
            } else {
                report["status"] = result.hasReadableRows ? "partial" : "unavailable"
            }
        } else {
            report["sqlite"] = ["open": ["status": "unavailable"], "tables": [],
                                "quickCheck": ["status": "unavailable", "results": []]]
            report["status"] = before.allSatisfy { $0.state == "missing" } ? "missing" : "unavailable"
        }
        return finish()
    }

    private static func errorInfo(_ error: Error) -> [String: Any] {
        let error = error as NSError
        return ["domain": error.domain, "code": error.code]
    }

    private static func issue(_ code: String, name: String? = nil, error: Error? = nil) -> [String: Any] {
        var result: [String: Any] = ["code": code]
        if let name = name { result["name"] = name }
        if let error = error { result["error"] = errorInfo(error) }
        return result
    }

    private static func probe(_ url: URL) -> Probe {
        do {
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            guard attributes[.type] as? FileAttributeType == .typeRegular else {
                return Probe(state: "unreadable", error: ["code": "NOT_A_REGULAR_FILE"])
            }
            let size = (attributes[.size] as? NSNumber)?.uint64Value ?? 0
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            var digest = SHA256()
            while let data = try handle.read(upToCount: 1024 * 1024), !data.isEmpty { digest.update(data: data) }
            let hash = digest.finalize().map { String(format: "%02x", $0) }.joined()
            return Probe(state: "readable", size: size, sha256: hash)
        } catch {
            let ns = error as NSError
            if (ns.domain == NSCocoaErrorDomain && [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(ns.code)) ||
                (ns.domain == NSPOSIXErrorDomain && ns.code == 2) {
                return Probe(state: "missing")
            }
            return Probe(state: "unreadable", error: errorInfo(error))
        }
    }

    private static func sqliteError(_ db: OpaquePointer?, code: Int32) -> [String: Any] {
        // Use fixed SQLite error descriptions, never SQL or a source pathname.
        return ["code": Int(code), "extendedCode": Int(sqlite3_extended_errcode(db)),
                "message": String(cString: sqlite3_errstr(code))]
    }

    private static func cell(_ statement: OpaquePointer?, _ index: Int32, db: OpaquePointer?) throws -> [String: Any] {
        let type = sqlite3_column_type(statement, index)
        switch type {
        case SQLITE_NULL: return ["type": "null"]
        case SQLITE_INTEGER: return ["type": "integer", "decimal": String(sqlite3_column_int64(statement, index))]
        case SQLITE_FLOAT:
            return ["type": "real", "bitPattern": String(format: "%016llx", sqlite3_column_double(statement, index).bitPattern)]
        case SQLITE_TEXT, SQLITE_BLOB:
            // The type is recorded before any conversion. BLOB access preserves
            // invalid UTF-8 and embedded NUL; no C-string decoding is involved.
            let pointer = sqlite3_column_blob(statement, index)
            let count = Int(sqlite3_column_bytes(statement, index))
            guard count == 0 || pointer != nil else {
                throw NSError(domain: "FlightStoreRecovery.SQLite", code: Int(sqlite3_errcode(db)))
            }
            if pointer == nil && sqlite3_errcode(db) == SQLITE_NOMEM {
                throw NSError(domain: "FlightStoreRecovery.SQLite", code: Int(SQLITE_NOMEM))
            }
            let data = count == 0 ? Data() : Data(bytes: pointer!, count: count)
            var result: [String: Any] = ["type": type == SQLITE_TEXT ? "text" : "blob",
                                         "byteLength": count, "base64": data.base64EncodedString()]
            if type == SQLITE_TEXT {
                // Decode the SQL TEXT semantically after preserving its blob
                // representation. This also handles UTF-16 database encoding.
                let utf8 = sqlite3_column_text(statement, index)
                let utf8Count = Int(sqlite3_column_bytes(statement, index))
                if let utf8 = utf8, let text = String(data: Data(bytes: utf8, count: utf8Count), encoding: .utf8) {
                    result["text"] = text
                }
            } else if let text = String(data: data, encoding: .utf8) { result["text"] = text }
            return result
        default:
            throw NSError(domain: "FlightStoreRecovery.SQLite", code: Int(SQLITE_MISMATCH))
        }
    }

    private static func scan(_ db: OpaquePointer?, sql: String) -> Scan {
        var result = Scan()
        var statement: OpaquePointer?
        let prepare = sqlite3_prepare_v2(db, sql, -1, &statement, nil)
        defer { sqlite3_finalize(statement) }
        guard prepare == SQLITE_OK else { result.error = sqliteError(db, code: prepare); return result }
        for index in 0..<sqlite3_column_count(statement) {
            if let name = sqlite3_column_name(statement, index), let decoded = String(validatingUTF8: name) {
                result.columns.append(decoded)
            } else {
                result.columns.append("[undecodable column \(index)]")
                result.columnNamesDecoded = false
            }
        }
        var step = sqlite3_step(statement)
        while step == SQLITE_ROW {
            do {
                var cells: [[String: Any]] = []
                for index in 0..<sqlite3_column_count(statement) { cells.append(try cell(statement, index, db: db)) }
                result.rows.append(["cells": cells])
            } catch {
                result.status = result.rows.isEmpty ? "unavailable" : "partial"
                result.error = errorInfo(error)
                return result
            }
            step = sqlite3_step(statement)
        }
        if step == SQLITE_DONE { result.status = "complete" }
        else {
            result.status = result.rows.isEmpty ? "unavailable" : "partial"
            result.error = sqliteError(db, code: step)
        }
        return result
    }

    private static func cells(_ row: [String: Any]) -> [[String: Any]] { row["cells"] as? [[String: Any]] ?? [] }
    private static func text(_ row: [String: Any], _ index: Int) -> String? {
        let values = cells(row)
        guard values.indices.contains(index), values[index]["type"] as? String == "text" else { return nil }
        return values[index]["text"] as? String
    }
    private static func quote(_ identifier: String) -> String { "\"" + identifier.replacingOccurrences(of: "\"", with: "\"\"") + "\"" }

    private static func project(_ table: Scan) -> [String: Any] {
        // A partial prefix cannot establish key uniqueness: an unread row may
        // contain another copy of a key already seen. Keep it in raw rows only.
        guard table.status == "complete", table.columnNamesDecoded, let keyIndex = table.columns.firstIndex(of: "key"),
              let valueIndex = table.columns.firstIndex(of: "value") else { return [:] }
        var result: [String: Any] = [:]
        var seen = Set<String>(), duplicates = Set<String>()
        for row in table.rows {
            guard let key = text(row, keyIndex), knownKeys.contains(key) else { continue }
            if !seen.insert(key).inserted { duplicates.insert(key); result.removeValue(forKey: key); continue }
            let values = cells(row)
            guard values.indices.contains(valueIndex) else { continue }
            let value = values[valueIndex]
            if value["type"] as? String == "null" { result[key] = NSNull() }
            else if value["type"] as? String == "text", let decoded = value["text"] as? String { result[key] = decoded }
        }
        for key in duplicates { result.removeValue(forKey: key) }
        return result
    }

    private static func ambiguousKeys(_ table: Scan) -> [String] {
        guard table.columnNamesDecoded, let keyIndex = table.columns.firstIndex(of: "key") else { return [] }
        var seen = Set<String>(), duplicates = Set<String>()
        for row in table.rows {
            if let key = text(row, keyIndex), knownKeys.contains(key), !seen.insert(key).inserted { duplicates.insert(key) }
        }
        return duplicates.sorted()
    }

    private static func inspect(url: URL) -> (report: [String: Any], current: [String: Any], legacy: [String: Any], issues: [[String: Any]], hasReadableRows: Bool) {
        var db: OpaquePointer?
        // This URL is always under this capture's disposable analysis/ folder.
        // Apple SQLite cannot read a checkpointed WAL-mode main file without
        // sidecars through OPEN_READONLY. Permit coordination files on this
        // copy, keep the connection query-only, and never pass source/ here.
        let opened = sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX, nil)
        defer { sqlite3_close_v2(db) }
        var output: [String: Any] = ["open": ["status": opened == SQLITE_OK ? "opened" : "unavailable",
                                              "mode": "disposable-analysis-query-only"], "tables": []]
        var issues: [[String: Any]] = [], current: [String: Any] = [:], legacy: [String: Any] = [:]
        var currentAmbiguous: [String] = [], legacyAmbiguous: [String] = []
        guard opened == SQLITE_OK else {
            output["open"] = ["status": "unavailable", "error": sqliteError(db, code: opened)]
            output["quickCheck"] = ["status": "unavailable", "results": []]
            return (output, current, legacy, [issue("SQLITE_ANALYSIS_OPEN_FAILED")], false)
        }
        sqlite3_extended_result_codes(db, 1)
        sqlite3_busy_timeout(db, 250)
        // These only configure the isolated analysis connection. SQLite may
        // maintain coordination/recovery files on analysis/, never evidence.
        let queryOnly = scan(db, sql: "PRAGMA query_only=ON")
        guard queryOnly.status == "complete" else {
            output["queryOnly"] = queryOnly.json
            output["quickCheck"] = ["status": "unavailable", "results": []]
            return (output, current, legacy, [issue("SQLITE_ANALYSIS_QUERY_ONLY_FAILED")], false)
        }
        _ = scan(db, sql: "PRAGMA trusted_schema=OFF")
        let began = scan(db, sql: "BEGIN")
        guard began.status == "complete" else {
            output["transaction"] = began.json
            output["quickCheck"] = ["status": "unavailable", "results": []]
            return (output, current, legacy, [issue("SQLITE_ANALYSIS_TRANSACTION_FAILED")], false)
        }
        defer { _ = scan(db, sql: "ROLLBACK") }
        let version = scan(db, sql: "PRAGMA main.user_version")
        if let row = version.rows.first, let value = cells(row).first?["decimal"] as? String { output["userVersion"] = value }
        output["userVersionRead"] = version.json
        let encoding = scan(db, sql: "PRAGMA main.encoding")
        if let row = encoding.rows.first, let value = text(row, 0) { output["encoding"] = value }
        output["encodingRead"] = encoding.json
        let master = scan(db, sql: "SELECT type,name,tbl_name,rootpage,sql FROM main.sqlite_master ORDER BY type,name")
        output["master"] = master.json
        var tables: [[String: Any]] = [], allTablesRead = master.status == "complete", hasRows = !master.rows.isEmpty
        var tableNames = Set<String>()
        for row in master.rows {
            guard text(row, 0) == "table" else { continue }
            guard let name = text(row, 1) else {
                allTablesRead = false
                issues.append(issue("TABLE_NAME_UNDECODABLE"))
                continue
            }
            guard !name.hasPrefix("sqlite_") else { continue }
            tableNames.insert(name)
            // table_xinfo includes generated and virtual-table hidden columns;
            // row cells preserve column order rather than dictionary keys.
            let definitions = scan(db, sql: "PRAGMA main.table_xinfo(\(quote(name)))")
            let columnNames = definitions.rows.compactMap { text($0, 1) }
            let scanned: Scan
            if definitions.status == "complete", !columnNames.isEmpty, columnNames.count == definitions.rows.count {
                scanned = scan(db, sql: "SELECT \(columnNames.map(quote).joined(separator: ",")) FROM main.\(quote(name))")
            } else {
                var unavailable = Scan()
                unavailable.error = ["code": "COLUMN_DEFINITIONS_UNAVAILABLE"]
                scanned = unavailable
            }
            var table = scanned.json
            table["name"] = name
            table["columnDefinitions"] = definitions.json
            tables.append(table)
            hasRows = hasRows || !scanned.rows.isEmpty
            if scanned.status != "complete" || !scanned.columnNamesDecoded {
                allTablesRead = false
                issues.append(issue("TABLE_SCAN_INCOMPLETE", name: name))
            }
            if name == "kv" { current = project(scanned); currentAmbiguous = ambiguousKeys(scanned) }
            if name == "legacy" { legacy = project(scanned); legacyAmbiguous = ambiguousKeys(scanned) }
        }
        output["tables"] = tables
        output["tableScanStatus"] = allTablesRead ? "readable" : "partial"
        let missingTables = Set(["kv", "legacy", "meta", "commits"]).subtracting(tableNames).sorted()
        output["missingExpectedTables"] = missingTables
        output["expectedTablePresenceVerified"] = master.status == "complete"
        for name in missingTables { issues.append(issue("EXPECTED_TABLE_NOT_FOUND", name: name)) }
        output["currentProjection"] = ["keys": current.keys.sorted(), "ambiguousKeys": currentAmbiguous,
                                       "missingOrUnprojectableKeys": knownKeys.subtracting(current.keys).sorted(), "authoritative": false]
        output["legacyProjection"] = ["keys": legacy.keys.sorted(), "ambiguousKeys": legacyAmbiguous,
                                      "missingOrUnprojectableKeys": knownKeys.subtracting(legacy.keys).sorted(), "authoritative": false]
        let check = scan(db, sql: "PRAGMA main.quick_check")
        let results = check.rows.compactMap { text($0, 0) }
        var quick: [String: Any] = ["status": check.status == "complete" ? (results == ["ok"] ? "ok" : "failed") : "unavailable", "results": results]
        if let error = check.error { quick["error"] = error }
        output["quickCheck"] = quick
        if master.status != "complete" { issues.append(issue("SQLITE_MASTER_SCAN_INCOMPLETE")) }
        if quick["status"] as? String != "ok" { issues.append(issue("SQLITE_QUICK_CHECK_UNCONFIRMED")) }
        return (output, current, legacy, issues, hasRows)
    }
}
