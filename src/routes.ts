import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { redactSecrets } from './env-scrub.js'
import type { AcpStatusResponse } from './types.js'

interface WebServerLike {
  register?(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
  }): () => void
  verifyDesktop?(req: IncomingMessage): Promise<boolean>
}

export interface AcpStatusProvider {
  getStatus(): Promise<AcpStatusResponse>
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

export function registerAcpRoutes(serverCtx: Context, provider: AcpStatusProvider): () => void {
  const server = (serverCtx as unknown as { get?: (k: string) => unknown }).get?.('webServer') as
    | WebServerLike
    | undefined
  if (!server || typeof server.register !== 'function') {
    return () => {}
  }

  const verify = async (req: IncomingMessage): Promise<boolean> => {
    if (typeof server.verifyDesktop === 'function') {
      return server.verifyDesktop(req)
    }
    const host = (req.headers.host ?? '').toLowerCase()
    return host.startsWith('127.0.0.1') || host.startsWith('localhost')
  }

  return server.register({
    kind: 'exact',
    path: '/plugins/subagent-acp/status',
    handler: async (req, res) => {
      if (!(await verify(req))) {
        sendJson(res, 403, { error: 'Forbidden' })
        return
      }
      if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' })
        return
      }
      try {
        const status = await provider.getStatus()
        sendJson(res, 200, status)
      } catch (err) {
        serverCtx.logger.warn('dsh-subagent-acp: status route failed: %o', err)
        sendJson(res, 500, {
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        })
      }
    },
  })
}
