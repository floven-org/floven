import Foundation

final class Clock: @unchecked Sendable {
    private var time = Date(timeIntervalSince1970: 1797552000)
    private let lock = NSLock()
    func now() -> Date {
        lock.lock()
        defer { lock.unlock() }
        return time
    }
    func advance(_ seconds: TimeInterval) {
        lock.lock()
        defer { lock.unlock() }
        time = time.addingTimeInterval(seconds)
    }
}

final class Diagnostics: @unchecked Sendable {
    private let lock = NSLock()
    private var expired = 0
    private var rejected = 0
    func observe(_ diagnostic: QueueDiagnostic) {
        lock.lock()
        defer { lock.unlock() }
        switch diagnostic {
        case .expired(let count): expired += count
        case .rejected: rejected += 1
        }
    }
    func verify(expired: Int, rejected: Int) {
        lock.lock()
        defer { lock.unlock() }
        precondition(self.expired == expired && self.rejected == rejected)
    }
}

actor DeliveryProbe {
    private(set) var bodies: [Data] = []
    private var started: CheckedContinuation<Void, Never>?
    private var blocked: CheckedContinuation<Void, Never>?

    func send(_ channel: String, _ body: Data) async throws -> Delivery {
        precondition(channel == "search")
        bodies.append(body)
        switch bodies.count {
        case 1:
            await withCheckedContinuation { continuation in
                blocked = continuation
                started?.resume()
                started = nil
            }
            throw RetryAfter("12")
        case 2: return .retry
        case 3: throw Lost.response
        case 4: return .accepted
        case 5: return .rejected
        default: return .accepted
        }
    }

    func waitForTransport() async {
        if blocked == nil { await withCheckedContinuation { started = $0 } }
    }

    func release() {
        blocked?.resume()
        blocked = nil
    }
}

enum Lost: Error { case response }

@main struct SwiftDeliveryCheck {
    static func main() async throws {
        let args = CommandLine.arguments
        let phase = args[1]
        let directory = URL(fileURLWithPath: args[2])
        let queue = DiskEventQueue(file: directory.appendingPathComponent("queue.json"))
        let staging = queue.file.appendingPathExtension("pending")
        let clock = Clock()
        let time = clock.now()
        let vectors = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: args[3]))) as! [String: Any]
        let previous = try JSONSerialization.data(withJSONObject: vectors["previous"]!, options: [.prettyPrinted, .sortedKeys])
        let event = try SearchEvents.completed(_identity: EventIdentity(id: "queued-event", occurredAt: time), hasResults: false, count: 0)
        let third = try SearchEvents.completed(_identity: EventIdentity(id: "after-reject", occurredAt: time), hasResults: true, count: 1)

        let expected = directory.appendingPathComponent("expected.json")
        if phase == "seed" {
            // Version 0 is stored by the application's 0.1 queue before updating the client.
            try queue.save([QueueItem(channel: "search", body: previous, queuedAt: time)])
            let client = try EventClient(queue: queue, now: { clock.now() }) { _, _ in throw Lost.response }
            for entry in [event, third] {
                guard case .queued = try await client.track(entry) else { preconditionFailure("Missing enqueue acknowledgement") }
            }
            try JSONEncoder().encode([previous, event.body, third.body]).write(to: expected)
            try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: false)
            do {
                _ = try await client.track(event)
                preconditionFailure("Acknowledged a failed write")
            } catch is CocoaError {}
            try FileManager.default.removeItem(at: staging)
            try Data("{\"partial\":".utf8).write(to: staging)
            print("Swift seed PASS")
            return
        }

        if phase == "revoked" {
            let client = try EventClient(queue: queue) { _, _ in preconditionFailure("Sent revoked data") }
            guard case .denied = try await client.track(event) else { preconditionFailure("Tracked revoked data") }
            do {
                try await client.setConsent(true)
                preconditionFailure("Granted consent while cleanup failed")
            } catch is CocoaError {}
            try FileManager.default.removeItem(at: staging)
            try await client.setConsent(true)
            precondition(try! queue.load().isEmpty)
            precondition(try! !queue.hasPendingErase())
            print("Swift revoked restart PASS")
            return
        }

        let stored = try queue.load()
        let expectedBodies = try JSONDecoder().decode([Data].self, from: Data(contentsOf: expected))
        precondition(stored.map(\.body) == expectedBodies)
        precondition(stored.count == 3 && stored[0].body == previous && stored.allSatisfy { $0.queuedAt == time })
        let diagnostics = Diagnostics()
        let probe = DeliveryProbe()
        let policy = try RetryPolicy(random: { 0 })
        let client = try EventClient(queue: queue, now: { clock.now() }, retryPolicy: policy,
                                     onDiagnostic: { diagnostics.observe($0) }) { channel, body in
            try await probe.send(channel, body)
        }
        let active = Task { try await client.flush() }
        await probe.waitForTransport()
        guard try await client.flush() == 0 else { preconditionFailure("Parallel flush") }
        await probe.release()
        guard try await active.value == 0, await client.retryAt == time.addingTimeInterval(12) else {
            preconditionFailure("Retry-After was not respected")
        }
        clock.advance(11)
        guard try await client.flush() == 0, await probe.bodies.count == 1 else { preconditionFailure("Network bypassed pause") }
        clock.advance(1)
        guard try await client.flush() == 0, await client.retryAt == time.addingTimeInterval(17) else {
            preconditionFailure("Expected five seconds of equal-jitter delay on the second attempt")
        }
        clock.advance(5)
        guard try await client.flush() == 0, await client.retryAt == time.addingTimeInterval(27) else {
            preconditionFailure("Lost response backoff")
        }
        clock.advance(10)
        guard try await client.flush() == 2, await client.retryAt == nil else { preconditionFailure("Did not drain after retry") }
        precondition(try! queue.load().isEmpty)
        let bodies = await probe.bodies
        precondition(bodies == [stored[0].body, stored[0].body, stored[0].body, stored[0].body, stored[1].body, stored[2].body])

        for _ in 0..<100 {
            guard case .queued = try await client.track(event) else { preconditionFailure("Queue filled before 100") }
        }
        guard case .full = try await client.track(event) else { preconditionFailure("Expected full") }
        clock.advance(86_400)
        guard case .queued = try await client.track(event) else { preconditionFailure("TTL did not free capacity") }
        diagnostics.verify(expired: 100, rejected: 1)

        let malformed = DiskEventQueue(file: directory.appendingPathComponent("malformed.json"))
        try Data("invalid JSON".utf8).write(to: malformed.file)
        do {
            _ = try malformed.load()
            preconditionFailure("Corruption was treated as an empty queue")
        } catch is DecodingError {}

        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: false)
        do {
            try await client.setConsent(false)
            preconditionFailure("Acknowledged a failed revocation purge")
        } catch is CocoaError {}
        precondition(try! queue.hasPendingErase())
        precondition(try! queue.load().count == 1)
        print("Swift delivery PASS")
    }
}
