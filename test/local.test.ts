import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Resolve the optional native dependency from an isolated consumer directory.
test('dev serves only the collector on loopback and drains writes before closing the session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'floven-dev-'))
  const modulePath = (name: string) =>
    JSON.stringify(fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url)))

  try {
    await mkdir(join(dir, 'node_modules/chdb'), { recursive: true })
    await writeFile(
      join(dir, 'node_modules/chdb/index.js'),
      `
      exports.Session = class {
        query(sql) {
          if (sql.startsWith('INSERT INTO')) console.log('inserted', JSON.parse(sql.split('\\n')[1]).event_name)
          return ''
        }
        close() { console.log('closed') }
      }
    `,
    )
    await writeFile(
      join(dir, 'run.ts'),
      `
      import { startDev } from ${modulePath('local')}
      import { defineChannel } from ${modulePath('channel')}
      const channel = defineChannel('page', { retention: '3d', events: { opened: {} } })
      const dev = await startDev({
        target: 'local', clickhouse: 'http://127.0.0.1:1', database: 'test',
        channels: [channel.public('/events')],
      }, 0)
      try {
        console.log(new URL(dev.origin).hostname, (await fetch(dev.origin)).status)
        await channel.tracker({ endpoint: dev.origin + '/events' })('opened', {})
      } finally {
        await Promise.all([dev.close(), dev.close()])
      }
    `,
    )
    const processResult = await Bun.$`${process.execPath} run.ts`.cwd(dir).quiet().text()
    expect(processResult.trim().split('\n')).toEqual(['127.0.0.1 404', 'inserted opened', 'closed'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
