/** Embedded Swift client runtime template emitted by `generateClients`. */
export const swiftRuntime = String.raw`import Foundation

public enum UUIDStrategy: Sendable {
    case v4, v7

    fileprivate func generate() -> String {
        let random = UUID()
        guard self == .v7 else { return random.uuidString.lowercased() }
        // Keep the random suffix and RFC variant. The prefix records creation time.
        let ms = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
        var bytes = random.uuid
        bytes.0 = UInt8(truncatingIfNeeded: ms >> 40)
        bytes.1 = UInt8(truncatingIfNeeded: ms >> 32)
        bytes.2 = UInt8(truncatingIfNeeded: ms >> 24)
        bytes.3 = UInt8(truncatingIfNeeded: ms >> 16)
        bytes.4 = UInt8(truncatingIfNeeded: ms >> 8)
        bytes.5 = UInt8(truncatingIfNeeded: ms)
        bytes.6 = (bytes.6 & 0x0f) | 0x70
        return UUID(uuid: bytes).uuidString.lowercased()
    }
}

public struct EventIdentity: Sendable {
    public let id: String
    public let occurredAt: Date

    public init(id: String = UUID().uuidString.lowercased(), occurredAt: Date = Date()) {
        self.id = id
        self.occurredAt = occurredAt
    }

    public init(strategy: UUIDStrategy, occurredAt: Date = Date()) {
        self.init(id: strategy.generate(), occurredAt: occurredAt)
    }

    /// UTC at the precision of DateTime64(3), also available to custom transports.
    public func wireTimestamp() throws -> String {
        let seconds = occurredAt.timeIntervalSince1970
        guard seconds.isFinite, seconds >= -62135596800, seconds < 253402300800 else {
            throw EventEncodingError.invalidIdentity
        }
        let millis = (seconds * 1000).rounded(.down)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: Date(timeIntervalSince1970: millis / 1000))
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

        guard _flovenIsToken(identity.id, "^[A-Za-z0-9_-]{1,128}$") else {
            throw EventEncodingError.invalidIdentity
        }
        let envelope = Envelope(id: identity.id, event: event, occurredAt: try identity.wireTimestamp(), properties: properties, version: version)
        return try Self(channel: channel, body: JSONEncoder().encode(envelope))
    }
}

func _flovenIsToken(_ value: String, _ pattern: String) -> Bool {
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

/// Optional support for persisting an unfinished consent purge.
public protocol RevocableEventQueue: EventQueue {
    func hasPendingErase() throws -> Bool
    func markPendingErase() throws
    func clearPendingErase() throws
}

/// Give each app, endpoint and user context its own URL in private storage.
/// Use one EventClient to own that URL at a time.
public struct DiskEventQueue: RevocableEventQueue {
    public let file: URL

    public init(file: URL) { self.file = file }

    private var marker: URL { file.appendingPathExtension("revoked") }
    private var staging: URL { file.appendingPathExtension("pending") }

    public func load() throws -> [QueueItem] {
        guard let data = try read(file) else { return [] }
        return try JSONDecoder().decode([QueueItem].self, from: data)
    }

    public func save(_ items: [QueueItem]) throws {
        let data = try JSONEncoder().encode(items)
        try prepareDirectory()
        try data.write(to: staging)
        let fd = open(staging.path, O_RDONLY)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        defer { _ = close(fd) }
        guard fsync(fd) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        if rename(staging.path, file.path) != 0 {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
    }

    public func hasPendingErase() throws -> Bool { try read(marker) != nil }

    public func markPendingErase() throws {
        try prepareDirectory()
        if try !hasPendingErase() { try Data([1]).write(to: marker, options: .atomic) }
    }

    public func clearPendingErase() throws {
        if FileManager.default.fileExists(atPath: marker.path) {
            try FileManager.default.removeItem(at: marker)
        }
    }

    private func prepareDirectory() throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
    }

    private func read(_ url: URL) throws -> Data? {
        do { return try Data(contentsOf: url) }
        catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            return nil
        }
    }
}

public enum Delivery: Sendable { case accepted, retry, rejected }
public enum Tracking: Sendable { case sent(Delivery), queued, full, denied }

public enum QueueDiagnostic: Sendable {
    case expired(Int)
    case rejected(channel: String)
}

/// Throw from the transport for a retryable response with a Retry-After header.
public struct RetryAfter: Error, Sendable {
    public let seconds: TimeInterval?
    public let date: Date?

    public init(_ header: String) {
        let value = header.trimmingCharacters(in: .whitespaces)
        if isToken(value, "[0-9]+"), let delay = TimeInterval(value), delay.isFinite {
            seconds = delay
            date = nil
        } else {
            seconds = nil
            let parser = DateFormatter()
            parser.locale = Locale(identifier: "en_US_POSIX")
            parser.timeZone = TimeZone(secondsFromGMT: 0)
            let formats = ["EEE, dd MMM yyyy HH:mm:ss 'GMT'", "EEEE, dd-MMM-yy HH:mm:ss 'GMT'", "EEE MMM d HH:mm:ss yyyy"]
            var parsed: Date?
            for format in formats {
                parser.dateFormat = format
                if let match = parser.date(from: value) {
                    parsed = match
                    break
                }
            }
            date = parsed
        }
    }
}

public struct RetryPolicy: Sendable {
    public let base: TimeInterval
    public let cap: TimeInterval
    private let random: @Sendable () -> Double

    public init(base: TimeInterval = 5, cap: TimeInterval = 300,
                random: @escaping @Sendable () -> Double = { Double.random(in: 0...1) }) throws {
        guard base.isFinite, cap.isFinite, base > 0, cap >= base else { throw EventEncodingError.invalidQueueLimits }
        self.base = base
        self.cap = cap
        self.random = random
    }

    fileprivate func delay(_ ceiling: TimeInterval) -> TimeInterval {
        let sample = random()
        return ceiling * (0.5 + 0.5 * (sample.isFinite ? min(1, max(0, sample)) : 0.5))
    }
}

public actor EventClient {
    public typealias Transport = @Sendable (String, Data) async throws -> Delivery

    private let send: Transport
    private let queue: (any EventQueue)?
    private let revocable: (any RevocableEventQueue)?
    private let maxItems: Int
    private let maxAge: TimeInterval
    private let now: @Sendable () -> Date
    private let retryPolicy: RetryPolicy?
    private let diagnostic: @Sendable (QueueDiagnostic) -> Void
    private var allowed: Bool
    private var consentRevision = 0
    private var needsErase: Bool
    private var flushing = false
    private var retryItem: QueueItem?
    private var ceiling: TimeInterval = 0
    public private(set) var retryAt: Date?

    public init(queue: (any EventQueue)? = nil, consent: Bool = true, maxItems: Int = 100,
                maxAge: TimeInterval = 86_400, now: @escaping @Sendable () -> Date = { Date() },
                retryPolicy: RetryPolicy? = nil, onDiagnostic: @escaping @Sendable (QueueDiagnostic) -> Void = { _ in },
                send: @escaping Transport) throws {
        guard maxItems > 0, maxAge.isFinite, maxAge > 0 else { throw EventEncodingError.invalidQueueLimits }
        self.send = send
        self.queue = queue
        let revocable = queue as? any RevocableEventQueue
        self.revocable = revocable
        let pending = try revocable?.hasPendingErase() ?? false
        self.allowed = consent && !pending
        self.needsErase = !consent || pending
        self.maxItems = maxItems
        self.maxAge = maxAge
        self.now = now
        self.retryPolicy = retryPolicy
        self.diagnostic = onDiagnostic
    }

    public func setConsent(_ allowed: Bool) throws {
        if !allowed {
            consentRevision += 1
            self.allowed = false
            needsErase = true
            resetRetry()
        }
        try erase()
        self.allowed = allowed
    }

    public func track(_ event: EncodedEvent) async throws -> Tracking {
        guard allowed else { return .denied }
        guard let queue else {
            let (decision, _) = await deliver(event.channel, event.body)
            if decision == .rejected { diagnostic(.rejected(channel: event.channel)) }
            return .sent(decision)
        }
        let time = now()
        var items = try loadLive(queue, at: time)
        guard items.count < maxItems else { return .full }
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
            let time = now()
            let items = try loadLive(queue, at: time)
            if retryItem != items.first { resetRetry() }
            guard let item = items.first else { break }
            if let retryAt, time < retryAt { break }
            let (decision, retryAfter) = await deliver(item.channel, item.body)
            if decision == .accepted { accepted += 1 }
            guard allowed && consentRevision == revision else { break }
            if decision == .retry {
                if let retryPolicy {
                    ceiling = retryItem == nil ? retryPolicy.base : min(ceiling * 2, retryPolicy.cap)
                    retryItem = item
                    let failedAt = now()
                    let lowerBound = retryAfter?.seconds ?? retryAfter?.date?.timeIntervalSince(failedAt) ?? 0
                    retryAt = failedAt.addingTimeInterval(max(retryPolicy.delay(ceiling), lowerBound))
                }
                break
            }
            var latest = try queue.load()
            if latest.first == item {
                latest.removeFirst()
                try queue.save(latest)
            }
            resetRetry()
            if decision == .rejected { diagnostic(.rejected(channel: item.channel)) }
        }
        return accepted
    }

    private func erase() throws {
        guard needsErase else { return }
        try revocable?.markPendingErase()
        try queue?.save([])
        try revocable?.clearPendingErase()
        needsErase = false
    }

    private func loadLive(_ queue: any EventQueue, at time: Date) throws -> [QueueItem] {
        let stored = try queue.load()
        let live = stored.filter { time.timeIntervalSince($0.queuedAt) < maxAge }
        if live.count < stored.count {
            try queue.save(live)
            if let retryItem, retryItem != live.first { resetRetry() }
            diagnostic(.expired(stored.count - live.count))
        }
        return live
    }

    private func resetRetry() {
        retryItem = nil
        retryAt = nil
        ceiling = 0
    }

    private func deliver(_ channel: String, _ body: Data) async -> (Delivery, RetryAfter?) {
        do { return (try await send(channel, body), nil) }
        catch let hint as RetryAfter { return (.retry, hint) }
        catch { return (.retry, nil) }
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
