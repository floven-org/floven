import { RowMapperError, prepareRow } from './channel.js'
import { BatchWriter } from './delivery.js'
import type { DeadLetter, Row } from './model.js'

/** Partitioned batch of raw Kafka messages with 64-bit decimal string offsets. */
export interface KafkaBatch {
  topic: string
  partition: number
  messages: readonly { offset: string; value: Uint8Array | string | null }[]
}

/** Pull-based Kafka consumer adapter with explicit offset commits. */
export interface KafkaSource {
  pull(signal: AbortSignal): Promise<KafkaBatch | null>
  commit(position: { topic: string; partition: number; offset: string }): Promise<void>
}

/** Single-app `BatchWriter` or map of app IDs to `BatchWriter`s sharing a topic. */
export type KafkaWriters = BatchWriter | Readonly<Record<string, BatchWriter>>

/** Optional tombstone, dead-letter, and multi-app routing handling for `kafka`. */
export interface KafkaOptions {
  /** Route invalid messages to a dead-letter handler instead of halting the partition. */
  dlq?: (entry: DeadLetter) => void | Promise<void>
  /** Advance past Kafka tombstone records (`value === null`) instead of failing. */
  skipTombstones?: boolean
  /** Extract app ID and wire event from a multi-app Kafka message when `writers` is a map. */
  resolveApp?: (raw: unknown) => { app: string; event: unknown } | null
}

function defaultResolveApp(raw: unknown): { app: string; event: unknown } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const { app, ...event } = raw as Record<string, unknown>
  if (typeof app !== 'string' || !app) {
    return null
  }

  return { app, event }
}

/** Consumes Kafka batches into one or more `BatchWriter`s, committing offsets only after confirmed writes. */
export function kafka(
  writers: KafkaWriters,
  source: KafkaSource,
  topic: string,
  options: KafkaOptions = {},
) {
  const isSingle = writers instanceof BatchWriter
  const writerMap: Readonly<Record<string, BatchWriter>> = isSingle
    ? { [writers.binding.app]: writers }
    : writers
  const allWriters = Object.values(writerMap)
  if (!allWriters.length) {
    throw new Error('empty_writers')
  }
  const primary = allWriters[0]!
  const capacity = Math.min(...allWriters.map((w) => w.settings.capacity))
  const batchSizes = new Map<string, number>(
    Object.entries(writerMap).map(([app, writer]) => [app, writer.settings.batchSize]),
  )
  const resolveApp = options.resolveApp ?? defaultResolveApp
  const decoder = new TextDecoder('utf8', { fatal: true })
  let running = false

  return {
    async run(signal: AbortSignal) {
      if (running) {
        throw new Error('consumer_already_running')
      }
      running = true

      try {
        while (!signal.aborted) {
          const batch = await source.pull(signal)
          if (!batch || signal.aborted) {
            return
          }
          if (
            batch.topic !== topic ||
            !Number.isSafeInteger(batch.partition) ||
            batch.partition < 0 ||
            !batch.messages.length ||
            batch.messages.length > capacity
          ) {
            throw new Error('invalid_batch')
          }
          let last = -1n
          const rowsByApp = new Map<string, Row[]>()
          const now = new Date()

          for (const { offset, value } of batch.messages) {
            if (!/^\d{1,19}$/.test(offset) || BigInt(offset) <= last) {
              throw new Error('invalid_offset')
            }
            last = BigInt(offset)

            if (value === null) {
              if (options.skipTombstones) {
                continue
              }
              if (options.dlq) {
                await options.dlq({
                  app: primary.binding.app,
                  channel: primary.binding.channel.name,
                  reason: 'tombstone',
                })
                continue
              }
              throw new Error('invalid_message')
            }

            let targetWriter: BatchWriter | undefined = isSingle ? writers : undefined

            try {
              const parsed = JSON.parse(typeof value === 'string' ? value : decoder.decode(value))
              let payload: unknown = parsed
              let routeKey = primary.binding.app
              if (!isSingle) {
                const resolved = resolveApp(parsed)
                if (!resolved || !Object.hasOwn(writerMap, resolved.app)) {
                  throw new Error('unknown_app')
                }
                routeKey = resolved.app
                targetWriter = writerMap[routeKey]!
                payload = resolved.event
              }
              const row = await prepareRow(targetWriter!.binding, payload, now)
              const bucket = rowsByApp.get(routeKey) ?? []
              bucket.push(row)
              rowsByApp.set(routeKey, bucket)
            } catch (error) {
              if (error instanceof RowMapperError) {
                throw error
              }
              if (!options.dlq) {
                throw new Error('invalid_message')
              }
              await options.dlq({
                app: targetWriter?.binding.app ?? primary.binding.app,
                channel: targetWriter?.binding.channel.name ?? primary.binding.channel.name,
                reason: 'invalid_message',
              })
            }
          }

          for (const [app, rows] of rowsByApp) {
            const writer = writerMap[app]!
            let offset = 0

            while (offset < rows.length) {
              if (signal.aborted) {
                return
              }
              const step = batchSizes.get(app) ?? writer.settings.batchSize
              const chunk = rows.slice(offset, offset + step)
              offset += chunk.length
              const status = await writer.write(chunk)
              const allWritten = status.every((item) => item.status === 'written')
              if (writer.settings.adaptive) {
                batchSizes.set(
                  app,
                  allWritten
                    ? Math.min(writer.settings.batchSize, step * 2)
                    : Math.max(1, Math.floor(step / 2)),
                )
              }

              for (let j = 0; j < status.length; j++) {
                const item = status[j]!
                if (item.status === 'rejected') {
                  if (!options.dlq) {
                    throw new Error('batch_unconfirmed')
                  }
                  await options.dlq({
                    app: writer.binding.app,
                    channel: writer.binding.channel.name,
                    reason: item.reason,
                    id: chunk[j]?.event_id,
                  })
                } else if (item.status !== 'written') {
                  throw new Error('batch_unconfirmed')
                }
              }
            }
          }

          if (signal.aborted) {
            return
          }
          await source.commit({ topic, partition: batch.partition, offset: String(last + 1n) })
        }
      } finally {
        running = false
      }
    },
  }
}
