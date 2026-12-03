import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { probeAcpReadiness, runAcpSubagent, selectPreferredAcpAuthMethod } from '../src/acp-client.js'
import { resolveCommandSpec } from '../src/cli-detect.js'
import type { AcpStreamEvent } from '../src/types.js'

const tempDirs: string[] = []

function createTempScript(filename: string, content: string): { dir: string; scriptPath: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-test-'))
  tempDirs.push(dir)
  const scriptPath = path.join(dir, filename)
  writeFileSync(scriptPath, content, 'utf8')
  chmodSync(scriptPath, 0o755)
  return { dir, scriptPath }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('acp-client', () => {
  it('resolves Grok Build ACP and rejects Claude Code CLI preset or custom commands', () => {
    const grok = resolveCommandSpec({
      engine: 'grok-build-acp', mode: 'readonly', cwd: '/tmp/project', prompt: 'Inspect',
    }, { env: { PATH: '/usr/bin' } })
    expect(grok.command).toBe('grok')
    expect(grok.args).toEqual(['agent', 'stdio'])
    expect(grok.transport).toBe('acp-stdio')

    expect(() => resolveCommandSpec({
      engine: 'claude-code-acp', mode: 'readonly', cwd: '/tmp/project', prompt: 'Inspect',
    })).toThrow(/strictly prohibited/)
    expect(() => resolveCommandSpec({
      engine: 'custom', command: '/usr/local/bin/claude', mode: 'readonly', cwd: '/tmp/project', prompt: 'Inspect',
    })).toThrow(/strictly prohibited/)
  })

  it('speaks ACP JSON-RPC 2.0 over stdio, streams session/update, and scrubs child env', async () => {
    const { dir, scriptPath } = createTempScript(
      'mock-acp.mjs',
      `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let seenVault = Boolean(process.env.VAULT_TOKEN);
let seenGitHub = Boolean(process.env.GITHUB_TOKEN);

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-mock-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'thinking...' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Hello ' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ACP! scrubbed=' + (!seenVault && !seenGitHub) },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    )

    const prevVault = process.env.VAULT_TOKEN
    const prevGh = process.env.GITHUB_TOKEN
    process.env.VAULT_TOKEN = 'hvs.must-not-leak'
    process.env.GITHUB_TOKEN = 'ghp_mustnotleak123456789'

    try {
      const events: AcpStreamEvent[] = []
      const result = await runAcpSubagent({
        engine: 'custom',
        command: scriptPath,
        cwd: dir,
        mode: 'readonly',
        prompt: 'Inspect status',
        onEvent: (evt) => events.push(evt),
      })

      expect(result.stopReason).toBe('completed')
      expect(result.transport).toBe('acp-stdio')
      expect(result.sessionId).toBe('sess-mock-1')
      expect(result.text).toBe('Hello ACP! scrubbed=true')
      expect(events.length).toBe(3)
      expect(events[0]?.kind).toBe('thought')
      expect(events[1]?.kind).toBe('text')
    } finally {
      if (prevVault === undefined) delete process.env.VAULT_TOKEN
      else process.env.VAULT_TOKEN = prevVault
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN
      else process.env.GITHUB_TOKEN = prevGh
    }
  })

  it('cancels a slow ACP process via AbortSignal and cleans up child', async () => {
    const { dir, scriptPath } = createTempScript(
      'slow-acp.mjs',
      `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-slow' } });
  } else if (msg.method === 'session/prompt') {
    // Keep alive until cancelled or killed
    setTimeout(() => {}, 60_000);
  } else if (msg.method === 'session/cancel') {
    process.exit(0);
  }
});
`,
    )

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 120)

    const result = await runAcpSubagent({
      engine: 'custom',
      command: scriptPath,
      cwd: dir,
      mode: 'readonly',
      prompt: 'Wait forever',
      signal: ac.signal,
      disposeGraceMs: 200,
    })

    expect(result.stopReason).toBe('aborted')
  })

  it('adapts codex-acp to codex exec --json and parses JSONL output', async () => {
    const { dir, scriptPath } = createTempScript(
      'mock-codex.mjs',
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const sandboxIdx = args.indexOf('--sandbox');
const sandbox = sandboxIdx >= 0 ? args[sandboxIdx + 1] : 'unknown';
const prompt = args[args.length - 1];

console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { id: 'i1', type: 'agent_message', text: 'Codex OK sandbox=' + sandbox + ' prompt=' + prompt },
}));
console.log(JSON.stringify({ type: 'turn.completed' }));
`,
    )

    const events: AcpStreamEvent[] = []
    const result = await runAcpSubagent({
      engine: 'codex-acp',
      command: scriptPath,
      transport: 'codex-exec-json',
      cwd: dir,
      mode: 'readonly',
      prompt: 'check-health',
      onEvent: (evt) => events.push(evt),
    })

    expect(result.stopReason).toBe('completed')
    expect(result.transport).toBe('codex-exec-json')
    expect(result.text).toBe('Codex OK sandbox=read-only prompt=check-health')
    expect(result.eventsCount).toBe(3)
    expect(events.some((e) => e.kind === 'text')).toBe(true)
  })

  it('selectPreferredAcpAuthMethod excludes API-key methods and prefers non-API-key auth', () => {
    const grokLike = selectPreferredAcpAuthMethod({
      authMethods: [
        { id: 'cached_token', name: 'cached_token' },
        { id: 'grok.com', name: 'Grok' },
      ],
      _meta: { defaultAuthMethodId: 'cached_token' },
    })
    expect(grokLike.methodId).toBe('cached_token')
    expect(grokLike.isDefault).toBe(true)
    expect(grokLike.nonApiKeyMethods).toEqual(['cached_token', 'grok.com'])

    const geminiLike = selectPreferredAcpAuthMethod({
      authMethods: [
        { id: 'gemini-api-key', _meta: { 'api-key': { provider: 'google' } } },
        { id: 'vertex-ai' },
        { id: 'oauth-personal' },
      ],
    })
    expect(geminiLike.methodId).toBe('oauth-personal')
    expect(geminiLike.isDefault).toBe(false)
    expect(geminiLike.nonApiKeyMethods).toEqual(['oauth-personal'])

    const codexLike = selectPreferredAcpAuthMethod({
      authMethods: [
        { type: 'env_var', id: 'codex-api-key' },
        { id: 'chatgpt' },
      ],
    })
    expect(codexLike.methodId).toBe('chatgpt')
    expect(codexLike.nonApiKeyMethods).toEqual(['chatgpt'])
  })

  it('calls standard ACP authenticate before session/new when defaultAuthMethodId is advertised', async () => {
    const { dir, scriptPath } = createTempScript(
      'mock-acp-default-auth.mjs',
      `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let authenticated = false;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        authMethods: [{ id: 'cached_token' }, { id: 'grok.com' }],
        _meta: { defaultAuthMethodId: 'cached_token', agentVersion: '1.0.98' },
      },
    });
    return;
  }
  if (msg.method === 'authenticate') {
    authenticated = msg.params?.methodId === 'cached_token';
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: authenticated } });
    return;
  }
  if (msg.method === 'session/new') {
    if (!authenticated) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Not authenticated' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-auth-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-auth-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STD_AUTH_OK' } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    )

    const probe = await probeAcpReadiness({
      command: scriptPath,
      resolvedPath: scriptPath,
      transport: 'acp-stdio',
      args: [],
    }, { cwd: dir })
    expect(probe.acpReady).toBe(true)
    expect(probe.version).toBe('1.0.98')
    expect(probe.authMethods).toEqual(['cached_token', 'grok.com'])

    const res = await runAcpSubagent({
      engine: 'custom',
      command: scriptPath,
      cwd: dir,
      mode: 'readonly',
      prompt: 'test auth',
    })
    expect(res.stopReason).toBe('completed')
    expect(res.text).toBe('STD_AUTH_OK')
  })

  it('retries session/new after ACP authenticate when initial session/new rejects with -32000', async () => {
    const { dir, scriptPath } = createTempScript(
      'mock-acp-retry-auth.mjs',
      `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let authed = false;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        authMethods: [{ id: 'gemini-api-key', _meta: { 'api-key': {} } }, { id: 'oauth-personal' }],
        agentInfo: { name: 'mock-gemini', version: '0.66.0' },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    if (!authed) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-oauth-1' } });
    return;
  }
  if (msg.method === 'authenticate') {
    authed = msg.params?.methodId === 'oauth-personal';
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: authed } });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-oauth-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OAUTH_OK' } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    )

    const res = await runAcpSubagent({
      engine: 'custom',
      command: scriptPath,
      cwd: dir,
      mode: 'readonly',
      prompt: 'check oauth',
    })
    expect(res.stopReason).toBe('completed')
    expect(res.text).toBe('OAUTH_OK')
  })

  it('calls session/set_mode according to readonly vs worktree_repair when advertised by session/new', async () => {
    const { dir, scriptPath } = createTempScript(
      'mock-acp-set-mode.mjs',
      `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeMode = 'default';

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-agy', version: '1.5.22' },
        authMethods: [{ id: 'oauth-personal' }],
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-mode-1',
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept edits' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    activeMode = String(msg.params?.modeId ?? '');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mode-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MODE:' + activeMode } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    )

    const readonlyRes = await runAcpSubagent({
      engine: 'custom',
      command: scriptPath,
      cwd: dir,
      mode: 'readonly',
      prompt: 'inspect',
    })
    expect(readonlyRes.stopReason).toBe('completed')
    expect(readonlyRes.text).toBe('MODE:plan')

    const repairRes = await runAcpSubagent({
      engine: 'custom',
      command: scriptPath,
      cwd: dir,
      mode: 'worktree_repair',
      prompt: 'repair',
    })
    expect(repairRes.stopReason).toBe('completed')
    expect(repairRes.text).toBe('MODE:accept-edits')
  })
})
