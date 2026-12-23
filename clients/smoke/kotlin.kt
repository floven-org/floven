import floven.events.*
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.datetime.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject

class Queue(var items: List<QueueItem>) : EventQueue {
    override suspend fun load() = items
    override suspend fun save(items: List<QueueItem>) { this.items = items }
}

private val prettyJson = Json { prettyPrint = true }

fun main(args: Array<String>) = runBlocking {
    val vectors = Json.parseToJsonElement(File(args[0]).readText()).jsonObject
    val previous = prettyJson.encodeToString(vectors.getValue("previous"))
    val identity = EventIdentity("example-1", Instant.parse("2026-12-18T00:00:00.000Z"))
    for (fraction in listOf("", ".834", ".834999", ".834123456")) {
        val base = "2026-12-18T00:00:00"
        val sample = EventIdentity("time", Instant.parse(base + fraction + "Z"))
        val expectedTime = base + if (fraction.isEmpty()) ".000Z" else ".834Z"
        check(sample.wireTimestamp() == expectedTime)
        repeat(2) {
            val encoded = SearchEvents.completed(sample, hasResults = false, count = 0)
            check(Json.parseToJsonElement(encoded.body).jsonObject["occurredAt"] == kotlinx.serialization.json.JsonPrimitive(expectedTime))
        }
    }
    val arrays = SearchEvents.indexed(identity, listOf("red", "blue"), listOf(1L, 10L),
        listOf(SearchEvents.IndexedSourcesValue.value1Manual), listOf(false, true))
    check(Json.parseToJsonElement(arrays.body) == vectors["arrays"])
    for (tags in listOf(listOf("a", "b", "c"), listOf("A"))) {
        check(runCatching { SearchEvents.indexed(identity, tags, emptyList(), emptyList()) }.isFailure)
    }
    val event = SearchEvents.completed(identity, hasResults = false, count = 0)
    check(Json.parseToJsonElement(event.body) == vectors["current"])
    check(runCatching { SearchEvents.completed(identity, hasResults = false, count = 0, bucket = "A") }.isFailure)
    val queue = Queue(listOf(QueueItem("search", previous, 1000)))
    val sent = mutableListOf<String>()
    val client = EventClient(queue = queue, now = { 1001 }, send = { channel, body ->
        check(channel == "search")
        sent.add(body)
        Delivery.Accepted
    })
    check(client.track(event) == Tracking.Queued)
    check(client.flush() == 2)
    check(sent == listOf(previous, event.body))
    check(client.track(event) == Tracking.Queued)
    client.setConsent(false)
    check(queue.items.isEmpty())
    check(client.track(event) == Tracking.Denied)
    check(client.flush() == 0)
    println("Kotlin/JVM vectors passed")
}
