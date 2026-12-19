import { identifier } from './channel.js'
import type { Binding } from './model.js'
import { tableName } from './schema/policy.js'

/** Builds a deduplicated `SELECT ... FINAL` query scoped to the binding's app and optional event name. */
export function deduplicated(binding: Binding, event?: string) {
  const conditions: string[] = []
  if (binding.shared) {
    conditions.push("app_id = '" + identifier(binding.app) + "'")
  }
  if (event !== undefined) {
    if (!Object.hasOwn(binding.channel.describe().events, event)) {
      throw new Error('unknown_event')
    }
    conditions.push("event_name = '" + identifier(event) + "'")
  }

  return (
    'SELECT * FROM ' +
    tableName(binding) +
    ' FINAL' +
    (conditions.length ? ' WHERE ' + conditions.join(' AND ') : '')
  )
}

/** Builds a deduplicated row-count query scoped to the binding's app and optional event name. */
export function countEvents(binding: Binding, event?: string) {
  return 'SELECT count() AS total FROM (' + deduplicated(binding, event) + ')'
}
