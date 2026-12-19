import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

type FetchHandler = (
  request: Request,
  context: { clientAddress?: string },
) => Promise<Response>

export function serveWeb(fetch: FetchHandler, origin: string) {
  return async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    try {
      const headers = new Headers()

      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!)
      }

      const method = incoming.method ?? 'GET'
      const init: RequestInit & { duplex?: 'half' } = { method, headers }
      if (method !== 'GET' && method !== 'HEAD') {
        init.body = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>
        init.duplex = 'half'
      }

      const request = new Request(origin + incoming.url, init)
      const response = await fetch(request, { clientAddress: incoming.socket.remoteAddress })
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      if (response.body) {
        const body = response.body as unknown as NodeReadableStream<Uint8Array>
        await pipeline(Readable.fromWeb(body), outgoing)
      } else {
        outgoing.end()
      }
    } catch {
      if (outgoing.headersSent) {
        outgoing.destroy()
      } else {
        outgoing.writeHead(500).end()
      }
    }
  }
}
