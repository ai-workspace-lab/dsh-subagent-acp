import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAcpSubagent } from '../src/acp-client.js'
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
})
