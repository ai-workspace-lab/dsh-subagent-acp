import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { probeAcpReadiness } from './acp-probe.js'
import { buildScrubbedEnv, redactSecrets } from './env-scrub.js'
import type { AcpDetectedCli, AcpRunRequest, AcpTransportKind } from './types.js'

const execFileAsync = promisify(execFile)

export interface CliDetectOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly antigravityCommand?: string
  readonly geminiCommand?: string
  readonly codexAcpCommand?: string
  readonly codexCommand?: string
  readonly grokCommand?: string
  readonly probeAcp?: boolean
}

export interface ResolvedCommandSpec {
  readonly command: string
  readonly resolvedPath?: string
  readonly args: readonly string[]
  readonly transport: AcpTransportKind
}

function searchPathDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const add = (dir: string | undefined) => {
    if (!dir) return
    const trimmed = dir.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    dirs.push(trimmed)
  }

  for (const part of (env.PATH ?? '').split(path.delimiter)) {
    add(part)
  }
  const home = env.HOME || os.homedir()
  if (home) {
    add(path.join(home, '.local', 'bin'))
    add(path.join(home, '.grok', 'bin'))
    add(path.join(home, '.cargo', 'bin'))
  }
  add(path.dirname(process.execPath))
  add('/opt/homebrew/bin')
  add('/usr/local/bin')
  return dirs
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!command) return undefined
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    return isExecutableFile(command) ? command : undefined
  }
  for (const dir of searchPathDirs(env)) {
    const candidate = path.join(dir, command)
    if (isExecutableFile(candidate)) {
      return candidate
    }
  }
  return undefined
}

function assertClaudeCodeIsNotRequested(engine: string, command?: string): void {
  const commandName = command?.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/i, '')
  if (/claude(?:-code)?(?:-acp)?/.test(engine.toLowerCase()) ||
      (commandName !== undefined && /^(?:claude|claude-code|claude-code-acp)$/.test(commandName))) {
    throw new Error('Claude Code CLI is strictly prohibited by the ACP policy')
  }
}

async function readCliVersion(
  binaryPath: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
      timeout: 8_000,
      env,
      maxBuffer: 64 * 1024,
    })
    const line = `${stdout}\n${stderr}`.trim().split(/\r?\n/)[0]?.trim()
    return line ? redactSecrets(line) : undefined
  } catch {
    return undefined
  }
}

/**
 * Detect locally available Gemini and Codex CLIs using PATH and common bin directories.
 */
export async function detectLocalClis(
  options: CliDetectOptions = {},
): Promise<AcpDetectedCli[]> {
  const sourceEnv = options.env ?? process.env
  const scrubbed = buildScrubbedEnv(undefined, sourceEnv)
  const antigravityCmd = options.antigravityCommand ?? 'agy'
  const geminiCmd = options.geminiCommand ?? 'gemini'
  const codexAcpCmd = options.codexAcpCommand ?? 'codex-acp'
  const codexCmd = options.codexCommand ?? 'codex'

  const antigravityPath = resolveExecutable(antigravityCmd, sourceEnv)
  const geminiPath = resolveExecutable(geminiCmd, sourceEnv)
  const codexAcpPath = resolveExecutable(codexAcpCmd, sourceEnv)
  const codexPath = codexAcpPath ? undefined : resolveExecutable(codexCmd, sourceEnv)
  const grokCmd = options.grokCommand ?? 'grok'
  const grokPath = resolveExecutable(grokCmd, sourceEnv)

  const [antigravityVersion, geminiVersion, codexCliVersion, grokVersion] = await Promise.all([
    antigravityPath ? readCliVersion(antigravityPath, scrubbed) : Promise.resolve(undefined),
    geminiPath ? readCliVersion(geminiPath, scrubbed) : Promise.resolve(undefined),
    // Never spawn codex-acp with --version because @agentclientprotocol/codex-acp enters stdio mode and blocks.
    !codexAcpPath && codexPath
      ? readCliVersion(codexPath, scrubbed)
      : Promise.resolve(undefined),
    grokPath ? readCliVersion(grokPath, scrubbed) : Promise.resolve(undefined),
  ])

  const clis: AcpDetectedCli[] = [
    {
      engine: 'antigravity-acp',
      command: antigravityCmd,
      ...(antigravityPath ? { resolvedPath: antigravityPath } : {}),
      available: antigravityPath !== undefined,
      ...(antigravityVersion ? { version: antigravityVersion } : {}),
      transport: 'acp-stdio',
    },
    {
      engine: 'gemini-acp',
      command: geminiCmd,
      ...(geminiPath ? { resolvedPath: geminiPath } : {}),
      available: geminiPath !== undefined,
      ...(geminiVersion ? { version: geminiVersion } : {}),
      transport: 'acp-stdio',
    },
    codexAcpPath
      ? {
          engine: 'codex-acp',
          command: codexAcpCmd,
          resolvedPath: codexAcpPath,
          available: true,
          transport: 'acp-stdio',
        }
      : {
          engine: 'codex-acp',
          command: codexPath ? codexCmd : codexAcpCmd,
          ...(codexPath ? { resolvedPath: codexPath } : {}),
          available: codexPath !== undefined,
          ...(codexCliVersion ? { version: codexCliVersion } : {}),
          transport: codexPath ? 'codex-exec-json' : 'acp-stdio',
        },
    {
      engine: 'grok-build-acp',
      command: grokCmd,
      ...(grokPath ? { resolvedPath: grokPath } : {}),
      available: grokPath !== undefined,
      ...(grokVersion ? { version: grokVersion } : {}),
      transport: 'acp-stdio',
    },
  ]

  if (!options.probeAcp) {
    return clis
  }

  return Promise.all(
    clis.map(async (cli): Promise<AcpDetectedCli> => {
      if (!cli.available || cli.transport !== 'acp-stdio') {
        return cli
      }
      const spec = resolveCommandSpec(
        {
          engine: cli.engine,
          command: cli.resolvedPath ?? cli.command,
          transport: cli.transport,
          cwd: os.tmpdir(),
          mode: 'readonly',
          prompt: '',
        },
        options,
      )
      const probe = await probeAcpReadiness(spec, { cwd: os.tmpdir() })
      return {
        ...cli,
        ...(cli.version ?? probe.version ? { version: cli.version ?? probe.version } : {}),
        acpReady: probe.acpReady,
        authMethods: probe.authMethods,
        ...(probe.reason ? { acpReason: probe.reason } : {}),
      }
    }),
  )
}

export function resolveCommandSpec(
  request: AcpRunRequest,
  options: CliDetectOptions = {},
): ResolvedCommandSpec {
  const env = options.env ?? process.env
  const extraArgs = request.args ?? []
  assertClaudeCodeIsNotRequested(request.engine, request.command)

  if (request.engine === 'gemini-acp') {
    const command = request.command ?? options.geminiCommand ?? 'gemini'
    const resolvedPath = resolveExecutable(command, env)
    const approvalMode = request.mode === 'readonly' ? 'plan' : 'auto_edit'
    const modelArgs = request.model ? ['-m', request.model] : []

    if (request.transport === 'gemini-headless') {
      return {
        command,
        resolvedPath,
        transport: 'gemini-headless',
        args: ['-p', request.prompt, '-o', 'stream-json', '--approval-mode', approvalMode, ...modelArgs, ...extraArgs],
      }
    }
    return {
      command,
      resolvedPath,
      transport: 'acp-stdio',
      args: ['--acp', '--approval-mode', approvalMode, ...modelArgs, ...extraArgs],
    }
  }

  if (request.engine === 'codex-acp') {
    const codexAcpCmd = options.codexAcpCommand ?? 'codex-acp'
    const codexCmd = options.codexCommand ?? 'codex'
    const codexAcpPath = resolveExecutable(codexAcpCmd, env)

    const normalizeBinName = (value: string) =>
      path.basename(value).toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/i, '')
    const isCodexAcpCommand =
      request.command !== undefined &&
      (request.command === codexAcpCmd ||
        (codexAcpPath !== undefined && request.command === codexAcpPath) ||
        normalizeBinName(request.command) === normalizeBinName(codexAcpCmd))
    const useAcp =
      request.transport === 'acp-stdio' ||
      (!request.transport &&
        (isCodexAcpCommand || (!request.command && codexAcpPath !== undefined)))

    if (useAcp) {
      const command = request.command ?? codexAcpCmd
      return {
        command,
        resolvedPath: resolveExecutable(command, env),
        transport: 'acp-stdio',
        args: [...extraArgs],
      }
    }

    const command = request.command ?? codexCmd
    const sandbox = request.mode === 'readonly' ? 'read-only' : 'workspace-write'
    const modelArgs = request.model ? ['-m', request.model] : []
    return {
      command,
      resolvedPath: resolveExecutable(command, env),
      transport: 'codex-exec-json',
      args: ['exec', '--json', '--sandbox', sandbox, '-C', request.cwd, ...modelArgs, ...extraArgs, request.prompt],
    }
  }

  if (request.engine === 'antigravity-acp') {
    const command = request.command ?? options.antigravityCommand ?? 'agy'
    const modeArgs = request.mode === 'readonly' ? ['--sandbox'] : []
    return {
      command,
      resolvedPath: resolveExecutable(command, env),
      transport: 'acp-stdio',
      args: ['acp', ...modeArgs, ...extraArgs],
    }
  }

  if (request.engine === 'grok-build-acp') {
    const command = request.command ?? options.grokCommand ?? 'grok'
    return {
      command,
      resolvedPath: resolveExecutable(command, env),
      transport: 'acp-stdio',
      args: ['agent', 'stdio', ...extraArgs],
    }
  }

  if (!request.command) {
    throw new Error(`Custom engine "${request.engine}" requires a command`)
  }
  return {
    command: request.command,
    resolvedPath: resolveExecutable(request.command, env),
    transport: request.transport ?? 'acp-stdio',
    args: [...extraArgs],
  }
}
