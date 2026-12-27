import { resolveDefinition } from './metrics/resolve.js'
import { stepsOf } from './metrics/types.js'
import { identifier } from './channel.js'
import type { AppConfig, Binding, Config, Route } from './model.js'
import { defaultPrivacySchemaPolicy } from './schema/policy.js'

/** Identity helper providing type inference for `floven.config.ts`. */
export function defineConfig<const C extends Config>(config: C): C {
  return config
}

function routeCheck(route: Route, paths: Set<string>) {
  const { path } = route
  if (!/^\/[A-Za-z0-9/_-]*$/.test(path) || paths.has(path)) {
    throw new Error('invalid_or_duplicate_route')
  }
  paths.add(path)
  if (route.mode !== 'public' && route.mode !== 'bearer') {
    throw new Error('invalid_route')
  }
  if (route.mode === 'bearer') {
    if (!route.token?.trim()) {
      throw new Error('missing_bearer_token')
    }
    if (!/^[^\s,]+$/.test(route.token)) {
      throw new Error('invalid_bearer_token')
    }
  }
  if (route.acknowledgement !== undefined && !['queued', 'written', 'durable'].includes(route.acknowledgement)) {
    throw new Error('invalid_acknowledgement')
  }

  for (const n of [route.rateLimit, route.bodyLimit, route.maxEvents]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0)) {
      throw new Error('invalid_route_limit')
    }
  }
}

/** Returns a canonical storage key for a binding's ClickHouse origin, database, and table. */
export function location(b: Binding) {
  return JSON.stringify([new URL(b.clickhouse).origin, b.database, b.table])
}

/** Validates a project config and resolves all app-channel bindings. */
export function resolveConfig(config: Config): Binding[] {
  if ('apps' in config && ('channels' in config || 'database' in config || 'clickhouse' in config)) {
    throw new Error('mixed_app_configuration')
  }
  const apps: Record<string, AppConfig> = 'apps' in config ? config.apps : { default: config }
  const paths = new Set(['/health', '/livez', '/ready', '/readyz', '/metrics'])
  const targets = new Map<string, Binding>()
  const bindings: Binding[] = []

  for (const [app, settings] of Object.entries(apps)) {
    identifier(app)
    const {
      database,
      clickhouse,
      channels,
      tables = {},
      policy = defaultPrivacySchemaPolicy(),
      target = 'live',
    } = settings
    identifier(database)
    let url: URL

    try {
      url = new URL(clickhouse)
    } catch {
      throw new Error('missing_or_invalid_clickhouse_url')
    }

    if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash || url.pathname !== '/') {
      throw new Error('expected_clickhouse_origin')
    }
    if (!['local', 'live'].includes(target)) {
      throw new Error('invalid_target')
    }
    if (target === 'local' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('local_target_requires_loopback')
    }
    const names = new Set<string>()
    const metricsByChannel = new Map<string, NonNullable<Binding['metrics']>>()

    for (const [name, metric] of Object.entries(settings.metrics ?? {})) {
      const channel = stepsOf(resolveDefinition(settings.metrics!, metric))[0]?.channel
      if (!channel) {
        throw new Error('missing_metric_event')
      }
      metricsByChannel.set(channel, { ...metricsByChannel.get(channel), [identifier(name)]: metric })
    }

    for (const entry of channels) {
      const channel = 'channel' in entry ? entry.channel : entry
      const route = 'route' in entry ? entry.route : undefined
      if (route) {
        routeCheck(route, paths)
      }
      const name = identifier(channel.name)
      if (names.has(name)) {
        throw new Error('duplicate_channel')
      }
      names.add(name)
      const tableSpec = tables[name] ?? name
      const shared = typeof tableSpec !== 'string'
      const table = identifier(shared ? tableSpec.name : tableSpec)
      if (shared && tableSpec.shared !== true) {
        throw new Error('shared_requires_opt_in')
      }
      const retentionKeys = Object.keys(channel.retention)
      let defaultRetentionClass: string | undefined
      if (Object.hasOwn(channel.retention, 'production')) {
        defaultRetentionClass = 'production'
      } else if (retentionKeys.length === 1) {
        defaultRetentionClass = retentionKeys[0]
      }

      const retentionClass = settings.retentionClass ?? defaultRetentionClass
      if (!retentionClass || !Object.hasOwn(channel.retention, retentionClass)) {
        throw new Error('invalid_retention_class')
      }

      for (const [key, value] of Object.entries(channel.delivery ?? {})) {
        if (value === undefined) {
          continue
        }
        if (
          key === 'adaptive'
            ? typeof value !== 'boolean'
            : !Number.isSafeInteger(value) ||
              Number(value) < 0 ||
              (['capacity', 'batchSize', 'flushIntervalMs', 'timeoutMs', 'circuitThreshold'].includes(
                key,
              ) &&
                !value)
        ) {
          throw new Error('invalid_delivery_setting')
        }
      }

      const fields = Object.values(channel.describe().events).flatMap((shape) => Object.values(shape))
      if (
        fields.some((f) => f.protection === 'hash') &&
        (!settings.hashKey || settings.hashKey.length < 32)
      ) {
        throw new Error('missing_hash_key')
      }
      const binding = {
        hashKey: settings.hashKey,
        metrics: metricsByChannel.get(name),
        app,
        database,
        table,
        clickhouse,
        shared,
        channel,
        target,
        policy,
        route,
        retentionClass,
      }
      const key = location(binding)
      const other = targets.get(key)
      if (other) {
        if (!shared || !other.shared) {
          throw new Error('storage_collision')
        }
        const spec = (b: Binding) =>
          JSON.stringify([b.channel.describe(), b.channel.schema, b.policy, b.target])
        if (other.app === app || spec(binding) !== spec(other) || other.channel.row !== channel.row) {
          throw new Error('incompatible_shared_table')
        }
      }
      targets.set(key, binding)
      bindings.push(binding)
    }

    if ([...metricsByChannel.keys()].some((name) => !names.has(name))) {
      throw new Error('unbound_metric_channel')
    }
    if (!names.size || Object.keys(tables).some((k) => !names.has(k))) {
      throw new Error('invalid_channel_configuration')
    }
  }

  if (!bindings.length) {
    throw new Error('missing_apps')
  }

  return bindings
}
