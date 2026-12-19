import { defineConfig, resolveConfig } from 'floven'
import { ddl, defaultPrivacySchemaPolicy, verifyMigrations } from 'floven/schema'
import { product } from './product'

const policy = defaultPrivacySchemaPolicy({ maxTtlDays: 180 })
const [binding] = resolveConfig(
  defineConfig({
    target: 'local',
    clickhouse: 'http://127.0.0.1:8123',
    database: 'analytics',
    policy,
    channels: [product],
  }),
)

verifyMigrations([{ id: '0001_init', sql: ddl(binding!) }], policy)
