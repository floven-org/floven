import { expect, test } from 'bun:test'
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { defineChannel, prop } from '../src/channel.js'
import { generateClients } from '../src/codegen/index.js'

const search = {
  name: 'search',
  retention: {},
  events: {
    search_completed: {
      hasResults: { kind: 'boolean' as const },
      count: { kind: 'int' as const, min: 0, max: 10 },
      source: { kind: 'enum' as const, values: ['manual', 'auto'], optional: true },
      bucket: { kind: 'token' as const, pattern: '^[a-z]{1,6}$', optional: true },
    },
  },
}

const vectors = JSON.parse(
  await readFile(new URL('../clients/smoke/vectors.json', import.meta.url), 'utf8'),
)
const { id, occurredAt, properties: source } = vectors.current
const identity = { id, occurredAt }

test('generated TypeScript produces the common envelope and replays bytes across upgrades', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))

  try {
    await generateClients([search], { outDir: root, target: 'all' })
    const modulePath = join(root, 'typescript', 'client.ts')
    const { SearchEvents, EventClient } = await import(modulePath)
    const event = SearchEvents.completed(identity, source)
    expect(JSON.parse(event.body)).toEqual(vectors.current)
    expect(() => SearchEvents.completed(identity, { ...source, query: 'private' })).toThrow(
      'Invalid event properties',
    )
    expect(() => SearchEvents.completed(identity, { ...source, source: null })).toThrow(
      'Invalid event properties',
    )
    expect(() => SearchEvents.completed(identity, { ...source, count: 1.5 })).toThrow(
      'Invalid event properties',
    )
    expect(() => SearchEvents.completed(identity, { ...source, bucket: 'A' })).toThrow(
      'Invalid event properties',
    )
    const oldBody = JSON.stringify(vectors.previous, null, 2)
    let saved = [{ channel: 'search', body: oldBody, queuedAt: 1000 }]
    const queue = {
      load: async () => saved,
      save: async (items: typeof saved) => {
        saved = items
      },
    }
    const sent: string[] = []
    const client = new EventClient({
      queue,
      now: () => 1001,
      send: async (_channel: string, body: string) => {
        sent.push(body)

        return 'accepted'
      },
    })
    expect(await client.track(event)).toBe('queued')
    expect(await client.flush()).toBe(2)
    expect(sent).toEqual([oldBody, event.body])
    await client.track(event)
    await client.setConsent(false)
    expect(saved).toEqual([])
    expect(await client.track(event)).toBe('denied')
    expect(await client.flush()).toBe(0)
    expect((await readdir(root)).sort()).toEqual([
      'contract.json',
      'dart',
      'go',
      'json-schema',
      'kotlin',
      'rust',
      'swift',
      'typescript',
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('generated TypeScript supports erasable syntax and exact optional properties without DOM types', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))

  try {
    await generateClients([search], { outDir: root, target: 'typescript' })
    const program = ts.createProgram([join(root, 'typescript/client.ts')], {
      target: ts.ScriptTarget.ES2022,
      lib: ['lib.es2022.d.ts'],
      types: [],
      strict: true,
      exactOptionalPropertyTypes: true,
      erasableSyntaxOnly: true,
      noEmit: true,
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('go and rust targets generate standalone packages separately and via aliases', async () => {
  const goRoot = await mkdtemp(join(tmpdir(), 'floven-go-'))
  const rustRoot = await mkdtemp(join(tmpdir(), 'floven-rust-'))

  try {
    const goResult = await generateClients([search], { outDir: goRoot, target: 'golang' })
    expect(goResult.files).toEqual(['contract.json', 'go/go.mod', 'go/client.go'])
    expect(await readFile(join(goRoot, 'go/go.mod'), 'utf8')).toContain('module floven.events/events')
    expect(await readFile(join(goRoot, 'go/client.go'), 'utf8')).toContain('func (searchEvents) Completed(')

    const rustResult = await generateClients([search], { outDir: rustRoot, target: 'rs' })
    expect(rustResult.files).toEqual(['contract.json', 'rust/Cargo.toml', 'rust/src/lib.rs'])
    expect(await readFile(join(rustRoot, 'rust/Cargo.toml'), 'utf8')).toContain('name = "floven-events"')
    expect(await readFile(join(rustRoot, 'rust/src/lib.rs'), 'utf8')).toContain('pub mod search_events')
  } finally {
    await rm(goRoot, { recursive: true, force: true })
    await rm(rustRoot, { recursive: true, force: true })
  }
})

test('portable scalar arrays round-trip, enforce bounds, and retain their item schemas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))
  const channel = defineChannel('search', {
    retention: '7d',
    events: {
      search_indexed: {
        tags: prop.array(prop.token('[a-z]+', 6), { maxItems: 2 }),
        ranks: prop.array(prop.int({ min: 1, max: 10 })),
        sources: prop.array(prop.enum(['manual', 'auto'])),
        flags: prop.optional(prop.array(prop.boolean())),
      },
    },
  })

  try {
    await generateClients([channel.describe()], { outDir: root, target: 'all' })
    const { SearchEvents } = await import(join(root, 'typescript', 'client.ts'))
    const properties = vectors.arrays.properties
    const event = JSON.parse(SearchEvents.indexed(identity, properties).body)
    expect(event).toEqual(vectors.arrays)
    expect((await channel.parse(event, new Date(occurredAt))).properties).toEqual(properties)
    const empty = { tags: [], ranks: [], sources: [] }
    expect(JSON.parse(SearchEvents.indexed(identity, empty).body).properties).toEqual(empty)

    for (const invalid of [
      { tags: 'red' }, { tags: ['a', 'b', 'c'] }, { tags: ['A'] }, { tags: ['toolong'] },
      { ranks: [0] }, { ranks: [1.5] }, { sources: ['unknown'] }, { sources: [null] },
      { flags: [1] }, { flags: null }, { flags: Array(65).fill(true) }, { flags: Array(2) },
    ]) {
      expect(() => SearchEvents.indexed(identity, { ...properties, ...invalid })).toThrow(
        'Invalid event properties',
      )
    }

    const schema = JSON.parse(await readFile(join(root, 'json-schema/search.schema.json'), 'utf8'))
    const shape = schema.oneOf[0].properties.properties
    expect(shape.required).toEqual(['tags', 'ranks', 'sources'])
    expect(shape.properties.tags).toMatchObject({
      type: 'array', maxItems: 2, items: { type: 'string', maxLength: 6 },
    })
    expect(shape.properties.ranks.items).toEqual({ type: 'integer', minimum: 1, maximum: 10 })
    expect(shape.properties.sources.items).toEqual({ type: 'string', enum: ['manual', 'auto'] })
    expect(shape.properties.flags).toEqual({ type: 'array', maxItems: 64, items: { type: 'boolean' } })
    const contract = JSON.parse(await readFile(join(root, 'contract.json'), 'utf8'))
    expect(contract.channels[0].events.search_indexed).toEqual(channel.describe().events.search_indexed)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('invalid or nonportable fields fail before writing outputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))

  try {
    for (const field of [
      { kind: 'unknown' } as const,
      { kind: 'token', pattern: '(?<=a)b' } as const,
      { kind: 'array' } as const,
      { kind: 'array', item: { kind: 'boolean' }, maxItems: 0 } as const,
      { kind: 'array', item: { kind: 'boolean' }, maxItems: 257 } as const,
      { kind: 'array', item: { kind: 'token', pattern: '(?<=a)b' } } as const,
      { kind: 'array', item: { kind: 'array', item: { kind: 'boolean' } } } as const,
    ]) {
      const definition = { ...search, events: { search_completed: { field } } }
      await expect(generateClients([definition], { outDir: root, target: 'all' })).rejects.toThrow()
      expect(await readdir(root)).toEqual([])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('JSON Schema describes the closed, versioned network envelope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))

  try {
    await generateClients([search], { outDir: root, target: 'json-schema' })
    const schema = JSON.parse(
      await readFile(join(root, 'json-schema', 'search.schema.json'), 'utf8'),
    )
    expect(schema.oneOf[0].properties.properties.required).toEqual(['hasResults', 'count'])
    expect(schema.oneOf[0].properties.properties.additionalProperties).toBe(false)
    expect(schema.oneOf[0].properties.version.const).toBe(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('custom files can accompany a built-in target and be regenerated', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))

  try {
    const result = await generateClients([search], {
      outDir: root,
      target: 'ts',
      generator: async (descriptions) => {
        expect(descriptions).toEqual([search])

        return [{ path: 'custom/events.txt', source: 'search_completed\n' }]
      },
    })
    expect(result.files).toEqual([
      'contract.json',
      'typescript/client.ts',
      'typescript/package.json',
      'custom/events.txt',
    ])
    expect(await readFile(join(root, 'custom/events.txt'), 'utf8')).toBe('search_completed\n')
    await generateClients([search], {
      outDir: root,
      target: 'ts',
      generator: () => [{ path: 'custom/events.txt', source: 'updated\n' }],
    })
    expect(await readFile(join(root, 'custom/events.txt'), 'utf8')).toBe('updated\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the custom-only target accepts names and fields outside built-in target constraints', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))
  const contract = {
    ...search,
    version: 2,
    events: {
      'search.completed': { code: { kind: 'token' as const, pattern: '(?<=a)b' } },
    },
  }

  try {
    await expect(generateClients([contract], { outDir: root, target: 'custom' })).rejects.toThrow(
      'Custom client target requires a generator',
    )
    const result = await generateClients([contract], {
      outDir: root,
      target: 'custom',
      generator: (descriptions) => [{
        path: 'events.txt',
        source: descriptions.flatMap((channel) => Object.keys(channel.events)).join('\n'),
      }],
    })
    expect(result.files).toEqual(['contract.json', 'events.txt'])
    expect(await readFile(join(root, 'events.txt'), 'utf8')).toBe('search.completed')
    const manifest = JSON.parse(await readFile(join(root, 'contract.json'), 'utf8'))
    expect(manifest.channels).toEqual([{
      name: 'search',
      version: 2,
      events: { 'search.completed': { code: { kind: 'token', pattern: '(?<=a)b', max: 64 } } },
    }])
    expect((await readdir(root)).sort()).toEqual(['contract.json', 'events.txt'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unsafe paths and output collisions fail before generation writes files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))

  try {
    for (const path of ['../escape', '/absolute', 'C:/absolute', 'nested\\escape', 'a//b', 'a/./b', 'NUL.txt']) {
      await expect(generateClients([search], {
        outDir: root,
        generator: () => [{ path, source: '' }],
      })).rejects.toThrow('Unsafe client output path')
    }

    for (const paths of [
      ['CONTRACT.JSON'],
      ['typescript/client.ts'],
      ['typescript'],
      ['contract.json/nested'],
      ['custom/file', 'custom/file'],
      ['custom/file/nested', 'custom/file'],
    ]) {
      await expect(generateClients([search], {
        outDir: root,
        generator: () => paths.map((path) => ({ path, source: '' })),
      })).rejects.toThrow('Client output paths collide')
    }

    expect(await readdir(root)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('generation rejects existing symlinks and hardlinks before writing outputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-codegen-'))
  const outDir = join(root, 'generated')
  const outside = join(root, 'outside')
  const existingFile = join(outside, 'events.txt')

  try {
    await mkdir(outDir)
    await mkdir(outside)
    await writeFile(existingFile, 'original')
    await symlink(outside, join(outDir, 'directory'), 'dir')
    await symlink(existingFile, join(outDir, 'link.txt'), 'file')
    await link(existingFile, join(outDir, 'hardlink.txt'))
    await symlink(outside, join(root, 'linked-root'), 'dir')

    for (const path of ['directory/events.txt', 'link.txt', 'hardlink.txt']) {
      await expect(generateClients([search], {
        outDir,
        target: 'custom',
        generator: () => [{ path, source: 'changed' }],
      })).rejects.toThrow('Unsafe client output path')
    }

    await expect(generateClients([search], {
      outDir: join(root, 'linked-root'),
      target: 'custom',
      generator: () => [],
    })).rejects.toThrow('Unsafe client output path')
    expect(await readFile(existingFile, 'utf8')).toBe('original')
    expect(await readdir(outside)).toEqual(['events.txt'])
    expect((await readdir(outDir)).sort()).toEqual(['directory', 'hardlink.txt', 'link.txt'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('revoking consent clears storage during delivery and blocks grants until erasure succeeds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-consent-'))

  try {
    await generateClients([search], { outDir: root, target: 'typescript' })
    const { SearchEvents, EventClient } = await import(join(root, 'typescript', 'client.ts'))
    const event = SearchEvents.completed(identity, source)

    type Item = { channel: string; body: string; queuedAt: number }

    let items: Item[] = []
    let storageUnavailable = false
    let acknowledge!: (status: string) => void
    let onStart!: () => void
    const sending = new Promise<string>((resolve) => {
      acknowledge = resolve
    })
    const started = new Promise<void>((resolve) => {
      onStart = resolve
    })
    const client = new EventClient({
      send: () => {
        onStart()

        return sending
      },
      queue: {
        load: async () => items,
        save: async (next: Item[]) => {
          if (storageUnavailable) {
            throw new Error('Storage unavailable')
          }
          items = next
        },
      },
    })
    await client.track(event)
    await client.track(event)
    const pending = client.flush()
    await started
    storageUnavailable = true
    await expect(client.setConsent(false)).rejects.toThrow('Storage unavailable')
    await expect(client.setConsent(true)).rejects.toThrow('Storage unavailable')
    expect(await client.track(event)).toBe('denied')
    storageUnavailable = false
    await client.setConsent(true)
    expect(items).toEqual([])
    acknowledge('accepted')
    expect(await pending).toBe(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
