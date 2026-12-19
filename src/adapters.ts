import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

type FetchHandler = (
  request: Request,
  context: { clientAddress?: string },
) => Response | Promise<Response>

export function serveWeb(fetch: FetchHandler, origin: string) {
  const base = new URL(origin).origin

  return async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    if (!incoming.url?.startsWith('/')) {
      outgoing.writeHead(400).end()

      return
    }
    const abort = new AbortController()
    const disconnect = () => {
      if (!outgoing.writableFinished) {
        abort.abort()
      }
    }
    outgoing.once('close', disconnect)

    try {
      const headers = new Headers()

      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!)
      }

      const method = incoming.method ?? 'GET'
      const init: RequestInit & { duplex?: 'half' } = { method, headers, signal: abort.signal }
      if (method !== 'GET' && method !== 'HEAD') {
        init.body = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>
        init.duplex = 'half'
      }

      const request = new Request(base + incoming.url, init)
      const response = await fetch(request, { clientAddress: incoming.socket.remoteAddress })
      const responseHeaders: Record<string, string | string[]> = Object.create(null)
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value
      })
      const cookies = response.headers.getSetCookie?.()
      if (cookies?.length) {
        responseHeaders['set-cookie'] = cookies
      }
      outgoing.writeHead(response.status, responseHeaders)
      if (response.body && method !== 'HEAD') {
        const body = response.body as unknown as NodeReadableStream<Uint8Array>
        await pipeline(Readable.fromWeb(body), outgoing)
      } else {
        outgoing.end()
        await response.body?.cancel()
      }
    } catch {
      if (outgoing.headersSent) {
        outgoing.destroy()
      } else if (!outgoing.destroyed) {
        outgoing.writeHead(500).end()
      }
    } finally {
      outgoing.off('close', disconnect)
    }
  }
}

/** Hono adapter, optionally supplying a trusted peer address from the host. */
export function hono(handler: FetchHandler) {
  return (context: { req: { raw: Request } }, peer?: unknown) =>
    handler(context.req.raw, { clientAddress: typeof peer === 'string' ? peer : undefined })
}

/** Register this hook as onRequest on the dedicated Fastify route before body parsing. */
export function fastify(handler: FetchHandler, origin: string) {
  const serve = serveWeb(handler, origin)

  return async (request: { raw: IncomingMessage }, reply: { raw: ServerResponse; hijack(): void }) => {
    reply.hijack()
    await serve(request.raw, reply.raw)
  }
}

export const elysia = (handler: FetchHandler) => (context: { request: Request }) => handler(context.request, {})
export const next = (handler: FetchHandler) => (request: Request) => handler(request, {})

/** Nuxt/Nitro calls the host's toWebRequest so no h3 dependency is needed in Floven. */
export const nuxt = <Event>(handler: FetchHandler, toRequest: (event: Event) => Request) =>
  (event: Event) => handler(toRequest(event), {})

export const bun = (handler: FetchHandler) =>
  (request: Request, server: { requestIP(request: Request): { address: string } | null }) =>
    handler(request, { clientAddress: server.requestIP(request)?.address })
