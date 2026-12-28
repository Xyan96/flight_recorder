import Foundation
import Darwin
import CryptoKit
import Dispatch

enum TestFailure: Error { case failed(String) }
func require(_ value: Bool, _ label: String) throws { if !value { throw TestFailure.failed(label) } }
func requireStoreError(_ code: String, _ label: String, _ action: () throws -> Void) throws {
    do { try action(); throw TestFailure.failed("\(label): expected \(code)") }
    catch let error as FlightStoreError { try require(error.code == code, "\(label): got \(error.code), expected \(code)") }
}
func sqlString(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: "''") + "'" }
func encoded(_ value: Any) throws -> String { String(data: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .fragmentsAllowed]), encoding: .utf8)! }
func legacyFixture() throws -> [String: Any] {
    let state: [String: Any] = ["common": ["dateUtc": "2099-11-05", "flightNo": "9981", "captain": "FICTIONAL 示例"], "pages": (0..<5).map { ["comm-note-1": "FICTIONAL PAGE \($0)", "unknown": ["keep": $0]] as [String: Any] }, "currentPage": 0,
                                "handwriting": ["version": 1, "pages": [["comm-note-0": ["strokes": [[[0.1,0.2],[0.3,0.4]]], "canvasSize": [1200.0,351.125]]]]], "unknown": ["precise": 0.30000000000000004, "keep": [true,NSNull(),"保留"]]]
    let records: [[String: Any]] = (0..<45).map { ["id": $0 < 2 ? "duplicate-legacy-id" : "fictional-\($0)", "meta": ["dateUtc": "2099-10-01", "flightNo": "CA9900", "recoveredDraft": $0 == 1], "state": state, "extra": ["index": $0]] }
    var raw: [String: Any] = [FlightStore.keys[0]: try encoded(state), FlightStore.keys[1]: try encoded(records), FlightStore.keys[2]: "[]", FlightStore.keys[3]: NSNull(), FlightStore.keys[4]: NSNull(), FlightStore.keys[5]: "dark"]
    raw[FlightStore.keys[6]] = try encoded(["version": 1, "storage": raw])
    return raw
}
func equalRaw(_ a: [String: Any], _ b: [String: Any]) -> Bool {
    FlightStore.keys.allSatisfy { key in
        if a[key] is NSNull && b[key] is NSNull { return true }
        guard let x=a[key] as? String, let y=b[key] as? String else { return false }
        return Data(x.utf8)==Data(y.utf8)
    }
}
func changed(_ raw: [String: Any], large: Bool = false) throws -> [String: Any] {
    var state = try JSONSerialization.jsonObject(with: Data((raw[FlightStore.keys[0]] as! String).utf8)) as! [String: Any]
    state["unknownNew"] = large ? String(repeating: "x", count: 6*1024*1024)+"虚构" : "FICTIONAL NEW DRAFT"
    let value=try encoded(state)
    return [FlightStore.keys[0]: value, FlightStore.keys[1]: try encoded([["id":"fictional-new", "meta":[:], "state":state]])]
}


// These gates control only thread scheduling. SQLite executes the real BEGIN,
// migration and commit paths without a mocked backend or timing sleeps.
final class NativeBeginGate {
    let reached = DispatchSemaphore(value: 0)
    let allowed = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var expired = false
    func pause() {
        reached.signal()
        if allowed.wait(timeout: .now() + 10) == .timedOut { lock.lock(); expired = true; lock.unlock() }
    }
    func didExpire() -> Bool { lock.lock(); defer { lock.unlock() }; return expired }
}
final class NativeConcurrentOutcome {
    private let lock = NSLock()
    private var errors: [String] = []
    func record(_ error: Error) { lock.lock(); errors.append(String(describing: error)); lock.unlock() }
    func check() throws { lock.lock(); defer { lock.unlock() }; try require(errors.isEmpty, "concurrent operation failed: \(errors)") }
}

@main struct NativeStoreTests {
    static func main() throws {
        if CommandLine.arguments.count>1 && CommandLine.arguments[1]=="--crash" {
            let path=URL(fileURLWithPath:CommandLine.arguments[2]), target=CommandLine.arguments[3], raw=try legacyFixture()
            let store=try FlightStore(url:path)
            if target.hasPrefix("migration") { store.fault={ if $0==target { _exit(77) } }; _=try store.open(legacy:raw) }
            else { _=try store.open(legacy:raw); store.fault={ if $0==target { _exit(77) } }; _=try store.commit(token:"crash-token",baseRevision:0,changes:try changed(raw)) }
            throw TestFailure.failed("fault point not reached")
        }
        let output=URL(fileURLWithPath:CommandLine.arguments.count>1 ? CommandLine.arguments[1] : "build/native-store-results.json")
        var results:[[String:Any]]=[]
        func test(_ name:String,_ action:(URL)throws->Void) throws {
            let dir=FileManager.default.temporaryDirectory.appendingPathComponent("FlightStore-Fictional-\(UUID().uuidString)",isDirectory:true)
            try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:false)
            defer { try? FileManager.default.removeItem(at:dir) }
            do { try action(dir.appendingPathComponent("store.sqlite3"));results.append(["name":name,"passed":true]);print("PASS \(name)") }
            catch { results.append(["name":name,"passed":false,"error":"\(error)"]);print("FAIL \(name)") }
        }
        try test("native migration retains seven raw keys and duplicate record IDs") { url in
            let raw=try legacyFixture(),store=try FlightStore(url:url),opened=try store.open(legacy:raw)
            try require(equalRaw(opened["values"] as! [String:Any],raw),"raw values")
            try require(equalRaw(try store.testLegacy(),raw),"legacy copy")
            let records=try JSONSerialization.jsonObject(with:Data(((opened["values"] as! [String:Any])[FlightStore.keys[1]] as! String).utf8))
            try require((records as? [Any])?.count==45,"45 records")
        }
        try test("native payload larger than 6 MiB commits and reopens") { url in
            let raw=try legacyFixture(),changes=try changed(raw,large:true)
            do { let s=try FlightStore(url:url);_=try s.open(legacy:raw);let r=try s.commit(token:"large",baseRevision:0,changes:changes);try require(r["committed"] as? Bool==true,"commit receipt") }
            let reopened=try FlightStore(url:url),state=try reopened.open(legacy:[:]),values=state["values"] as! [String:Any]
            for key in changes.keys { try require(Data((values[key] as! String).utf8)==Data((changes[key] as! String).utf8),"exact large value") }
            try require(equalRaw(try reopened.testLegacy(),raw),"legacy unchanged")
        }
        try test("native failed multi-key commit rolls back every value") { url in
            let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw)
            s.fault={ if $0=="commit-key" { throw FlightStoreError.unavailable } }
            try requireStoreError("STORE_WRITE_FAILED", "injected multi-key failure") { _=try s.commit(token:"fail",baseRevision:0,changes:try changed(raw)) }
            s.fault=nil
            try require(equalRaw((try s.open(legacy:[:]))["values"] as! [String:Any],raw),"all values rolled back")
            try require((try s.status(token:"fail"))["committed"] as? Bool==false,"no receipt")
        }
        try test("native missing reply recovers receipt and retry is idempotent") { url in
            let raw=try legacyFixture(),c=try changed(raw),s=try FlightStore(url:url);_=try s.open(legacy:raw)
            s.fault={ if $0=="commit-after-commit" { throw FlightStoreError.unavailable } }
            try requireStoreError("STORE_WRITE_FAILED", "lost reply") { _=try s.commit(token:"reply-lost",baseRevision:0,changes:c) }
            s.fault=nil
            let receipt=try s.status(token:"reply-lost")
            try require(receipt["committed"] as? Bool==true && receipt["revision"] as? Int==1,"committed status")
            try require((try s.commit(token:"reply-lost",baseRevision:0,changes:c))["revision"] as? Int==1,"retry returns original receipt")
            var conflict=c;conflict[FlightStore.keys[5]]="light"
            try requireStoreError("STORE_TOKEN_CONFLICT", "same token with changed payload") { _=try s.commit(token:"reply-lost",baseRevision:0,changes:conflict) }
            try requireStoreError("STORE_TOKEN_CONFLICT", "same token with changed base revision") { _=try s.commit(token:"reply-lost",baseRevision:1,changes:c) }
            try requireStoreError("STORE_REVISION_CONFLICT", "stale revision") { _=try s.commit(token:"other",baseRevision:0,changes:c) }
            try require((try s.status(token:"other"))["committed"] as? Bool==false,"stale request has no receipt")
            let reopened=try FlightStore(url:url).open(legacy:[:],allowMigration:false)
            let expected=raw.merging(c) { _,new in new }
            try require(reopened["revision"] as? Int==1,"retry does not advance actual database revision")
            try require(equalRaw(reopened["values"] as! [String:Any],expected),"retry retains exact committed values")
            try require(equalRaw(reopened["legacy"] as! [String:Any],raw),"retry preserves original legacy copy")
        }
        try test("native full database preserves last good draft and archive") { url in
            let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw);try s.testExecute("PRAGMA max_page_count=1")
            try requireStoreError("STORE_WRITE_FAILED", "SQLite full") { _=try s.commit(token:"full",baseRevision:0,changes:try changed(raw,large:true)) }
            try require(equalRaw((try s.open(legacy:[:]))["values"] as! [String:Any],raw),"full rollback")
        }
        try test("native unreadable or malformed legacy data cannot activate empty store") { url in
            let s=try FlightStore(url:url),raw=try legacyFixture()
            try requireStoreError("STORE_LEGACY_UNREADABLE", "unreadable legacy") { _=try s.open(legacy:[:],allowMigration:false) }
            var bad=raw;bad[FlightStore.keys[1]]="broken JSON"
            try requireStoreError("STORE_INVALID_LEGACY", "malformed legacy archive") { _=try s.open(legacy:bad) }
            try require(equalRaw((try s.open(legacy:raw))["values"] as! [String:Any],raw),"valid retry")
        }
        try test("native active store survives WebKit legacy key eviction") { url in
            let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw)
            let reopened=try s.open(legacy:[:],allowMigration:false)
            try require(equalRaw(reopened["values"] as! [String:Any],raw),"active data")
            try require(equalRaw(reopened["legacy"] as! [String:Any],raw),"legacy recovery data")
        }
        try test("native embedded NUL and Unicode remain byte exact") { url in
            let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw)
            let value="FICTIONAL\0e\u{301}示例"
            _=try s.commit(token:"nul",baseRevision:0,changes:[FlightStore.keys[5]:value])
            let actual=(try s.open(legacy:[:]))["values"] as! [String:Any]
            try require(Data((actual[FlightStore.keys[5]] as! String).utf8)==Data(value.utf8),"NUL/Unicode exact")
        }
        for table in ["kv", "legacy"] {
            try test("native missing \(table) row blocks open and an already opened store commit") { url in
                let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw)
                try s.testExecute("DELETE FROM \(table) WHERE key='flight-log-pwa-v1'")
                try requireStoreError("STORE_INVALID_DATABASE", "missing \(table) row open") { _=try s.open(legacy:raw) }
                try requireStoreError("STORE_INVALID_DATABASE", "missing \(table) row commit") { _=try s.commit(token:"damaged",baseRevision:0,changes:[FlightStore.keys[5]:"light"]) }
                try require((try s.status(token:"damaged"))["committed"] as? Bool==false,"damaged store has no receipt")
                // Repair only the injected damage, then inspect every value and
                // revision to prove the rejected commit changed nothing else.
                try s.testExecute("INSERT INTO \(table)(key,value) VALUES ('flight-log-pwa-v1',\(sqlString(raw[FlightStore.keys[0]] as! String)))")
                let reopened=try s.open(legacy:[:],allowMigration:false)
                try require(reopened["revision"] as? Int==0,"rejected damaged commit leaves revision unchanged")
                try require(equalRaw(reopened["values"] as! [String:Any],raw),"rejected damaged commit leaves current values unchanged")
                try require(equalRaw(reopened["legacy"] as! [String:Any],raw),"rejected damaged commit leaves legacy unchanged")
            }
            try test("native substituted \(table) key cannot pass the seven row check") { url in
                let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw)
                try s.testExecute("UPDATE \(table) SET key='FICTIONAL-UNKNOWN-KEY' WHERE key='flight-log-pwa-v1'")
                try requireStoreError("STORE_INVALID_DATABASE", "substituted \(table) key open") { _=try FlightStore(url:url).open(legacy:raw,allowMigration:false) }
                try requireStoreError("STORE_INVALID_DATABASE", "substituted \(table) key commit") { _=try s.commit(token:"substituted",baseRevision:0,changes:[FlightStore.keys[5]:"light"]) }
                try require((try s.status(token:"substituted"))["committed"] as? Bool==false,"substituted key has no receipt")
                try s.testExecute("UPDATE \(table) SET key='flight-log-pwa-v1' WHERE key='FICTIONAL-UNKNOWN-KEY'")
                let reopened=try s.open(legacy:[:],allowMigration:false)
                try require(reopened["revision"] as? Int==0,"substituted key rejection leaves revision unchanged")
                try require(equalRaw(reopened["values"] as! [String:Any],raw),"substituted key rejection preserves all current values")
                try require(equalRaw(reopened["legacy"] as! [String:Any],raw),"substituted key rejection preserves all legacy values")
            }
        }
        try test("native malformed legacy recovery copy blocks commit without changing current values") { url in
            let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw)
            try s.testExecute("UPDATE legacy SET value='FICTIONAL broken JSON' WHERE key='flight-log-pwa-v1'")
            try requireStoreError("STORE_INVALID_LEGACY", "malformed legacy commit") { _=try s.commit(token:"bad-legacy",baseRevision:0,changes:[FlightStore.keys[5]:"light"]) }
            try require((try s.status(token:"bad-legacy"))["committed"] as? Bool==false,"malformed legacy has no receipt")
            try s.testExecute("UPDATE legacy SET value=\(sqlString(raw[FlightStore.keys[0]] as! String)) WHERE key='flight-log-pwa-v1'")
            let reopened=try s.open(legacy:[:],allowMigration:false)
            try require(reopened["revision"] as? Int==0,"malformed legacy rejection leaves revision unchanged")
            try require(equalRaw(reopened["values"] as! [String:Any],raw),"malformed legacy rejection preserves current values")
            try require(equalRaw(reopened["legacy"] as! [String:Any],raw),"malformed legacy rejection preserves recovery copy")
        }
        for marker in ["active", "schema"] {
            try test("native damaged \(marker) marker blocks an already opened store commit") { url in
                let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw)
                try s.testExecute(marker=="active" ? "UPDATE meta SET value='99' WHERE key='active'" : "PRAGMA user_version=0")
                try requireStoreError("STORE_INVALID_DATABASE", "damaged \(marker) commit") { _=try s.commit(token:"bad-marker",baseRevision:0,changes:[FlightStore.keys[5]:"light"]) }
                try require((try s.status(token:"bad-marker"))["committed"] as? Bool==false,"damaged marker has no receipt")
                try s.testExecute(marker=="active" ? "UPDATE meta SET value='2' WHERE key='active'" : "PRAGMA user_version=2")
                let reopened=try s.open(legacy:[:],allowMigration:false)
                try require(reopened["revision"] as? Int==0,"marker rejection leaves revision unchanged")
                try require(equalRaw(reopened["values"] as! [String:Any],raw),"marker rejection preserves current values")
                try require(equalRaw(reopened["legacy"] as! [String:Any],raw),"marker rejection preserves recovery copy")
            }
        }
        try test("native unknown or missing activation cannot overwrite existing rows") { url in
            let raw=try legacyFixture(),s=try FlightStore(url:url);_=try s.open(legacy:raw)
            try s.testExecute("UPDATE meta SET value='99' WHERE key='active'")
            try requireStoreError("STORE_UNSUPPORTED", "unknown activation") { _=try s.open(legacy:[:]) }
            try s.testExecute("DELETE FROM meta WHERE key='active'")
            try requireStoreError("STORE_UNSUPPORTED", "missing activation") { _=try s.open(legacy:[:]) }
            try require(equalRaw(try s.testLegacy(),raw),"legacy unchanged")
            try s.testExecute("INSERT INTO meta VALUES ('active','2')")
            try s.testExecute("PRAGMA user_version=0")
            try requireStoreError("STORE_INVALID_DATABASE", "schema marker mismatch") { _=try s.open(legacy:[:]) }
        }
        try test("native concurrent first open cannot replace a committed snapshot with stale legacy") { url in
            let raw=try legacyFixture(),changes=try changed(raw),expected=raw.merging(changes) { _,new in new }
            var stale=raw;stale[FlightStore.keys[0]]=try encoded(["fields":["FICTIONAL":"STALE LEGACY"]]);stale[FlightStore.keys[1]]="[]";stale[FlightStore.keys[5]]="light"
            let first=try FlightStore(url:url),second=try FlightStore(url:url)
            let migrationReached=DispatchSemaphore(value:0),allowFirst=DispatchSemaphore(value:0),firstDone=DispatchSemaphore(value:0)
            let gate=NativeBeginGate(),outcome=NativeConcurrentOutcome(),workers=DispatchGroup()
            first.fault={ point in
                if point=="migration-before-activation" {
                    migrationReached.signal()
                    try require(allowFirst.wait(timeout:.now()+10) == .success,"first migration gate timed out")
                }
            }
            second.testTrace({ _,context,_,sql in
                if let context=context,let sql=sql,String(cString:sql.assumingMemoryBound(to:CChar.self))=="BEGIN IMMEDIATE" {
                    Unmanaged<NativeBeginGate>.fromOpaque(context).takeUnretainedValue().pause()
                }
                return 0
            },context:Unmanaged.passUnretained(gate).toOpaque())
            defer {
                allowFirst.signal();gate.allowed.signal()
                _=workers.wait(timeout:.now()+10)
                second.testTrace(nil,context:nil)
            }
            workers.enter()
            DispatchQueue.global().async {
                defer { firstDone.signal();workers.leave() }
                do {
                    _=try first.open(legacy:raw)
                    let receipt=try first.commit(token:"concurrent-first",baseRevision:0,changes:changes)
                    try require(receipt["revision"] as? Int==1 && receipt["committed"] as? Bool==true,"first instance commit receipt")
                } catch { outcome.record(error) }
            }
            try require(migrationReached.wait(timeout:.now()+10) == .success,"first instance reached migration")
            workers.enter()
            DispatchQueue.global().async {
                defer { workers.leave() }
                do { _=try second.open(legacy:stale) } catch { outcome.record(error) }
            }
            // On the old implementation this BEGIN happens after stale reads;
            // on the fixed implementation it precedes the activation decision.
            try require(gate.reached.wait(timeout:.now()+10) == .success,"second instance reached BEGIN")
            allowFirst.signal()
            try require(firstDone.wait(timeout:.now()+10) == .success,"first instance finished its commit")
            try outcome.check()
            gate.allowed.signal()
            try require(workers.wait(timeout:.now()+10) == .success,"both instances finished")
            try outcome.check()
            try require(!gate.didExpire(),"second BEGIN gate did not expire")
            second.testTrace(nil,context:nil)
            let final=try second.open(legacy:[:],allowMigration:false)
            try require(final["revision"] as? Int==1,"concurrent open cannot reset actual database revision")
            try require(equalRaw(final["values"] as! [String:Any],expected),"concurrent open preserves committed draft and archive")
            try require(equalRaw(final["legacy"] as! [String:Any],raw),"concurrent open preserves original migration copy")
            let receipt=try second.status(token:"concurrent-first")
            try require(receipt["committed"] as? Bool==true && receipt["revision"] as? Int==1,"first commit receipt matches retained database revision")
        }
        for point in ["migration-before-activation","commit-before-activation","commit-after-commit"] {
            try test("native process interruption at \(point)") { url in
                let process=Process();process.executableURL=URL(fileURLWithPath:CommandLine.arguments[0]);process.arguments=["--crash",url.path,point];process.standardOutput=FileHandle.nullDevice;process.standardError=FileHandle.nullDevice
                try process.run();process.waitUntilExit();try require(process.terminationStatus==77,"fault reached")
                let raw=try legacyFixture(),s=try FlightStore(url:url),state=try s.open(legacy:raw)
                if point=="commit-after-commit" {
                    let changes=try changed(raw),expected=raw.merging(changes) { _,new in new }
                    try require(state["revision"] as? Int==1,"committed after restart")
                    let receipt=try s.status(token:"crash-token")
                    try require(receipt["committed"] as? Bool==true && receipt["revision"] as? Int==1,"receipt after restart")
                    try require(equalRaw(state["values"] as! [String:Any],expected),"complete new draft and archive retained after committed process exit")
                    _=try s.commit(token:"crash-token",baseRevision:0,changes:changes)
                    let retried=try s.open(legacy:[:],allowMigration:false)
                    try require(retried["revision"] as? Int==1,"restart retry does not advance actual database revision")
                    try require(equalRaw(retried["values"] as! [String:Any],expected),"restart retry retains exact committed values")
                    try require(equalRaw(retried["legacy"] as! [String:Any],raw),"restart retry preserves original recovery copy")
                }
                else {
                    try require(state["revision"] as? Int==0,"rollback after restart")
                    try require(equalRaw(state["values"] as! [String:Any],raw),"old state retained")
                    try require((try s.status(token:"crash-token"))["committed"] as? Bool==false,"rolled back process leaves no commit receipt")
                }
                try require(equalRaw(state["legacy"] as! [String:Any],raw),"original recovery copy retained after process exit")
            }
        }
        try FileManager.default.createDirectory(at:output.deletingLastPathComponent(),withIntermediateDirectories:true)
        let report:[String:Any]=["passed":results.filter{$0["passed"] as? Bool==true}.count,"total":results.count,"tests":results,"engine":"Same FlightStore.swift compiled with system SQLite on macOS; fictional fixtures only","deviceOperations":false,"testFaultAPIAvailableInRelease":false]
        try JSONSerialization.data(withJSONObject:report,options:[.prettyPrinted,.sortedKeys]).write(to:output)
        if results.contains(where:{$0["passed"] as? Bool != true}) { exit(1) }
    }
}
