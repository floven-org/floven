/** Embedded Kotlin Multiplatform client runtime template emitted by `generateClients`. */
export const kotlinRuntime = String.raw`package floven.events

import kotlin.math.ceil
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.datetime.Clock
import kotlinx.datetime.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class UUIDStrategy {
    V4, V7;

    @OptIn(kotlin.uuid.ExperimentalUuidApi::class)
    internal fun generate(): String {
        val random = kotlin.uuid.Uuid.random()
        if (this == V4) return random.toString()
        // Keep the random suffix and RFC variant. The prefix records creation time.
        val ms = Clock.System.now().toEpochMilliseconds()
        val bytes = random.toByteArray()
        for (i in 0..5) bytes[i] = (ms ushr (40 - i * 8)).toByte()
        bytes[6] = ((bytes[6].toInt() and 0x0f) or 0x70).toByte()
        return kotlin.uuid.Uuid.fromByteArray(bytes).toString()
    }
}

data class EventIdentity(val id: String, val occurredAt: Instant = Clock.System.now()) {
    constructor(strategy: UUIDStrategy, occurredAt: Instant = Clock.System.now()) : this(strategy.generate(), occurredAt)

    /** UTC at the precision of DateTime64(3), also available to custom transports. */
    fun wireTimestamp(): String {
        val timeMs = occurredAt.toEpochMilliseconds()
        require(timeMs in -62135596800000..253402300799999) { "Invalid event identity" }
        return Instant.fromEpochMilliseconds(timeMs).toString().let {
            if ('.' in it) it else it.removeSuffix("Z") + ".000Z"
        }
    }
}

class EncodedEvent private constructor(val channel: String, val body: String) {
    internal companion object {
        fun create(channel: String, event: String, identity: EventIdentity, properties: JsonObject, version: Int): EncodedEvent {
            require(Regex("^[A-Za-z0-9_-]{1,128}$").matches(identity.id)) { "Invalid event identity" }
            val body = buildJsonObject {
                put("id", identity.id)
                put("event", event)
                put("occurredAt", identity.wireTimestamp())
                put("properties", properties)
                put("version", version)
            }.toString()
            return EncodedEvent(channel, body)
        }
    }
}

@Serializable
data class QueueItem(val channel: String, val body: String, val queuedAtMs: Long)

interface EventQueue {
    suspend fun load(): List<QueueItem>
    suspend fun save(items: List<QueueItem>)
}

/** A persistent queue can mark that it must be erased before consent is granted again. */
interface ConsentEventQueue : EventQueue {
    suspend fun isErasePending(): Boolean
    suspend fun markErasePending()
    suspend fun clearErasePending()
}

enum class Delivery { Accepted, Retry, Rejected }
enum class Tracking { Accepted, Retry, Rejected, Queued, Full, Denied }

data class DeliveryResult(
    val decision: Delivery,
    val status: Int? = null,
    val retryAfterMs: Long? = null,
)

data class RejectedEvent(val channel: String, val status: Int?)

class RetryPolicy(
    private val baseMs: Long = 5_000,
    private val maxMs: Long = 300_000,
    private val random: () -> Double = { Random.nextDouble() },
) {
    init { require(baseMs > 0 && maxMs >= baseMs) { "Invalid retry limits" } }

    internal fun delay(previous: Long): Pair<Long, Long> {
        val window = when {
            previous == 0L -> baseMs
            previous >= maxMs / 2 + maxMs % 2 -> maxMs
            else -> previous * 2
        }
        val jitter = random().coerceIn(0.0, 1.0)
        return window to ceil(window * (0.5 + jitter / 2)).toLong().coerceIn(1, window)
    }
}

class EventClient(
    private val send: suspend (channel: String, body: String) -> DeliveryResult,
    private val retry: RetryPolicy?,
    private val queue: EventQueue? = null,
    consent: Boolean = true,
    private val maxItems: Int = 100,
    private val maxAgeMs: Long = 86_400_000,
    private val now: () -> Long = { Clock.System.now().toEpochMilliseconds() },
    private val onExpired: (Int) -> Unit = {},
    private val onRejected: (RejectedEvent) -> Unit = {},
) {
    constructor(
        send: suspend (channel: String, body: String) -> Delivery,
        queue: EventQueue? = null,
        consent: Boolean = true,
        maxItems: Int = 100,
        maxAgeMs: Long = 86_400_000,
        now: () -> Long = { Clock.System.now().toEpochMilliseconds() },
    ) : this({ channel, body -> DeliveryResult(send(channel, body)) }, null, queue, consent, maxItems, maxAgeMs, now)

    private val mutex = Mutex()
    private val durableConsent = queue as? ConsentEventQueue
    private var allowed = consent
    private var consentRevision = 0L
    private var needsErase = !consent
    private var flushing = false
    private var retryItem: QueueItem? = null
    private var retryWindowMs = 0L
    private var retryAtMs = 0L

    init { require(maxItems > 0 && maxAgeMs > 0) { "Invalid queue limits" } }

    suspend fun setConsent(allowed: Boolean) = mutex.withLock {
        consentRevision++
        if (!allowed) {
            this.allowed = false
            needsErase = true
            resetRetry()
        }
        if (needsErase || durableConsent?.isErasePending() == true) {
            this.allowed = false
            erase()
        }
        this.allowed = allowed
    }

    suspend fun track(event: EncodedEvent): Tracking {
        mutex.withLock {
            if (!allowed || durableConsent?.isErasePending() == true) return Tracking.Denied
            if (queue != null) {
                val time = now()
                val items = queue.load()
                val live = live(items, time)
                val full = live.size >= maxItems
                queue.save(if (full) live else live + QueueItem(event.channel, event.body, time))
                reportExpired(items.size - live.size)
                return if (full) Tracking.Full else Tracking.Queued
            }
        }
        val outcome = deliver(event.channel, event.body)
        return when (outcome.decision) {
            Delivery.Accepted -> Tracking.Accepted
            Delivery.Retry -> Tracking.Retry
            Delivery.Rejected -> {
                reportRejected(event.channel, outcome.status)
                Tracking.Rejected
            }
        }
    }

    suspend fun flush(): Int {
        val queue = queue ?: return 0
        val revision = mutex.withLock {
            if (!allowed) {
                if (needsErase) erase()
                return 0
            }
            if (durableConsent?.isErasePending() == true) {
                erase()
                return 0
            }
            if (flushing) return 0
            flushing = true
            consentRevision
        }

        try {
            var accepted = 0
            while (true) {
                val item = mutex.withLock {
                    if (!allowed || consentRevision != revision) return accepted
                    val time = now()
                    val items = queue.load()
                    val live = live(items, time)
                    if (items.size != live.size) queue.save(live)
                    reportExpired(items.size - live.size)
                    val head = live.firstOrNull()
                    if (head != retryItem) resetRetry()
                    if (retryItem != null && time < retryAtMs) return accepted
                    head
                } ?: return accepted
                val outcome = deliver(item.channel, item.body)
                if (outcome.decision == Delivery.Accepted) accepted++
                mutex.withLock {
                    if (!allowed || consentRevision != revision) return accepted
                    if (outcome.decision == Delivery.Retry) {
                        deferRetry(item, outcome.retryAfterMs)
                        return accepted
                    }
                    val items = queue.load()
                    if (items.firstOrNull() == item) queue.save(items.drop(1))
                    resetRetry()
                    if (outcome.decision == Delivery.Rejected) reportRejected(item.channel, outcome.status)
                }
            }
        } finally {
            withContext(NonCancellable) { mutex.withLock { flushing = false } }
        }
    }

    suspend fun nextRetryAtMs(): Long? = mutex.withLock {
        if (allowed && retryItem != null) retryAtMs else null
    }

    private suspend fun erase() = withContext(NonCancellable) {
        needsErase = true
        durableConsent?.markErasePending()
        queue?.save(emptyList())
        durableConsent?.clearErasePending()
        needsErase = false
    }

    private fun live(items: List<QueueItem>, time: Long) = items.filter {
        time < it.queuedAtMs || (time - it.queuedAtMs).let { age -> age in 0 until maxAgeMs }
    }

    private fun deferRetry(item: QueueItem, retryAfterMs: Long?) {
        val (window, jittered) = retry?.delay(retryWindowMs) ?: return
        val delay = maxOf(jittered, retryAfterMs ?: 0L)
        val time = now()
        retryAtMs = if (time > Long.MAX_VALUE - delay) Long.MAX_VALUE else time + delay
        retryItem = item
        retryWindowMs = window
    }

    private fun resetRetry() {
        retryItem = null
        retryWindowMs = 0
    }

    private fun reportExpired(count: Int) {
        if (count > 0) runCatching { onExpired(count) }
    }

    private fun reportRejected(channel: String, status: Int?) {
        runCatching { onRejected(RejectedEvent(channel, status)) }
    }

    private suspend fun deliver(channel: String, body: String): DeliveryResult = try {
        send(channel, body)
    } catch (_: TimeoutCancellationException) {
        currentCoroutineContext().ensureActive()
        DeliveryResult(Delivery.Retry)
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        DeliveryResult(Delivery.Retry)
    }
}

`

/** Gradle settings template emitted alongside the generated Kotlin client. */
export const kotlinSettings = `rootProject.name = "floven-events"`

/** Gradle KMP build script template emitted alongside the generated Kotlin client. */
export const kotlinPackage = `plugins {
    kotlin("multiplatform") version "2.1.21"
    kotlin("plugin.serialization") version "2.1.21"
}

group = "floven.events"
version = "0.3.1"

repositories { mavenCentral() }

kotlin {
    jvm()
    iosArm64()
    iosSimulatorArm64()
    iosX64()

    sourceSets {
        commonMain.dependencies {
            api("org.jetbrains.kotlinx:kotlinx-datetime:0.6.2")
            api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
            implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
        }
    }
}
`

/** JVM file adapter, including Android API 26+. Keep java.nio out of commonMain. */
export const kotlinFileQueue = String.raw`package floven.events

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.attribute.BasicFileAttributes
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** Use an app-private file and a single client owner for each delivery scope. */
class FileEventQueue(file: File) : ConsentEventQueue {
    private val path = file.toPath().toAbsolutePath()
    private val pending = path.resolveSibling(path.fileName.toString() + ".erase")

    @Serializable
    private data class Snapshot(val format: Int, val items: List<QueueItem>)

    override suspend fun load(): List<QueueItem> = withContext(Dispatchers.IO) {
        val bytes = try {
            Files.readAllBytes(path)
        } catch (_: NoSuchFileException) {
            return@withContext emptyList()
        }
        val snapshot = Json.decodeFromString<Snapshot>(bytes.decodeToString(throwOnInvalidSequence = true))
        require(snapshot.format == 1) { "Unsupported queue format" }
        snapshot.items
    }

    override suspend fun save(items: List<QueueItem>) = withContext(Dispatchers.IO) {
        replace(path, Json.encodeToString(Snapshot(1, items)).encodeToByteArray())
    }

    override suspend fun isErasePending(): Boolean = withContext(Dispatchers.IO) {
        try {
            Files.readAttributes(pending, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
            true
        } catch (_: NoSuchFileException) {
            false
        }
    }

    override suspend fun markErasePending() = withContext(Dispatchers.IO) {
        replace(pending, byteArrayOf())
    }

    override suspend fun clearErasePending() {
        withContext(Dispatchers.IO) { Files.deleteIfExists(pending) }
    }

    private fun replace(destination: java.nio.file.Path, bytes: ByteArray) {
        Files.createDirectories(destination.parent)
        val staging = destination.resolveSibling(destination.fileName.toString() + ".tmp")
        try {
            FileOutputStream(staging.toFile()).use { output ->
                output.write(bytes)
                output.fd.sync()
            }
            Files.move(staging, destination, ATOMIC_MOVE, REPLACE_EXISTING)
        } finally {
            Files.deleteIfExists(staging)
        }
    }
}

/** Convert Retry-After delta seconds or an HTTP date to milliseconds at the response time. */
fun retryAfterMillis(value: String?, nowMs: Long): Long? {
    val header = value?.trim() ?: return null
    if (header.matches(Regex("[0-9]+"))) {
        val seconds = header.toLongOrNull() ?: Long.MAX_VALUE
        return seconds.coerceAtMost(Long.MAX_VALUE / 1_000) * 1_000
    }
    return try {
        val deadline = ZonedDateTime.parse(header, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
        if (deadline <= nowMs) 0 else if (nowMs < 0 && deadline > Long.MAX_VALUE + nowMs) Long.MAX_VALUE else deadline - nowMs
    } catch (_: DateTimeParseException) {
        null
    }
}
`
