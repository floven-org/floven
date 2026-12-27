import { prepareRow } from '../channel.js'
import { defaultForColumn } from '../column-default.js'
import type { Binding, Row, WireEvent } from '../model.js'

/** A synthetic wire event and its exact expected stored properties. */
export type RowFixture = {
  input: WireEvent
  now: string
  expected: Record<string, string>
}

function sameProperties(actual: unknown, expected: Record<string, string>): boolean {
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
    return false
  }
  const entries = Object.entries(actual)

  return (
    entries.length === Object.keys(expected).length &&
    entries.every(([key, value]) => Object.hasOwn(expected, key) && expected[key] === value)
  )
}

function sameValue(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length && actual.every((item, i) => item === expected[i])
  }
  if (typeof actual === 'object' && actual !== null && typeof expected === 'object' && expected !== null) {
    return JSON.stringify(actual) === JSON.stringify(expected)
  }

  return actual === expected
}

function promotedText(value: unknown): string {
  return Array.isArray(value) ? JSON.stringify(value) : String(value)
}

function sameStoredFields(
  binding: Binding,
  row: Row,
  expected: Record<string, string>,
): boolean {
  const columns = binding.channel.storage?.columns
  if (!columns) {
    return sameProperties(row.properties, expected)
  }
  const mapExpected: Record<string, string> = {}

  for (const [key, value] of Object.entries(expected)) {
    if (Object.hasOwn(columns, key)) {
      const actual = row[key]
      if (actual === null || actual === undefined || promotedText(actual) !== value) {
        return false
      }
    } else {
      mapExpected[key] = value
    }
  }

  for (const [col, colType] of Object.entries(columns)) {
    if (!Object.hasOwn(expected, col) && !sameValue(row[col], defaultForColumn(colType))) {
      return false
    }
  }

  return sameProperties(row.properties, mapExpected)
}

type Identity = {
  event: string
  expected: RowFixture['expected']
  indexes: number[]
  conflict: boolean
}

/** Check mapping, replay keys and shared-table app isolation in memory. */
export async function verifyRows(binding: Binding, fixtures: readonly RowFixture[]) {
  const byId = new Map<string, Map<string, Identity>>()
  const mismatches = new Set<number>()
  const otherBinding = binding.shared
    ? { ...binding, app: binding.app === 'fixture_peer' ? 'fixture_peer_alt' : 'fixture_peer' }
    : undefined
  let unique = 0

  for (const [index, { input, now, expected }] of fixtures.entries()) {
    try {
      const occurredAt = new Date(input.occurredAt).toISOString()
      let occurrences = byId.get(input.id)
      if (!occurrences) {
        occurrences = new Map()
        byId.set(input.id, occurrences)
      }
      const identity = occurrences.get(occurredAt)
      if (identity) {
        identity.indexes.push(index)
        identity.conflict ||=
          identity.event !== input.event || !sameProperties(expected, identity.expected)
      } else {
        occurrences.set(occurredAt, { event: input.event, expected, indexes: [index], conflict: false })
        unique++
      }

      const prepare = (target: Binding) => prepareRow(target, structuredClone(input), new Date(now))
      const matches = (row: Row, app: string | undefined) =>
        row.event_id === input.id &&
        row.event_name === input.event &&
        row.occurred_at === occurredAt &&
        row.app_id === app &&
        row.retention_class === binding.retentionClass &&
        sameStoredFields(binding, row, expected)
      const app = binding.shared ? binding.app : undefined
      const first = matches(await prepare(binding), app)
      const replay = matches(await prepare(binding), app)
      const peer = !otherBinding || matches(await prepare(otherBinding), otherBinding.app)
      if (!first || !replay || !peer) {
        mismatches.add(index)
      }
    } catch {
      mismatches.add(index)
    }
  }

  for (const occurrences of byId.values()) {
    for (const identity of occurrences.values()) {
      if (identity.conflict) {
        for (const index of identity.indexes) {
          mismatches.add(index)
        }
      }
    }
  }

  return {
    passed: fixtures.length > 0 && mismatches.size === 0,
    deliveries: fixtures.length,
    unique,
    mismatches: [...mismatches].sort((a, b) => a - b),
  }
}
