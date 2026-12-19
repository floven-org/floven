/** Embedded Kotlin Multiplatform client runtime template emitted by `generateClients`. */
export const kotlinRuntime = String.raw`package floven.events

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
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

data class EventIdentity(val id: String, val occurredAt: Instant = Clock.System.now())

class EncodedEvent private constructor(val channel: String, val body: String) {
    internal companion object {
        fun create(channel: String, event: String, identity: EventIdentity, properties: JsonObject, version: Int): EncodedEvent {
            val timeMs = identity.occurredAt.toEpochMilliseconds()
            require(Regex("^[A-Za-z0-9_-]{1,128}$").matches(identity.id) && timeMs in -62135596800000..253402300799999) { "Invalid event identity" }
            val timestamp = Instant.fromEpochMilliseconds(timeMs).toString().let {
                if ('.' in it) it else it.removeSuffix("Z") + ".000Z"
            }
            val body = buildJsonObject {
                put("id", identity.id)
                put("event", event)
                put("occurredAt", timestamp)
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

enum class Delivery { Accepted, Retry, Rejected }
enum class Tracking { Accepted, Retry, Rejected, Queued, Full, Denied }

class EventClient(
    private val send: suspend (channel: String, body: String) -> Delivery,
    private val queue: EventQueue? = null,
    consent: Boolean = true,
    private val maxItems: Int = 100,
    private val maxAgeMs: Long = 86_400_000,
    private val now: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
    private val mutex = Mutex()
    private var allowed = consent
    private var consentRevision = 0L
    private var needsErase = !consent
    private var flushing = false

    init { require(maxItems > 0 && maxAgeMs > 0) { "Invalid queue limits" } }

    suspend fun setConsent(allowed: Boolean) = mutex.withLock {
        consentRevision++
        if (!allowed) {
            this.allowed = false
            needsErase = true
        }
        erase()
        this.allowed = allowed
    }

    suspend fun track(event: EncodedEvent): Tracking {
        mutex.withLock {
            if (!allowed) return Tracking.Denied
            if (queue != null) {
                val time = now()
                val items = live(queue.load(), time)
                if (items.size >= maxItems) {
                    queue.save(items)
                    return Tracking.Full
                }
                queue.save(items + QueueItem(event.channel, event.body, time))
                return Tracking.Queued
            }
        }
        return when (deliver(event.channel, event.body)) {
            Delivery.Accepted -> Tracking.Accepted
            Delivery.Retry -> Tracking.Retry
            Delivery.Rejected -> Tracking.Rejected
        }
    }

    suspend fun flush(): Int {
        val queue = queue ?: return 0
        val revision = mutex.withLock {
            if (!allowed) {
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
                    val items = live(queue.load(), now())
                    queue.save(items)
                    items.firstOrNull()
                } ?: return accepted
                val outcome = deliver(item.channel, item.body)
                if (outcome == Delivery.Retry) return accepted
                if (outcome == Delivery.Accepted) accepted++
                mutex.withLock {
                    if (!allowed || consentRevision != revision) return accepted
                    val items = queue.load()
                    if (items.firstOrNull() == item) queue.save(items.drop(1))
                }
            }
        } finally {
            withContext(NonCancellable) { mutex.withLock { flushing = false } }
        }
    }

    private suspend fun erase() {
        if (!needsErase) return
        queue?.save(emptyList())
        needsErase = false
    }

    private fun live(items: List<QueueItem>, time: Long) = items.filter { time - it.queuedAtMs < maxAgeMs }

    private suspend fun deliver(channel: String, body: String): Delivery = try {
        send(channel, body)
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        Delivery.Retry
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
version = "0.1.0"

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
