import Foundation

final class Queue: EventQueue, @unchecked Sendable {
    var items: [QueueItem]
    init(_ items: [QueueItem]) { self.items = items }
    func load() -> [QueueItem] { items }
    func save(_ items: [QueueItem]) { self.items = items }
}

actor Sink {
    private(set) var sent: [Data] = []
    func deliver(_ channel: String, _ body: Data) -> Delivery {
        precondition(channel == "search")
        sent.append(body)
        return .accepted
    }
}

@main struct Check {
    static func main() async throws {
        let vectors = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: [String: Any]]
        let expected = try JSONSerialization.data(withJSONObject: vectors["current"]!, options: [.sortedKeys])
        let previous = try JSONSerialization.data(withJSONObject: vectors["previous"]!, options: [.prettyPrinted])
        let time = Date(timeIntervalSince1970: 1797552000)
        let identity = EventIdentity(id: "example-1", occurredAt: time)
        for (fraction, expectedMs) in [(0.0, "000"), (0.834, "834"), (0.834999, "834"), (0.834123456, "834")] {
            let sample = EventIdentity(id: "time", occurredAt: time.addingTimeInterval(fraction))
            let expectedTime = "2026-12-18T00:00:00." + expectedMs + "Z"
            let wire = try sample.wireTimestamp()
            precondition(wire == expectedTime)
            for _ in 0..<2 {
                let encoded = try SearchEvents.completed(_identity: sample, hasResults: false, count: 0)
                let object = try JSONSerialization.jsonObject(with: encoded.body) as! [String: Any]
                precondition(object["occurredAt"] as? String == expectedTime)
            }
        }
        let arrays = try SearchEvents.indexed(_identity: identity, tags: ["red", "blue"], ranks: [1, 10], sources: [.value1Manual], flags: [false, true])
        let arrayBody = try JSONSerialization.jsonObject(with: arrays.body)
        let expectedArrays = try JSONSerialization.data(withJSONObject: vectors["arrays"]!, options: [.sortedKeys])
        precondition(try! JSONSerialization.data(withJSONObject: arrayBody, options: [.sortedKeys]) == expectedArrays)
        for tags in [["a", "b", "c"], ["A"]] {
            do {
                _ = try SearchEvents.indexed(_identity: identity, tags: tags, ranks: [], sources: [])
                preconditionFailure("Invalid tags accepted")
            } catch EventEncodingError.invalidProperties {}
        }
        let current = try SearchEvents.completed(_identity: identity, hasResults: false, count: 0)
        let decoded = try JSONSerialization.jsonObject(with: current.body)
        precondition(try! JSONSerialization.data(withJSONObject: decoded, options: [.sortedKeys]) == expected)
        do {
            _ = try SearchEvents.completed(_identity: identity, hasResults: false, count: 0, bucket: "A")
            preconditionFailure("Invalid token accepted")
        } catch EventEncodingError.invalidProperties {}
        let queue = Queue([QueueItem(channel: "search", body: previous, queuedAt: time)])
        let sink = Sink()
        let client = try EventClient(queue: queue, now: { time }) { channel, body in
            await sink.deliver(channel, body)
        }
        _ = try await client.track(current)
        let count = try await client.flush()
        precondition(count == 2)
        let sent = await sink.sent
        precondition(sent == [previous, current.body])
        _ = try await client.track(current)
        try await client.setConsent(false)
        let denied = try await client.track(current)
        guard case .denied = denied else { preconditionFailure("Tracked without consent") }
        let afterRevocation = try await client.flush()
        precondition(afterRevocation == 0)
        let before = UInt64(Date().timeIntervalSince1970 * 1000)
        let identities = [
            EventIdentity(strategy: .v4), EventIdentity(strategy: .v7),
            EventIdentity(id: "app_swift-1"),
        ]
        let after = UInt64(Date().timeIntervalSince1970 * 1000)
        for (identity, version) in zip(identities, [4, 7]) {
            let bytes = UUID(uuidString: identity.id)!.uuid
            precondition(bytes.6 >> 4 == version && bytes.8 >> 6 == 2)
        }
        let prefix = identities[1].id.replacingOccurrences(of: "-", with: "").prefix(12)
        precondition((before...after).contains(UInt64(prefix, radix: 16)!))
        precondition(identities[2].id == "app_swift-1")
        let mixed = try identities.map { try SearchEvents.completed(_identity: $0, hasResults: false, count: 0) }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let pending = DiskEventQueue(file: file)
        let timedOut = try EventClient(queue: pending) { _, _ in throw URLError(.timedOut) }
        for (identity, encoded) in zip(identities, mixed) {
            let object = try JSONSerialization.jsonObject(with: encoded.body) as! [String: Any]
            precondition(object["id"] as? String == identity.id)
            _ = try await timedOut.track(encoded)
        }
        let accepted = try await timedOut.flush()
        precondition(accepted == 0)
        let restored = DiskEventQueue(file: file)
        let replay = Sink()
        let fresh = try EventClient(queue: restored) { channel, body in await replay.deliver(channel, body) }
        let written = try await fresh.flush()
        let bodies = await replay.sent
        precondition(written == 3 && bodies == mixed.map { $0.body })
        if CommandLine.arguments.count > 2 {
            let payload = try bodies.map { try JSONSerialization.jsonObject(with: $0) }
            try JSONSerialization.data(withJSONObject: payload).write(to: URL(fileURLWithPath: CommandLine.arguments[2]))
        }
        print("Swift vectors passed")
    }
}
