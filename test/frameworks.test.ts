import { expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { bun, elysia, fastify, hono, next, nuxt, serveWeb } from '../src/adapters.js'

test('Web framework adapters forward the original request and available peer address', async () => {
  const request = new Request('http://localhost/events', { method: 'POST', body: 'payload' })
  const response = new Response()
  const peers: (string | undefined)[] = []
  const handler = async (received: Request, context: { clientAddress?: string }) => {
    expect(received).toBe(request)
    peers.push(context.clientAddress)

    return response
  }

  expect(await hono(handler)({ req: { raw: request } }, '192.0.2.1')).toBe(response)
  expect(await hono(handler)({ req: { raw: request } }, {})).toBe(response)
  expect(await elysia(handler)({ request })).toBe(response)
  expect(await next(handler)(request)).toBe(response)
  expect(await nuxt(handler, (event: { request: Request }) => event.request)({ request })).toBe(response)
  expect(await bun(handler)(request, { requestIP: () => ({ address: '192.0.2.2' }) })).toBe(response)
  expect(await bun(handler)(request, { requestIP: () => null })).toBe(response)
  expect(peers).toEqual(['192.0.2.1', undefined, undefined, undefined, undefined, '192.0.2.2', undefined])
})

for (const framework of ['node', 'fastify']) {
  test(framework + ' adapter streams HTTP and resolves the socket peer', async () => {
    const origin = 'http://public.example'
    const handler = async (request: Request, { clientAddress }: { clientAddress?: string }) => {
      expect(request.url).toBe(origin + '/events?one=1')
      expect(request.headers.get('x-forwarded-for')).toBe('192.0.2.1')
      expect(clientAddress).toBe('127.0.0.1')

      return new Response(await request.text(), {
        status: 202,
        headers: [['set-cookie', 'one=1'], ['set-cookie', 'two=2']],
      })
    }
    let hijacked = false
    const hook = fastify(handler, origin + '/')
    const server = createServer(framework === 'node' ? serveWeb(handler, origin + '/') : (request, response) =>
      hook({ raw: request }, { raw: response, hijack() {
        hijacked = true
      } }))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      const address = server.address()
      if (!address || typeof address === 'string') {
        throw new Error('Missing test server address')
      }
      const response = await fetch('http://127.0.0.1:' + address.port + '/events?one=1', {
        method: 'POST',
        headers: { 'x-forwarded-for': '192.0.2.1' },
        body: 'hello',
      })
      expect(response.status).toBe(202)
      expect(await response.text()).toBe('hello')
      expect(response.headers.getSetCookie()).toEqual(['one=1', 'two=2'])
      expect(hijacked).toBe(framework === 'fastify')
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
}
