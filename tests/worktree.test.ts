import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkbenchAcpService } from '../src/index.js'

const tempDirs: string[] = []

function initTempGitRepo(): string {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-repo-'))
  tempDirs.push(repoDir)

  execFileSync('git', ['init', '-b', 'main', repoDir])
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'])

  writeFileSync(path.join(repoDir, 'app.txt'), 'broken\n', 'utf8')
  execFileSync('git', ['-C', repoDir, 'add', 'app.txt'])
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'])
  return repoDir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('worktree repair', () => {
  it('repairs inside an isolated git worktree, runs real checks, and keeps main untouched', async () => {
    const repoDir = initTempGitRepo()
    const mainHeadBefore = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()

    const scriptDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-mock-'))
    tempDirs.push(scriptDir)
    const mockRepairScript = path.join(scriptDir, 'repair-acp.mjs')
    writeFileSync(
      mockRepairScript,
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

let workdir = process.cwd();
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
    workdir = msg.params.cwd;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-repair' } });
  } else if (msg.method === 'session/prompt') {
    fs.writeFileSync(path.join(workdir, 'app.txt'), 'fixed\\n', 'utf8');
    fs.writeFileSync(path.join(workdir, 'new-note.txt'), 'added\\n', 'utf8');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-repair',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Applied repair in worktree' },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    )
    chmodSync(mockRepairScript, 0o755)

    const ctx = new Context()
    const service = new WorkbenchAcpService(ctx)

    const result = await service.runWorktreeRepair({
      engine: 'custom',
      command: mockRepairScript,
      repoDir,
      baseRef: 'main',
      prompt: 'Fix app.txt',
      checks: ['node -e "process.exit(0)"', 'node -e "console.error(\'boom\'); process.exit(2)"'],
      keepWorktree: false,
    })

    expect(result.run.stopReason).toBe('completed')
    expect(result.run.text).toBe('Applied repair in worktree')
    expect(result.branch).toMatch(/^acp-fix\//)
    expect(result.kept).toBe(false)
    expect(result.worktreePath).toBeUndefined()
    expect(result.diffStat).toContain('app.txt')
    expect(result.changedFiles).toContain('app.txt')
    expect(result.changedFiles).toContain('new-note.txt')

    expect(result.checks).toHaveLength(2)
    expect(result.checks[0]?.passed).toBe(true)
    expect(result.checks[0]?.exitCode).toBe(0)
    expect(result.checks[1]?.passed).toBe(false)
    expect(result.checks[1]?.exitCode).toBe(2)
    expect(result.checks[1]?.outputTail).toContain('boom')
    expect(result.allChecksPassed).toBe(false)

    // Verify main checkout and branch are untouched
    expect(readFileSync(path.join(repoDir, 'app.txt'), 'utf8')).toBe('broken\n')
    expect(existsSync(path.join(repoDir, 'new-note.txt'))).toBe(false)
    const mainHeadAfter = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
    expect(mainHeadAfter).toBe(mainHeadBefore)
    const worktreeList = execFileSync('git', ['-C', repoDir, 'worktree', 'list'], {
      encoding: 'utf8',
    })
    expect(worktreeList).not.toContain('dsh-acp-worktrees')
  })
})
