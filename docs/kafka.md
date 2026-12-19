# Kafka

Floven runs over HTTP by default, without requiring a message broker. When you already stream events through Kafka (or Redpanda), use `@floven/sdk/kafka` to validate messages against the same TypeScript contract, write batches to ClickHouse, and commit offsets only after storage confirmation.

## Pull-based Kafka consumer (`@floven/sdk/kafka`)

`kafka(writers, source, topic, options)` drives a pull loop over a `KafkaSource` adapter (for example, wrapping KafkaJS or librdkafka):

- **Strict offset ordering:** offsets are validated as strictly increasing 64-bit decimal strings per partition batch.
- **Confirmed commits only:** `source.commit(...)` runs only after ClickHouse acknowledges every valid row in the batch. If ClickHouse fails, the offset is not committed and the consumer retries safely (deduplicated by `ReplacingMergeTree`).
- **Adaptive batch sizing:** on confirmed row-level failures, the consumer shrinks the write batch to isolate bad rows and regrows on clean writes.
- **Tombstone handling:** pass `skipTombstones: true` to advance past `value === null` records, or supply `dlq` to record them as `{ reason: 'tombstone' }`.
- **Multi-app topics:** pass a `Record<string, BatchWriter>` map and optionally `resolveApp(raw)` (defaults to reading `{ app, ...event }`) when several apps share one topic.

```ts
import { BatchWriter, resolveConfig } from '@floven/sdk'
import { stderrDlq } from '@floven/sdk/dlq'
import { kafka, type KafkaSource } from '@floven/sdk/kafka'
import { createStore } from '@floven/sdk/store'
import config from './floven.config.js'

const [binding] = resolveConfig(config)
const store = createStore(binding)
const writer = new BatchWriter(binding, store, { dlq: stderrDlq })

const source: KafkaSource = {
  async pull(signal) {
    // Return the next partitioned KafkaBatch, or null when stopping.
    return null
  },
  async commit({ topic, partition, offset }) {
    // Commit `offset` (or next offset per your broker client's convention).
  },
}

const consumer = kafka(writer, source, 'events.search', {
  dlq: stderrDlq,
  skipTombstones: true,
})

const controller = new AbortController()
process.once('SIGINT', () => controller.abort())
process.once('SIGTERM', () => controller.abort())

try {
  await consumer.run(controller.signal)
} finally {
  await store.close?.()
}
```

## Payload-free dead-letter queues (`@floven/sdk/dlq`)

Built-in dead-letter sinks strip raw event payloads and record only `{ app, channel, reason }` metadata so sensitive or malformed inputs never leak into logs or diagnostic files.

| Helper | Behavior |
| --- | --- |
| `memoryDlq(capacity = 100)` | Bounded in-memory ring buffer (`write(entry)` and `read()`) for tests and local checks. |
| `jsonlDlq(path)` | Appends metadata-only JSON lines to `path` with `0600` file permissions. |
| `stderrDlq(entry)` | Writes one metadata-only JSON object per line to `stderr`. |

You can also pass any custom `(entry: DeadLetter) => void | Promise<void>` callback to `BatchWriter`, `createFloven`, or `kafka(...)`.

## ClickHouse store & error classification (`@floven/sdk/store`)

`createStore(binding)` creates the default ClickHouse HTTP store (`JSONEachRow` inserts with `wait_end_of_query: 1` and `wait_for_async_insert: 1`, `ping()`, `query(sql)`, and `close()`).

Errors are classified by `classify(error)` into four `FailureKind` values that govern `BatchWriter` behavior:

| `FailureKind` | Examples | Delivery behavior |
| --- | --- | --- |
| `row` | `CANNOT_PARSE_NUMBER`, `CANNOT_PARSE_DATETIME`, `INCORRECT_DATA` | Binary-split the batch to isolate poison rows, send metadata to DLQ, write valid rows. |
| `transient` | `ECONNREFUSED`, `TIMEOUT_EXCEEDED`, `TOO_MANY_PARTS` | Retry with exponential backoff + jitter; open circuit breaker on sustained failure. |
| `permanent` | `ACCESS_DENIED`, `UNKNOWN_TABLE`, `SYNTAX_ERROR` | Fail fast without splitting batches. |
| `unknown` | Unrecognized error codes | Fail safely without guessing row-level corruption. |
