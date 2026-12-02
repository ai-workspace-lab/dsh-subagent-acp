import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildScrubbedEnv, redactSecrets } from './env-scrub.js'
import type { AcpVerificationCheck } from './types.js'

const execFileAsync = promisify(execFile)
const DEFAULT_CHECK_TIMEOUT_MS = 120_000
const OUTPUT_TAIL_LIMIT = 2_000

export interface IsolatedWorktree {
  readonly id: string
  readonly repoRoot: string
  readonly worktreePath: string
  readonly branch: string
  readonly baseRef: string
}

export interface GitDiffStatResult {
  readonly diffStat: string
  readonly changedFiles: readonly string[]
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', ['-C', cwd, ...args], {
    env,
    maxBuffer: 4 * 1024 * 1024,
  })
}

/**
 * Create an isolated temporary git worktree on a fresh `acp-fix/<id>` branch
 * based on `baseRef` (default `'main'`). Never mutates the active checkout.
 */
export async function createIsolatedWorktree(
  repoDir: string,
  baseRef = 'main',
): Promise<IsolatedWorktree> {
  const env = buildScrubbedEnv()
  const { stdout: topOut } = await runGit(repoDir, ['rev-parse', '--show-toplevel'], env)
  const repoRoot = topOut.trim()
  if (!repoRoot) {
    throw new Error(`Unable to resolve git repository root for "${repoDir}"`)
  }

  const id = randomUUID().slice(0, 12)
  const baseDir = path.join(os.tmpdir(), 'dsh-acp-worktrees')
  mkdirSync(baseDir, { recursive: true })
  const worktreePath = path.join(baseDir, id)
  const branch = `acp-fix/${id}`

  await runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, baseRef], env)

  return {
    id,
    repoRoot,
    worktreePath,
    branch,
    baseRef,
  }
}

/**
 * Collect `git diff --stat` plus untracked/modified file list inside `worktreePath`.
 */
export async function collectGitDiffStat(worktreePath: string): Promise<GitDiffStatResult> {
  const env = buildScrubbedEnv()
  const [{ stdout: diffOut }, { stdout: statusOut }] = await Promise.all([
    runGit(worktreePath, ['diff', '--stat'], env),
    runGit(worktreePath, ['status', '--porcelain'], env),
  ])

  const changedFiles: string[] = []
  const untrackedFiles: string[] = []
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line || line.length < 4) continue
    const code = line.slice(0, 2)
    const filePart = line.slice(3).trim()
    const cleanName = filePart.includes(' -> ') ? filePart.split(' -> ').pop()!.trim() : filePart
    if (cleanName) {
      changedFiles.push(cleanName)
      if (code === '??') {
        untrackedFiles.push(cleanName)
      }
    }
  }

  let diffStat = diffOut.trim()
  if (!diffStat && untrackedFiles.length > 0) {
    diffStat = untrackedFiles.map((f) => ` ${f} (untracked)`).join('\n')
  } else if (untrackedFiles.length > 0) {
    diffStat = `${diffStat}\n${untrackedFiles.map((f) => ` ${f} (untracked)`).join('\n')}`
  }

  return { diffStat, changedFiles }
}

/**
 * Execute caller-provided verification shell commands inside `worktreePath`.
 */
export async function runVerificationChecks(
  worktreePath: string,
  commands: readonly string[],
  env?: Record<string, string | undefined>,
  timeoutMs: number = DEFAULT_CHECK_TIMEOUT_MS,
): Promise<AcpVerificationCheck[]> {
  const scrubbedEnv = buildScrubbedEnv(env)
  const results: AcpVerificationCheck[] = []

  for (const command of commands) {
    const trimmed = command.trim()
    if (!trimmed) continue

    const startedAt = Date.now()
    const check = await new Promise<AcpVerificationCheck>((resolve) => {
      const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
      const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', trimmed] : ['-c', trimmed]
      const child = spawn(shell, shellArgs, {
        cwd: worktreePath,
        env: scrubbedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let combined = ''
      const append = (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        combined += text
        if (combined.length > OUTPUT_TAIL_LIMIT * 4) {
          combined = combined.slice(-OUTPUT_TAIL_LIMIT * 2)
        }
      }

      child.stdout?.on('data', append)
      child.stderr?.on('data', append)

      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore if already exited.
        }
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL')
            } catch {
              // Ignore if already exited.
            }
          }
        }, 1_000).unref?.()
      }, timeoutMs)
      timer.unref?.()

      child.once('error', (err) => {
        clearTimeout(timer)
        resolve({
          command: trimmed,
          exitCode: 1,
          signal: null,
          durationMs: Date.now() - startedAt,
          outputTail: redactSecrets(err.message).slice(-OUTPUT_TAIL_LIMIT),
          passed: false,
        })
      })

      child.once('close', (exitCode, signal) => {
        clearTimeout(timer)
        const rawTail = combined.trim().slice(-OUTPUT_TAIL_LIMIT)
        const outputTail = redactSecrets(
          timedOut ? `${rawTail}\n[timed out after ${timeoutMs}ms]`.trim() : rawTail,
        )
        resolve({
          command: trimmed,
          exitCode: timedOut ? (exitCode ?? 124) : exitCode,
          signal: signal ?? null,
          durationMs: Date.now() - startedAt,
          outputTail,
          passed: !timedOut && exitCode === 0,
        })
      })
    })

    results.push(check)
  }

  return results
}

/**
 * Remove an isolated git worktree and optionally delete its temporary branch.
 */
export async function cleanupWorktree(
  repoDir: string,
  worktreePath: string,
  branch?: string,
  logger?: { warn: (msg: string, ...args: unknown[]) => void },
): Promise<void> {
  const env = buildScrubbedEnv()
  try {
    await runGit(repoDir, ['worktree', 'remove', '--force', worktreePath], env)
  } catch (err) {
    logger?.warn(`dsh-subagent-acp: git worktree remove failed for ${worktreePath}: ${String(err)}`)
    try {
      rmSync(worktreePath, { recursive: true, force: true })
      await runGit(repoDir, ['worktree', 'prune'], env)
    } catch (pruneErr) {
      logger?.warn(`dsh-subagent-acp: worktree prune fallback failed: ${String(pruneErr)}`)
    }
  }

  if (branch) {
    try {
      await runGit(repoDir, ['branch', '-D', branch], env)
    } catch (err) {
      logger?.warn(`dsh-subagent-acp: failed to delete temporary branch ${branch}: ${String(err)}`)
    }
  }
}
