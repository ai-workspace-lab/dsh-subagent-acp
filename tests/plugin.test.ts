import type { IncomingMessage, ServerResponse } from 'node:http'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { apply as applySubagentAcp, detectLocalClis, resolveCommandSpec } from '../src/index.js'
import type { AcpStatusResponse } from '../src/types.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('dsh-subagent-acp Cordis plugin', () => {
  it('does not throw when optional host services are absent', async () => {
    const ctx = new Context()
    expect(() => applySubagentAcp(ctx)).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })

  it('registers tools, subagent providers, and guarded /plugins/subagent-acp/status route', async () => {
    const ctx = new Context()
    const registeredTools = new Map<string, { execute: (input: Record<string, unknown>) => Promise<unknown> }>()
    const registeredProviders = new Map<string, { name: string }>()
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void> | void>()
    let desktopAuthorized = true

    class MockTools extends Service {
      constructor(c: Context) {
        super(c, 'tools')
      }
      register(def: { name: string; execute: (input: Record<string, unknown>) => Promise<unknown> }) {
        registeredTools.set(def.name, def)
        return () => {
          registeredTools.delete(def.name)
        }
      }
    }

    class MockSubagents extends Service {
      constructor(c: Context) {
        super(c, 'subagents')
      }
      registerProvider(provider: { name: string }) {
        registeredProviders.set(provider.name, provider)
        return () => {
          registeredProviders.delete(provider.name)
        }
      }
    }

    class MockWebServer extends Service {
      constructor(c: Context) {
        super(c, 'webServer')
      }
      register(route: {
        kind: 'exact'
        path: string
        handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
      }) {
        routes.set(route.path, route.handler)
        return () => {
          routes.delete(route.path)
        }
      }
      async verifyDesktop() {
        return desktopAuthorized
      }
    }

    ctx.plugin(MockTools)
    ctx.plugin(MockSubagents)
    ctx.plugin(MockWebServer)
    applySubagentAcp(ctx)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(registeredTools.has('acp_readonly_run')).toBe(true)
    expect(registeredTools.has('acp_worktree_repair')).toBe(true)
    expect(registeredProviders.has('antigravity-acp')).toBe(true)
    expect(registeredProviders.has('gemini-acp')).toBe(true)
    expect(registeredProviders.has('codex-acp')).toBe(true)
    expect(registeredProviders.has('grok-build-acp')).toBe(true)

    const statusHandler = routes.get('/plugins/subagent-acp/status')
    expect(statusHandler).toBeTypeOf('function')

    let statusCode = 0
    let rawBody = ''
    const mockRes = {
      setHeader() {},
      end(chunk?: string) {
        rawBody = chunk ?? ''
      },
      get statusCode() {
        return statusCode
      },
      set statusCode(code: number) {
        statusCode = code
      },
    } as unknown as ServerResponse

    // Desktop verified -> 200
    await statusHandler!(
      { method: 'GET', url: '/plugins/subagent-acp/status', headers: { host: '127.0.0.1' } } as IncomingMessage,
      mockRes,
    )
    expect(statusCode).toBe(200)
    const parsed = JSON.parse(rawBody) as AcpStatusResponse
    expect(parsed.plugin).toBe('@ai-workspace-lab/dsh-subagent-acp')
    expect(parsed.engines).toEqual([
      'antigravity-acp',
      'codex-acp',
      'grok-build-acp',
      'gemini-acp',
      'custom',
    ])
    expect(parsed.modes).toEqual(['readonly', 'worktree_repair'])
    expect(Array.isArray(parsed.clis)).toBe(true)

    // Desktop unauthorized -> 403
    desktopAuthorized = false
    await statusHandler!(
      { method: 'GET', url: '/plugins/subagent-acp/status', headers: { host: '127.0.0.1' } } as IncomingMessage,
      mockRes,
    )
    expect(statusCode).toBe(403)
  })

  it('detects local CLIs via PATH without hardcoding user paths', async () => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-bin-'))
    tempDirs.push(binDir)
    const geminiMock = path.join(binDir, 'gemini')
    writeFileSync(geminiMock, '#!/bin/sh\necho "0.99.0-test"\n', 'utf8')
    chmodSync(geminiMock, 0o755)

    const clis = await detectLocalClis({
      env: { PATH: binDir, HOME: binDir },
    })

    const geminiCli = clis.find((c) => c.engine === 'gemini-acp')
    expect(geminiCli?.available).toBe(true)
    expect(geminiCli?.resolvedPath).toBe(geminiMock)
    expect(geminiCli?.version).toBe('0.99.0-test')
    expect(geminiCli?.transport).toBe('acp-stdio')

    const realHostClis = await detectLocalClis()
    expect(realHostClis).toHaveLength(4)
  })

  it('keeps codex-acp on acp-stdio when command is an absolute path during resolveCommandSpec and probeAcp', async () => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-codex-'))
    tempDirs.push(binDir)
    const codexAcpMock = path.join(binDir, 'codex-acp')
    writeFileSync(
      codexAcpMock,
      `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'codex-acp', version: '2.13.0' },
        authMethods: [{ id: 'chatgpt', name: 'ChatGPT' }],
      },
    }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'sess-codex-1' },
    }) + '\\n');
  }
});
`,
      'utf8',
    )
    chmodSync(codexAcpMock, 0o755)

    const spec = resolveCommandSpec(
      {
        engine: 'codex-acp',
        command: codexAcpMock,
        cwd: os.tmpdir(),
        mode: 'readonly',
        prompt: '',
      },
      { env: { PATH: binDir, HOME: binDir } },
    )
    expect(spec.transport).toBe('acp-stdio')
    expect(spec.args).toEqual([])

    const clis = await detectLocalClis({
      env: { PATH: binDir, HOME: binDir },
      probeAcp: true,
    })
    const codexCli = clis.find((c) => c.engine === 'codex-acp')
    expect(codexCli?.available).toBe(true)
    expect(codexCli?.transport).toBe('acp-stdio')
    expect(codexCli?.acpReady).toBe(true)
    expect(codexCli?.version).toBe('2.13.0')
    expect(codexCli?.authMethods).toEqual(['chatgpt'])
  })

  it('detects and probes antigravity-acp (agy acp) with --sandbox in readonly mode and filters API-key authMethods', async () => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-agy-'))
    tempDirs.push(binDir)
    const agyMock = path.join(binDir, 'agy')
    writeFileSync(
      agyMock,
      `#!${process.execPath}
if (process.argv.includes('--version')) {
  process.stdout.write('1.5.22\\n');
  process.exit(0);
}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' },
        authMethods: [
          { id: 'oauth-personal', name: 'Log in with Google' },
          { id: 'gemini-api-key', name: 'Gemini API key' },
        ],
      },
    }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'sess-agy-1' },
    }) + '\\n');
  }
});
`,
      'utf8',
    )
    chmodSync(agyMock, 0o755)

    const readonlySpec = resolveCommandSpec(
      {
        engine: 'antigravity-acp',
        cwd: os.tmpdir(),
        mode: 'readonly',
        prompt: '',
      },
      { env: { PATH: binDir, HOME: binDir } },
    )
    expect(readonlySpec.transport).toBe('acp-stdio')
    expect(readonlySpec.args).toEqual(['acp', '--sandbox'])

    const repairSpec = resolveCommandSpec(
      {
        engine: 'antigravity-acp',
        cwd: os.tmpdir(),
        mode: 'worktree_repair',
        prompt: '',
      },
      { env: { PATH: binDir, HOME: binDir } },
    )
    expect(repairSpec.transport).toBe('acp-stdio')
    expect(repairSpec.args).toEqual(['acp'])

    const clis = await detectLocalClis({
      env: { PATH: binDir, HOME: binDir },
      probeAcp: true,
    })
    const agyCli = clis.find((c) => c.engine === 'antigravity-acp')
    expect(agyCli?.available).toBe(true)
    expect(agyCli?.resolvedPath).toBe(agyMock)
    expect(agyCli?.transport).toBe('acp-stdio')
    expect(agyCli?.version).toBe('1.5.22')
    expect(agyCli?.acpReady).toBe(true)
    expect(agyCli?.authMethods).toEqual(['oauth-personal'])
  })
})
