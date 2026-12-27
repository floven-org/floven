import { appendFile } from 'node:fs/promises'
import type { DeadLetter } from './model.js'

// Built-in DLQ sinks intentionally strip event IDs to keep stored records payload-free.
function metadata({ app, channel, reason }: DeadLetter) {
  return { app, channel, reason }
}

/** Bounded in-memory dead-letter queue storing only payload-free metadata. */
export function memoryDlq(capacity = 100) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error('invalid_capacity')
  }
  const items: DeadLetter[] = []

  return {
    write(entry: DeadLetter) {
      if (items.length === capacity) {
        items.shift()
      }
      items.push(metadata(entry))
    },
    read: () => structuredClone(items),
  }
}

/** Returns a dead-letter writer that appends payload-free JSON lines with 0600 permissions. */
export function jsonlDlq(path: string) {
  return (entry: DeadLetter) =>
    appendFile(path, JSON.stringify(metadata(entry)) + '\n', { mode: 0o600 })
}

/** Writes a payload-free dead-letter entry to stderr as JSON. */
export function stderrDlq(entry: DeadLetter) {
  console.error(JSON.stringify(metadata(entry)))
}
