package floven.probe.kotlinqueue

import android.app.Activity
import android.os.Bundle
import android.util.Log
import floven.events.*
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.runBlocking
import kotlinx.datetime.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import main

class KotlinProbe : Activity() {
    override fun onCreate(saved: Bundle?) {
        super.onCreate(saved)
        val phase = intent.getStringExtra("phase") ?: error("phase required")
        Thread {
            try {
                val vectorsFile = File(cacheDir, "vectors.json").apply {
                    writeBytes(assets.open("vectors.json").use { it.readBytes() })
                }
                runBlocking { exerciseQueue(phase, noBackupFilesDir, vectorsFile) }
                Log.i("FlovenKotlin", "PASS $phase")
            } catch (error: Throwable) {
                Log.e("FlovenKotlin", "FAIL $phase", error)
            }
        }.start()
    }
}

private val prettyJson = Json { prettyPrint = true }

suspend fun exerciseQueue(phase: String, directory: File, vectorsFile: File) {
    val epoch = Instant.parse("2026-12-18T00:00:00Z")
    val events = (1..3).map { SearchEvents.completed(EventIdentity("example-$it", epoch), false, it.toLong()) }
    val vectors = Json.parseToJsonElement(vectorsFile.readText()).jsonObject
    val previous = prettyJson.encodeToString(vectors.getValue("previous"))
    val expected = listOf(previous, events[1].body, events[2].body)
    val path = File(directory, "search.queue")
    val stage = File(directory, "search.queue.tmp")
    val queue = FileEventQueue(path)
    var time = 1000L
    val expired = mutableListOf<Int>()
    val rejected = mutableListOf<RejectedEvent>()
    val attempts = mutableListOf<String>()
    var responding = DeliveryResult(Delivery.Accepted)
    var block: CompletableDeferred<Unit>? = null
    var entered: CompletableDeferred<Unit>? = null
    val client = EventClient(
        send = { channel, body ->
            check(channel == "search")
            attempts += body
            entered?.complete(Unit)
            block?.await()
            responding
        },
        queue = queue,
        now = { time },
        maxItems = 3,
        retry = RetryPolicy(random = { 0.0 }),
        onExpired = { expired.add(it) },
        onRejected = { rejected.add(it) },
    )

    when (phase) {
        "seed" -> {
            main(arrayOf(vectorsFile.path))
            // Seed a snapshot containing one envelope produced by the previous contract.
            queue.save(listOf(QueueItem("search", previous, time)))
            for (event in events.drop(1)) check(client.track(event) == Tracking.Queued)
            check(client.track(events[0]) == Tracking.Full)
            check(attempts.isEmpty())
            // Emulate process death during staging of the next atomic snapshot.
            stage.writeText("""{"format":1,"items":[{"channel":"search" """)
        }
        "replay" -> runBlocking {
            check(queue.load().map { it.body } == expected)
            check(queue.load().all { it.queuedAtMs == time })
            check(stage.exists())
            check(stage.delete() && stage.mkdir())
            check(runCatching { queue.save(emptyList()) }.isFailure)
            check(queue.load().map { it.body } == expected)
            check(!stage.exists())

            val hold = CompletableDeferred<Unit>()
            block = hold
            val start = CompletableDeferred<Unit>()
            entered = start
            responding = DeliveryResult(Delivery.Retry, 429, retryAfterMillis("9", time))
            val flushing = async { client.flush() }
            start.await()
            check(client.flush() == 0 && attempts == expected.take(1))
            hold.complete(Unit)
            check(flushing.await() == 0)
            block = null
            entered = null
            time = 9_999
            check(client.flush() == 0 && attempts.size == 1)
            time++
            responding = DeliveryResult(Delivery.Retry, 503)
            check(client.flush() == 0 && attempts.size == 2)
            check(client.nextRetryAtMs() == 15_000L)
            time = 14_999
            check(client.flush() == 0 && attempts.size == 2)
            time++
            responding = DeliveryResult(Delivery.Accepted)
            check(client.flush() == 3 && attempts == listOf(previous, previous) + expected)
            check(queue.load().isEmpty() && client.nextRetryAtMs() == null)

            val returnedBodies = mutableListOf<String>()
            val lostResponse = EventClient(
                send = { _, body ->
                    returnedBodies += body
                    when (returnedBodies.size) {
                        1 -> withTimeout(1) { awaitCancellation() }
                        2 -> throw java.io.IOException("response lost")
                    }
                    DeliveryResult(Delivery.Accepted)
                },
                retry = RetryPolicy(random = { 0.0 }), queue = queue, now = { time },
            )
            check(lostResponse.track(events[0]) == Tracking.Queued)
            check(lostResponse.flush() == 0 && queue.load().size == 1)
            time += 2_500
            check(lostResponse.flush() == 0 && queue.load().size == 1)
            time += 5_000
            check(lostResponse.flush() == 1 && queue.load().isEmpty())
            check(returnedBodies == List(3) { events[0].body })

            val statuses = ArrayDeque(listOf(Delivery.Accepted, Delivery.Rejected, Delivery.Accepted))
            val mixed = EventClient(
                send = { _, _ -> DeliveryResult(statuses.removeFirst(), 422) },
                retry = null, queue = queue, now = { time }, onRejected = { rejected += it },
            )
            for (event in events) check(mixed.track(event) == Tracking.Queued)
            check(mixed.flush() == 2 && queue.load().isEmpty())
            check(rejected == listOf(RejectedEvent("search", 422)))

            for (event in events) check(client.track(event) == Tracking.Queued)
            check(client.track(events[0]) == Tracking.Full)
            time += 86_400_000
            val sentCount = attempts.size
            check(client.flush() == 0 && attempts.size == sentCount && expired == listOf(3))
            check(client.track(events[0]) == Tracking.Queued)
            check(stage.mkdir())
            check(runCatching { client.setConsent(false) }.isFailure)
            check(queue.isErasePending() && queue.load().size == 1)
            check(client.track(events[0]) == Tracking.Denied)
        }
        "consent" -> {
            check(queue.isErasePending())
            check(client.track(events[0]) == Tracking.Denied && client.flush() == 0 && attempts.isEmpty())
            client.setConsent(true)
            check(!queue.isErasePending() && queue.load().isEmpty())
            check(client.track(events[0]) == Tracking.Queued)
            client.setConsent(false)
            check(queue.load().isEmpty() && client.flush() == 0)
            path.writeText("broken")
            check(runCatching { queue.load() }.isFailure)
        }
        else -> error("unknown phase")
    }
}
