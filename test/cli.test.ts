import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const channelModule = JSON.stringify(fileURLToPath(new URL('../src/channel.ts', import.meta.url)))
const metricsModule = JSON.stringify(fileURLToPath(new URL('../src/metrics/index.ts', import.meta.url)))
const clickhouse = process.env.FLOVEN_TEST_CLICKHOUSE_URL

async function run(cwd: string, ...args: string[]) {
  const envFile = args[0]?.startsWith('--env-file=') ? [args.shift()!] : []
  const child = Bun.spawn([process.execPath, ...envFile, cli, ...args, '--json'], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { code, stdout, stderr, report: JSON.parse(stdout || stderr) }
}

async function temp(runTest: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'floven-cli-'))

  try {
    await runTest(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const source = (url: string, database: string) => `
import { defineChannel, prop } from ${channelModule}
import { count, events, formula, metricRef, gt } from ${metricsModule}
const first = defineChannel('search', {
  retention: '30d',
  events: { Used: { feature: prop.enum(['share', 'export']), score: prop.int({ min: 0, max: 10 }) } },
})
const second = defineChannel('exports', {
  retention: '30d',
  events: { Done: {} },
})
const e = events(first)
const f = events(second)
export default {
  target: 'local', clickhouse: ${JSON.stringify(url)}, database: ${JSON.stringify(database)},
  channels: [first.public('/search'), second.public('/export')],
  metrics: {
    total: count(e.Used.where({ feature: 'share' })),
    funnelCount: formula(metricRef('total'), '+', count(f.Done)),
    combined: formula(metricRef('funnelCount'), '+', count(e.Used.where(gt('score', 2)))),
  },
}
`

test('CLI diagnostics hide credentials, SQL, and endpoints', async () =>
  temp(async (dir) => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response(
          'Code: 516. DB::Exception: private-response. (AUTHENTICATION_FAILED) (version 26.1.1.1)',
          {
            status: 403,
            headers: { 'X-ClickHouse-Exception-Code': '516' },
          },
        )
      },
    })
    const cases = [
      ['schema.plan', ['schema', 'plan']],
      ['schema.live-verify', ['schema', 'live-verify']],
      ['query.run', ['query', 'total', '--run']],
    ] as const
    const verify = async (error: string) => {
      for (const [stage, args] of cases) {
        const result = await run(dir, ...args)
        expect(result.code).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.report).toEqual({
          version: 1,
          ok: false,
          error,
          stage,
          hint: expect.any(String),
        })

        for (const secret of ['private-', 'SELECT', 'http://', '127.0.0.1']) {
          expect(result.stderr).not.toContain(secret)
        }
      }
    }

    try {
      await writeFile(
        join(dir, 'floven.config.ts'),
        source(`http://private-user:private-password@127.0.0.1:${server.port}`, 'analytics'),
      )
      await verify('clickhouse_authentication_failed')
    } finally {
      await server.stop(true)
    }

    await verify('clickhouse_unreachable')
  }),
20000,
)

test('init creates editable files once and skips existing files', async () =>
  temp(async (dir) => {
    await writeFile(join(dir, 'floven.events.ts'), 'original')
    const first = await run(dir, 'init', '--framework', 'node', '--ci')
    expect(first.code).toBe(0)
    expect(first.report.preserved).toEqual(['floven.events.ts'])
    expect(first.report.written).toContain('.github/workflows/floven.yml')
    expect(await readFile(join(dir, 'floven.events.ts'), 'utf8')).toBe('original')
    expect((await run(dir, 'init', '--framework', 'node', '--ci')).report.written).toEqual([])
    const nested = await run(dir, 'init', '--framework', 'node', '--dir', 'nested/project')
    expect(nested.code).toBe(0)
    expect(nested.report.next).toContain('npx floven dev')
    expect(await readFile(join(dir, 'nested/project/floven.config.ts'), 'utf8')).toContain(
      'defineConfig',
    )
  }))

test('CLI named SQL preview and impact reports use the entire app without ClickHouse', async () =>
  temp(async (dir) => {
    await writeFile(join(dir, 'floven.config.ts'), source('http://127.0.0.1:1', 'analytics'))
    const query = await run(dir, 'query', 'combined', '--channel', 'search', '--last', '7d')
    expect(query.code).toBe(0)
    expect(query.report.sql).toContain('analytics')
    expect(query.report.sql).toContain('search')
    expect(query.report.sql).toContain('exports')
    const explanation = await run(dir, 'explain', 'combined')
    expect(explanation.code).toBe(0)
    expect(explanation.report.references).toEqual(['funnelCount', 'total'])
    expect(explanation.report.sources[0].fields).toEqual([{ key: 'feature' }, { key: 'score' }])
    expect(explanation.stdout).not.toContain('share')
    const previous = (await run(dir, 'describe')).report
    await writeFile(join(dir, 'full.json'), JSON.stringify(previous))
    const check = await run(dir, 'check', '--channel', 'search', '--against', 'full.json')
    expect(check.report.issues).toEqual([])
    expect(check.code).toBe(0)
    previous.channels[0].metrics.total.step.filters.feature = 'export'
    await writeFile(join(dir, 'before.json'), JSON.stringify(previous))
    const result = await run(dir, 'diff', '--against', 'before.json')
    expect(result.code).toBe(0)
    expect(result.report.issues).toContainEqual({
      path: 'default.search.metrics.total',
      code: 'metric_changed',
      impact: 'review',
      affected: ['default.combined', 'default.funnelCount', 'default.total'],
    })
  }))

test.skipIf(!clickhouse)('CLI doctor, estimate, and pull use isolated ClickHouse metadata', async () =>
  temp(async (dir) => {
    const isolated = new URL(clickhouse!)
    if (
      !['http:', 'https:'].includes(isolated.protocol) ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(isolated.hostname)
    ) {
      throw new Error('FLOVEN_TEST_CLICKHOUSE_URL must be a loopback ClickHouse HTTP endpoint')
    }
    const database = 'floven_cli_' + randomUUID().replaceAll('-', '')
    const sql = async (command: string) => {
      const response = await fetch(isolated, { method: 'POST', body: command })
      if (!response.ok) {
        throw new Error(await response.text())
      }

      return response.text()
    }
    await writeFile(join(dir, 'floven.config.ts'), source(isolated.toString(), database))

    try {
      const pushed = await run(dir, 'push')
      expect(pushed.code).toBe(0)
      const changed = new URL(isolated)
      const password = randomUUID()
      changed.username ||= 'default'
      changed.password = password
      await writeFile(join(dir, 'floven.config.ts'), source(changed.toString(), database)
        .replace('clickhouse: ', 'clickhouse: process.env.FLOVEN_CLI_FIXTURE_URL ?? '))

      try {
        const denied = await run(dir, 'schema', 'live-verify')
        expect(denied.code).toBe(1)
        expect(denied.report.error).toBe('clickhouse_authentication_failed')
        expect(denied.stderr).not.toContain(password)
        await writeFile(join(dir, 'fixture.env'), 'FLOVEN_CLI_FIXTURE_URL=' + isolated.href)
        const live = await run(dir, '--env-file=fixture.env', 'schema', 'live-verify')
        expect(live.code).toBe(0)
      } finally {
        await writeFile(join(dir, 'floven.config.ts'), source(isolated.toString(), database))
      }

      const doctor = await run(dir, 'doctor', '--channel', 'search')
      expect(doctor.code).toBe(0)
      expect(doctor.report.targets[0].checks).toEqual({
        connection: 'ok',
        schema: 'ok',
        select: 'ok',
        insert: 'ok',
      })
      const empty = await run(dir, 'estimate', '--events-per-day', '100', '--channel', 'search')
      expect(empty.report.targets[0]).toMatchObject({
        status: 'unknown',
        reason: 'no_active_rows',
        estimatedDiskBytes: null,
      })
      await sql(
        `INSERT INTO ${database}.search SELECT 'do-not-print', 'Used', now64(3), now64(3), 'production', map('private', 'secret')`,
      )
      const estimate = await run(dir, 'estimate', '--events-per-day', '100', '--channel', 'search')
      expect(estimate.code).toBe(0)
      expect(estimate.report.targets[0].measured.rows).toBe('1')
      expect(estimate.report.targets[0].measured.compressionRatio).toBeGreaterThan(0)
      expect(BigInt(estimate.report.targets[0].estimatedDiskBytes)).toBe(
        BigInt(estimate.report.targets[0].measured.diskBytes) * 3000n,
      )
      await sql(`CREATE TABLE ${database}.custom (id UInt64) ENGINE = MergeTree ORDER BY id`)
      const pull = await run(dir, 'pull', '--out', 'inventory.json')
      expect(pull.code).toBe(0)
      expect(
        pull.report.databases[0].tables.map((table: { name: string; support: string }) => [
          table.name,
          table.support,
        ]),
      ).toEqual([
        ['custom', 'custom'],
        ['exports', 'supported'],
        ['search', 'supported'],
      ])
      expect(pull.stdout).not.toContain('secret')
      expect(pull.stdout).not.toContain('do-not-print')
      expect((await run(dir, 'pull', '--out', 'inventory.json')).report.error).toBe('output_exists')
      expect(JSON.parse(await readFile(join(dir, 'inventory.json'), 'utf8'))).toEqual(pull.report)
      await sql(`ALTER TABLE ${database}.search ADD COLUMN extra UInt8`)
      const mismatch = await run(dir, 'schema', 'live-verify')
      expect(mismatch.code).toBe(1)
      expect(mismatch.report.error).toBe('schema_mismatch')
      const drift = await run(dir, 'doctor', '--channel', 'search')
      expect(drift.code).toBe(1)
      expect(drift.report.targets[0].checks.schema).toBe('failed')
    } finally {
      await sql(`DROP DATABASE IF EXISTS ${database} SYNC`)
    }
  }),
30000,
)
