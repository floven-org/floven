import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const channel = `import { defineChannel, prop } from '@floven/sdk'

export const product = defineChannel('product', {
  retention: '30d',
  events: {
    feature_used: {
      feature: prop.enum(['share', 'export']),
      duration: prop.duration('ms'),
    },
  },
})
`

const config = `import { defineConfig } from '@floven/sdk'
import { events, count, avg } from '@floven/sdk/metrics'
import { product } from './floven.events'

const e = events(product)
export default defineConfig({
  target: 'local',
  clickhouse: process.env.CLICKHOUSE_URL ?? 'http://127.0.0.1:8123',
  database: 'analytics',
  channels: [product.public('/v1/events')],
  metrics: {
    uses: count(e.feature_used),
    meanDuration: avg(e.feature_used, 'duration'),
  },
})
`

const adapters = {
  bun: "import { bun } from '@floven/sdk/adapters'\nexport const server = Bun.serve({ port: 3221, fetch: bun(service.fetch) })",
  node: "import { createServer } from 'node:http'\nimport { serveWeb } from '@floven/sdk/adapters'\nexport const server = createServer(serveWeb(service.fetch, 'http://localhost:3221')).listen(3221)",
  hono: "import { hono } from '@floven/sdk/adapters'\nimport { Hono } from 'hono'\nexport const app = new Hono().all('/v1/events', hono(service.fetch))",
  fastify:
    "import Fastify from 'fastify'\nimport { fastify } from '@floven/sdk/adapters'\nexport const app = Fastify()\napp.route({ method: ['POST','OPTIONS'], url: '/v1/events', onRequest: fastify(service.fetch, 'http://localhost:3221'), handler: async () => {} })\napp.addHook('onClose', () => service.close())",
  elysia:
    "import { Elysia } from 'elysia'\nimport { elysia } from '@floven/sdk/adapters'\nexport const app = new Elysia().all('/v1/events', elysia(service.fetch), { parse: 'none' })",
  next: "import { next } from '@floven/sdk/adapters'\n// Re-export POST and OPTIONS in app/v1/events/route.ts\nexport const POST = next(service.fetch)\nexport const OPTIONS = POST",
  nuxt: "import { nuxt } from '@floven/sdk/adapters'\nimport { defineEventHandler, toWebRequest } from 'h3'\n// Re-export the default handler from server/routes/v1/events.ts\nexport default defineEventHandler(nuxt(service.fetch, toWebRequest))",
}

async function detect(dir: string) {
  let pkg

  try {
    pkg = JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }

  const installed = { ...pkg?.dependencies, ...pkg?.devDependencies }

  for (const key of ['next', 'nuxt', 'elysia', 'hono', 'fastify'] as const) {
    if (installed[key]) {
      return key
    }
  }

  if (typeof pkg?.packageManager === 'string') {
    return pkg.packageManager.startsWith('bun@') ? 'bun' : 'node'
  }
  if (installed['@types/bun']) {
    return 'bun'
  }

  try {
    await readFile(resolve(dir, 'bun.lock'))

    return 'bun'
  } catch {
    return process.versions.bun ? 'bun' : 'node'
  }
}

const workflow = `name: Floven contract review
on: [pull_request]
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
          fetch-depth: 0
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile --ignore-scripts
      - name: Compare with the base contract
        env:
          BASE: ${'\x24'}{{ github.event.pull_request.base.sha }}
        run: |
          git show "$BASE:floven.snapshot.json" > "$RUNNER_TEMP/base.json"
          ./node_modules/.bin/floven diff --against "$RUNNER_TEMP/base.json" > "$RUNNER_TEMP/diff.json" || status=$?
          echo '### Floven contract review' >> "$GITHUB_STEP_SUMMARY"
          sed 's/^/    /' "$RUNNER_TEMP/diff.json" >> "$GITHUB_STEP_SUMMARY"
          exit "${'\x24'}{status:-0}"
`

/** Prepare editable examples in the project root, preserving every existing file. */
export async function init(dir: string, framework?: string, ci = false) {
  const key = framework ?? (await detect(dir))
  if (!Object.hasOwn(adapters, key)) {
    throw new Error('unknown_framework')
  }
  const adapter = adapters[key as keyof typeof adapters]
  const files: Record<string, string> = {
    'floven.events.ts': channel,
    'floven.config.ts': config,
    'floven.server.ts':
      "import { createFloven } from '@floven/sdk/http'\nimport config from './floven.config'\nexport const service = createFloven(config)\n" +
      adapter +
      '\n',
    'floven.send.ts':
      "import { product } from './floven.events'\nconst track = product.tracker({ endpoint: 'http://127.0.0.1:3221/v1/events' })\nawait track('feature_used', { feature: 'share', duration: 240 })\n",
  }
  await mkdir(dir, { recursive: true })
  if (ci) {
    files['.github/workflows/floven.yml'] = workflow
    await mkdir(resolve(dir, '.github/workflows'), { recursive: true })
  }
  const written: string[] = []
  const preserved: string[] = []

  for (const [name, source] of Object.entries(files)) {
    try {
      await writeFile(resolve(dir, name), source, { flag: 'wx' })
      written.push(name)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      preserved.push(name)
    }
  }

  return {
    framework: key,
    written,
    preserved,
    next: ['bun add -d chdb', 'npx floven dev', 'bun floven.send.ts'],
    ...(ci && { baseline: 'floven describe > floven.snapshot.json' }),
  }
}
