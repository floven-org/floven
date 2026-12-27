import { ClickHouseLogLevel, createClient } from '@clickhouse/client'
import type { Binding, Store } from './model.js'
import { tableName } from './schema/policy.js'

/** Storage error classification governing retry and batch-split behavior. */
export type FailureKind = 'row' | 'transient' | 'permanent' | 'unknown'

/** Maps a ClickHouse or network error to its delivery failure category. */
export function classify(error: unknown): FailureKind {
  const { code, type } = (error ?? {}) as { code?: string | number; type?: string }
  const reason = type ?? String(code)
  if (
    [
      'CANNOT_PARSE_NUMBER',
      'CANNOT_PARSE_INPUT_ASSERTION_FAILED',
      '27',
      'CANNOT_PARSE_DATE',
      'CANNOT_PARSE_DATETIME',
      'CANNOT_PARSE_UUID',
      'CANNOT_PARSE_TEXT',
      'INCORRECT_DATA',
      'VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE',
    ].includes(reason)
  ) {
    return 'row'
  }
  if (
    [
      'ECONNREFUSED',
      'ERR_SOCKET_TIMEOUT',
      'ECONNRESET',
      'ETIMEDOUT',
      'EAI_AGAIN',
      'EPIPE',
      'SOCKET_TIMEOUT',
      'TIMEOUT_EXCEEDED',
      'TOO_MANY_SIMULTANEOUS_QUERIES',
      'NETWORK_ERROR',
      'TOO_MANY_PARTS',
    ].includes(reason)
  ) {
    return 'transient'
  }
  if (
    [
      'ACCESS_DENIED',
      'AUTHENTICATION_FAILED',
      'UNKNOWN_TABLE',
      'UNKNOWN_DATABASE',
      'SYNTAX_ERROR',
      'UNKNOWN_IDENTIFIER',
      '60',
      '497',
      '516',
    ].includes(reason)
  ) {
    return 'permanent'
  }

  return 'unknown'
}

/** Creates a ClickHouse HTTP store configured for a resolved channel binding. */
export function createStore(binding: Binding): Store {
  const client = createClient({
    url: binding.clickhouse,
    request_timeout: binding.channel.delivery?.timeoutMs ?? 5000,
    log: { level: ClickHouseLogLevel.OFF },
    clickhouse_settings: {
      date_time_input_format: 'best_effort',
      wait_end_of_query: 1,
      wait_for_async_insert: 1,
    },
  })

  return {
    async insert(rows) {
      if (!rows.length) {
        return
      }

      try {
        await client.insert({ table: tableName(binding), values: rows, format: 'JSONEachRow' })
      } catch (error) {
        throw Object.assign(new Error('insert_failed'), { kind: classify(error) })
      }
    },
    async ping() {
      return (await client.ping({ select: true })).success
    },
    async query(sql) {
      const { stream } = await client.exec({ query: sql })
      let result = ''
      stream.setEncoding('utf8')

      for await (const chunk of stream) {
        result += chunk
      }

      return result
    },
    close: () => client.close(),
  }
}
