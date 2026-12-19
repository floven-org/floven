/** Embedded Swift client runtime template emitted by `generateClients`. */
export const swiftRuntime = String.raw`import Foundation

public struct EventIdentity: Sendable {
    public let id: String
    public let occurredAt: Date

    public init(id: String = UUID().uuidString.lowercased(), occurredAt: Date = Date()) {
        self.id = id
        self.occurredAt = occurredAt
    }
}

public enum EventEncodingError: Error {
    case invalidIdentity
    case invalidProperties
    case invalidQueueLimits
}

enum WireValue: Encodable {
    case boolean(Bool)
    case integer(Int)
    case text(String)
    case array([WireValue])

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .boolean(let value): try container.encode(value)
        case .integer(let value): try container.encode(value)
        case .text(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        }
    }
}

public struct EncodedEvent: Sendable {
    public let channel: String
    public let body: Data

    static func create(channel: String, event: String, identity: EventIdentity, properties: [String: WireValue], version: Int) throws -> Self {
        struct Envelope: Encodable {
            let id: String
            let event: String
            let occurredAt: String
            let properties: [String: WireValue]
            let version: Int
        }

        let seconds = identity.occurredAt.timeIntervalSince1970
        guard isToken(identity.id, "^[A-Za-z0-9_-]{1,128}$"), seconds.isFinite, seconds >= -62135596800, seconds < 253402300799.9995 else {
            throw EventEncodingError.invalidIdentity
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let envelope = Envelope(id: identity.id, event: event, occurredAt: formatter.string(from: identity.occurredAt), properties: properties, version: version)
        return try Self(channel: channel, body: JSONEncoder().encode(envelope))
    }
}

func isToken(_ value: String, _ pattern: String) -> Bool {
    guard let regex = try? NSRegularExpression(pattern: "^(?:" + pattern + ")$") else { return false }
    let range = NSRange(value.startIndex..., in: value)
    return regex.firstMatch(in: value, range: range)?.range == range
}

public struct QueueItem: Codable, Equatable, Sendable {
    public let channel: String
    public let body: Data
    public let queuedAt: Date

    public init(channel: String, body: Data, queuedAt: Date) {
        self.channel = channel
        self.body = body
        self.queuedAt = queuedAt
    }
}

public protocol EventQueue: Sendable {
    func load() throws -> [QueueItem]
    func save(_ items: [QueueItem]) throws
}

public enum Delivery: Sendable { case accepted, retry, rejected }
public enum Tracking: Sendable { case sent(Delivery), queued, full, denied }

public actor EventClient {
    public typealias Transport = @Sendable (String, Data) async throws -> Delivery

    private let send: Transport
    private let queue: (any EventQueue)?
    private let maxItems: Int
    private let maxAge: TimeInterval
    private let now: @Sendable () -> Date
    private var allowed: Bool
    private var consentRevision = 0
    private var needsErase: Bool
    private var flushing = false

    public init(queue: (any EventQueue)? = nil, consent: Bool = true, maxItems: Int = 100,
                maxAge: TimeInterval = 86_400, now: @escaping @Sendable () -> Date = { Date() },
                send: @escaping Transport) throws {
        guard maxItems > 0, maxAge.isFinite, maxAge > 0 else { throw EventEncodingError.invalidQueueLimits }
        self.send = send
        self.queue = queue
        self.allowed = consent
        self.needsErase = !consent
        self.maxItems = maxItems
        self.maxAge = maxAge
        self.now = now
    }

    public func setConsent(_ allowed: Bool) throws {
        consentRevision += 1
        if !allowed {
            self.allowed = false
            needsErase = true
        }
        try erase()
        self.allowed = allowed
    }

    public func track(_ event: EncodedEvent) async throws -> Tracking {
        guard allowed else { return .denied }
        guard let queue else { return .sent(await deliver(event.channel, event.body)) }
        let time = now()
        var items = live(try queue.load(), at: time)
        guard items.count < maxItems else {
            try queue.save(items)
            return .full
        }
        items.append(QueueItem(channel: event.channel, body: event.body, queuedAt: time))
        try queue.save(items)
        return .queued
    }

    @discardableResult public func flush() async throws -> Int {
        guard allowed else { try erase(); return 0 }
        guard let queue, !flushing else { return 0 }
        flushing = true
        defer { flushing = false }
        let revision = consentRevision
        var accepted = 0
        while allowed && consentRevision == revision {
            let items = live(try queue.load(), at: now())
            try queue.save(items)
            guard let item = items.first else { break }
            let decision = await deliver(item.channel, item.body)
            if decision == .retry { break }
            if decision == .accepted { accepted += 1 }
            guard allowed && consentRevision == revision else { break }
            var latest = try queue.load()
            if latest.first == item { latest.removeFirst() }
            try queue.save(latest)
        }
        return accepted
    }

    private func erase() throws {
        guard needsErase else { return }
        try queue?.save([])
        needsErase = false
    }

    private func live(_ items: [QueueItem], at time: Date) -> [QueueItem] {
        items.filter { time.timeIntervalSince($0.queuedAt) < maxAge }
    }

    private func deliver(_ channel: String, _ body: Data) async -> Delivery {
        do { return try await send(channel, body) } catch { return .retry }
    }
}
`

/** SwiftPM manifest template emitted alongside the generated Swift client. */
export const swiftPackage = `// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "FlovenEvents",
    platforms: [.iOS(.v13), .macOS(.v10_15)],
    products: [.library(name: "FlovenEvents", targets: ["FlovenEvents"])],
    targets: [.target(name: "FlovenEvents")]
)
`
