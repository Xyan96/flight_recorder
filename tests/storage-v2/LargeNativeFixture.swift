import Foundation

// Synthetic data for a brand-new dedicated simulator only.
@main struct LargeNativeFixture {
    static func main() throws {
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let stroke = Array(repeating: [0.12345678901234567, 0.9876543210987654], count: 8192)
        let cell: [String: Any] = ["strokes": Array(repeating: stroke, count: 4), "canvasSize": [1200.0, 351.125]]
        let ink = Dictionary(uniqueKeysWithValues: (1...4).map { ("comm-note-\($0)", cell) })
        let state: [String: Any] = ["common": ["dateUtc": "2099-11-05", "flightNo": "9984"],
            "pages": (0..<5).map { ["comm-note-0": "FICTIONAL LARGE PAGE \($0)"] }, "currentPage": 0,
            "handwriting": ["version": 1, "pages": [ink]]]
        let text = String(data: try JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), encoding: .utf8)!
        guard text.utf8.count > 5 * 1024 * 1024 else { throw FlightStoreError.unavailable }
        var raw = Dictionary(uniqueKeysWithValues: FlightStore.keys.map { ($0, NSNull() as Any) })
        raw[FlightStore.keys[0]] = text; raw[FlightStore.keys[1]] = "[]"; raw[FlightStore.keys[2]] = "[]"
        let store = try FlightStore(url: directory.appendingPathComponent("store-v2.sqlite3"))
        _ = try store.open(legacy: raw)
        print("Created fictional large native fixture: \(text.utf8.count) UTF-8 bytes, 131072 vector points, five pages.")
    }
}
