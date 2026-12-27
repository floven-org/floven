import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { createServer } from 'node:http'
import { serveWeb } from './adapters.js'
import { resolveConfig } from './config.js'
import { createFloven } from './http/index.js'
import { classify } from './store.js'
import { ddl, sqlName, tableName } from './schema/policy.js'
import type { Binding, Config, Store } from './model.js'

interface Session {
  query(sql: string, format: string): string
  close(): void
}

/** One temporary, isolated ClickHouse engine. Never connects to a configured server. */
export function embedded(bindings: Binding[]) {
  let Session: new () => Session

  try {
    Session = createRequire(resolve('package.json'))('chdb').Session
  } catch {
    throw new Error('Install chdb as a dev dependency in this project')
  }

  if (!bindings.length || new Set(bindings.map((b) => new URL(b.clickhouse).origin)).size > 1) {
    throw new Error('embedded_requires_one_server')
  }
  const session = new Session()
  const tables = new Set<string>()
  const query = (sql: string) => session.query(sql, 'JSONEachRow')

  try {
    query("SET date_time_input_format='best_effort'")

    for (const b of bindings) {
      const name = tableName(b)
      if (tables.has(name)) {
        continue
      }
      query('CREATE DATABASE IF NOT EXISTS ' + sqlName(b.database))
      query(ddl(b))
      tables.add(name)
    }
  } catch (error) {
    session.close()
    throw error
  }

  const store = (binding: Binding): Store => {
    const table = tableName(binding)
    if (!tables.has(table)) {
      throw new Error('unknown_local_table')
    }

    return {
      async insert(rows) {
        if (rows.length) {
          try {
            query(
              'INSERT INTO ' +
                table +
                ' FORMAT JSONEachRow\n' +
                rows.map((row) => JSON.stringify(row)).join('\n'),
            )
          } catch (error) {
            throw Object.assign(new Error('insert_failed'), { kind: classify(error) })
          }
        }
      },
      async query(sql) {
        return query(sql)
      },
      async ping() {
        return true
      },
    }
  }

  return { store, close: () => session.close() }
}

/** Start a loopback-only collector with a temporary database for this process. */
export async function startDev(config: Config, port = 3221) {
  const db = embedded(resolveConfig(config))
  const server = createServer()
  const host = '127.0.0.1'
  let app: ReturnType<typeof createFloven> | undefined
  let closing: Promise<void> | undefined

  async function shutdown() {
    if (server.listening) {
      server.closeIdleConnections?.()
      await new Promise<void>((done) => server.close(() => done()))
    }

    try {
      await app?.close()
    } finally {
      db.close()
    }
  }

  function close() {
    return (closing ??= shutdown())
  }

  try {
    app = createFloven(config, { store: db.store })
    await new Promise<void>((ready, fail) => {
      server.once('error', fail)
      server.listen(port, host, () => {
        server.off('error', fail)
        ready()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('missing_dev_address')
    }
    const origin = 'http://' + host + ':' + address.port
    server.on('request', serveWeb(app.fetch, origin))

    return { origin, close }
  } catch (error) {
    await close()
    throw error
  }
}
