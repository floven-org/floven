#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createJiti } from 'jiti'
import { check, describe, inspect, type Fixture, type Snapshot } from './check.js'
import { generateClients } from './codegen/index.js'
import { location, resolveConfig } from './config.js'
import { diff, explain } from './impact.js'
import { init } from './init.js'
import { startDev } from './local.js'
import type { Binding, Config, Store } from './model.js'
import { doctor, estimate, pull } from './operations.js'
import { runSchema } from './schema/index.js'
import { analytics, type Duration, type Interval } from './metrics/index.js'
import { createStore } from './store.js'

const string = { type: 'string' } as const
const bool = { type: 'boolean' } as const
const options = {
  config: string,
  app: string,
  channel: string,
  input: string,
  now: string,
  out: string,
  target: string,
  against: string,
  fixtures: string,
  dir: string,
  framework: string,
  ci: bool,
  port: string,
  'events-per-day': string,
  json: bool,
  help: bool,
  last: string,
  'group-by': string,
  interval: string,
  compare: bool,
  run: bool,
  baseline: bool,
  'allow-ttl-shortening': bool,
}

const jsonFile = async (path: string) => JSON.parse(await readFile(resolve(path), 'utf8'))

const hints = {
  clickhouse_authentication_failed: 'Check credentials and load the same environment as the server.',
  clickhouse_unreachable: 'Check the configured host, port and network connection.',
  schema_mismatch: 'Review the deployed schema and migration history before applying changes.',
  operation_failed: 'Check the ClickHouse configuration and server logs.',
}

class LiveError extends Error {
  constructor(readonly stage: string, readonly key: keyof typeof hints) {
    super(key)
  }
}

// Discard driver messages at the boundary. Even plain text responses can contain SQL or secrets.
function liveStore(binding: Binding, stage: string): Store {
  let store: Store

  try {
    store = createStore(binding)
  } catch {
    throw new LiveError(stage, 'operation_failed')
  }

  return {
    ...store,
    async query(sql) {
      try {
        return await store.query(sql)
      } catch (error) {
        const { code, type } = (error ?? {}) as { code?: string | number; type?: string }
        if (['192', '193', '194', '516'].includes(String(code)) || type === 'AUTHENTICATION_FAILED') {
          throw new LiveError(stage, 'clickhouse_authentication_failed')
        }
        if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND',
          'ETIMEDOUT', 'ERR_SOCKET_TIMEOUT', 'EAI_AGAIN', 'EPIPE'].includes(String(code))) {
          throw new LiveError(stage, 'clickhouse_unreachable')
        }
        throw new LiveError(stage, 'operation_failed')
      }
    },
  }
}

const knownCommands = new Set([
  'init',
  'dev',
  'doctor',
  'estimate',
  'pull',
  'diff',
  'explain',
  'push',
  'generate',
  'migrate',
  'schema',
  'describe',
  'inspect',
  'check',
  'codegen',
  'query',
])

let compactJson = process.argv.includes('--json')

async function main() {
  const {
    values: v,
    positionals: [cmd, arg, ...rest],
  } = parseArgs({ allowPositionals: true, options })
  compactJson = Boolean(v.json)
  if (!cmd || v.help) {
    console.log(`floven init [--framework NAME] [--dir PATH] [--ci]
floven dev [--port 3221]
floven doctor | estimate --events-per-day COUNT | pull [--out FILE]
floven diff --against SNAPSHOT [--fixtures FILE] | explain NAME
floven push | generate | migrate [--app NAME] [--config FILE] [--dir migrations]
floven schema verify | plan | live-verify | apply
floven describe | inspect EVENT --input FILE [--now ISO] | check [--against SNAPSHOT] [--fixtures FILE]
floven codegen --target all --out generated
floven query NAME [--last 7d] [--group-by FIELD] [--interval day] [--compare] [--run]
Use --json for machine-readable reports. Live writes require explicit authorization.`)

    return
  }
  if (rest.length || Boolean(arg) !== ['schema', 'inspect', 'query', 'explain'].includes(cmd)) {
    throw new Error('invalid_arguments')
  }
  if (!knownCommands.has(cmd)) {
    throw new Error('unknown_command')
  }
  if (cmd === 'init') {
    return { version: 1, ...(await init(v.dir ?? '.', v.framework, v.ci)) }
  }
  if ((cmd === 'dev' && (v.app || v.channel)) || (['pull', 'diff'].includes(cmd) && v.channel)) {
    throw new Error('invalid_arguments')
  }
  if (cmd === 'diff' && !v.against) {
    throw new Error('missing_snapshot')
  }
  const loader = createJiti(import.meta.url, { moduleCache: false, fsCache: false })
  let config: Config

  try {
    config = (await loader.import(resolve(v.config ?? 'floven.config.ts'), {
      default: true,
    })) as Config
  } catch {
    throw new Error('config_import_failed')
  }

  if (cmd === 'dev') {
    const port = v.port === undefined ? 3221 : Number(v.port)
    if (
      (v.port !== undefined && !/^\d+$/.test(v.port)) ||
      !Number.isSafeInteger(port) ||
      port < 0 ||
      port > 65535
    ) {
      throw new Error('invalid_port')
    }
    const dev = await startDev(config, port)
    const untilClosed = new Promise<void>((done, fail) => {
      let closing = false
      const shutdown = () => {
        if (closing) {
          return
        }
        closing = true
        void dev
          .close()
          .then(done, fail)
          .finally(() => {
            process.off('SIGINT', shutdown)
            process.off('SIGTERM', shutdown)
          })
      }
      process.on('SIGINT', shutdown)
      process.on('SIGTERM', shutdown)
    })
    console.log(emit({ version: 1, origin: dev.origin }))
    await untilClosed

    return
  }
  const all = resolveConfig(config)
  const action = cmd === 'schema' ? arg! : cmd
  const schemaCommand =
    cmd === 'schema'
      ? ['verify', 'live-verify', 'plan', 'apply'].includes(action)
      : ['push', 'generate', 'migrate'].includes(cmd)
  const write = ['push', 'migrate', 'generate', 'apply'].includes(action)
  if (
    !v.app &&
    (write || ['codegen', 'query', 'explain'].includes(cmd)) &&
    new Set(all.map((b) => b.app)).size > 1
  ) {
    throw new Error('select_app')
  }
  let selected = all.filter(
    (b) => (!v.app || b.app === v.app) && (!v.channel || b.channel.name === v.channel),
  )
  if (!selected.length) {
    throw new Error('unknown_app_or_channel')
  }
  if (cmd === 'query' || cmd === 'explain') {
    const binding = selected.find((b) => b.metrics && Object.hasOwn(b.metrics, arg!))
    if (!binding) {
      throw new Error('unknown_metric')
    }
    const sources = all.filter((b) => b.app === binding.app)
    if (cmd === 'explain') {
      return { version: 1, ...explain(sources, arg!) }
    }
    const now = new Date(v.now ?? Date.now())
    let query = analytics(sources, () => now).query(arg!)
    if (v.last !== undefined) {
      query = query.last(v.last as Duration)
    }
    if (v['group-by'] !== undefined) {
      query = query.groupBy(...v['group-by'].split(','))
    }
    if (v.interval !== undefined) {
      query = query.interval(v.interval as Interval)
    }
    if (v.compare) {
      query = query.compare('previous')
    }
    if (!v.run) {
      return { version: 1, metric: arg, sql: query.toSQL() }
    }
    const store = liveStore(binding, 'query.run')

    try {
      return { version: 1, metric: arg, rows: await query.run(store) }
    } finally {
      await store.close?.()
    }
  }
  if (cmd === 'describe') {
    return describe(selected)
  }
  if (cmd === 'inspect') {
    if (!v.input) {
      throw new Error('missing_input')
    }

    return inspect(selected, arg!, await jsonFile(v.input), new Date(v.now ?? Date.now()))
  }
  if (cmd === 'doctor' || cmd === 'estimate') {
    const report =
      cmd === 'doctor'
        ? await doctor(selected)
        : await estimate(
          selected,
          /^\d+$/.test(v['events-per-day'] ?? '') ? Number(v['events-per-day']) : NaN,
        )
    if (!report.ok) {
      process.exitCode = 1
    }

    return report
  }
  if (cmd === 'pull') {
    const report = await pull(selected, { store: (b) => liveStore(b, 'pull') })
    if (v.out) {
      try {
        await writeFile(resolve(v.out), emit(report) + '\n', { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('output_exists')
        }
        throw error
      }
    }

    return report
  }
  if (cmd === 'diff' || cmd === 'check') {
    const snapshot: Snapshot | undefined = v.against ? await jsonFile(v.against) : undefined
    if (
      v.against &&
      (snapshot?.version !== 1 ||
        !Array.isArray(snapshot.channels) ||
        snapshot.channels.some((channel) => typeof channel !== 'object' || channel === null))
    ) {
      throw new Error('invalid_snapshot')
    }
    const fixtures: Fixture[] | undefined = v.fixtures ? await jsonFile(v.fixtures) : undefined
    if (
      v.fixtures &&
      (!Array.isArray(fixtures) ||
        fixtures.some((fixture) => typeof fixture !== 'object' || fixture === null))
    ) {
      throw new Error('invalid_fixture')
    }
    const inScope = (app: string, channel: string) =>
      (!v.app || app === v.app) && (!v.channel || channel === v.channel)
    const previous = snapshot && {
      ...snapshot,
      channels: snapshot.channels.filter((channel) => inScope(channel.app, channel.name)),
    }
    const scopedFixtures = Array.isArray(fixtures)
      ? fixtures.filter((fixture) => inScope(fixture.app ?? 'default', fixture.channel))
      : fixtures
    const report =
      cmd === 'diff'
        ? await diff(selected, previous!, scopedFixtures)
        : await check(selected, previous, scopedFixtures, all)
    if (!report.ok) {
      process.exitCode = 1
    }

    return report
  }
  if (cmd === 'codegen') {
    return generateClients(
      selected.map((b) => b.channel.describe()),
      { target: v.target ?? 'all', outDir: v.out ?? 'generated' },
    )
  }
  if (!schemaCommand) {
    throw new Error('unknown_command')
  }
  selected = [...new Map(selected.map((b) => [location(b), b])).values()]
  if (write) {
    console.error(
      JSON.stringify({
        targets: selected.map(({ app, database, table, target }) => ({
          app,
          database,
          table,
          target,
        })),
      }),
    )
  }
  const stage = cmd === 'schema' ? `schema.${action}` : cmd
  const stores: Store[] = []

  try {
    return await runSchema(action as Parameters<typeof runSchema>[0], selected, {
      store: (b) => {
        const store = liveStore(b, stage)
        stores.push(store)

        return store
      },
      dir: v.dir ?? 'migrations',
      env: process.env,
      allowTtlShortening: v['allow-ttl-shortening'],
      baseline: v.baseline,
    })
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Schema drift')) {
      throw new LiveError(stage, 'schema_mismatch')
    }
    throw error
  } finally {
    await Promise.all(stores.map((s) => s.close?.()))
  }
}

const emit = (value: unknown) => JSON.stringify(value, null, compactJson ? 0 : 2)
main()
  .then((result) => {
    if (result !== undefined) {
      console.log(emit(result))
    }
  })
  .catch((error) => {
    process.exitCode = 1
    if (error instanceof LiveError) {
      console.error(emit({ version: 1, ok: false, error: error.key, stage: error.stage, hint: hints[error.key] }))

      return
    }
    const message = String(error?.message)
    const code =
      error?.code || !/^[a-zA-Z0-9_. /:-]{1,200}$/.test(message) ? 'operation_failed' : message
    console.error(emit({ version: 1, ok: false, error: code }))
  })
