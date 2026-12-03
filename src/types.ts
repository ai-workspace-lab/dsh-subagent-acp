/**
 * Shared types for `@ai-workspace-lab/dsh-subagent-acp`.
 */

export type AcpPresetEngine =
  | 'antigravity-acp'
  | 'gemini-acp'
  | 'codex-acp'
  | 'grok-build-acp'
  | 'custom'
export type AcpEngineId = AcpPresetEngine | (string & {})

export type AcpRunMode = 'readonly' | 'worktree_repair'

export type AcpTransportKind = 'acp-stdio' | 'gemini-headless' | 'codex-exec-json'

export type AcpStopReason =
  | 'completed'
  | 'aborted'
  | 'error'
  | 'timeout'
  | 'max-tokens'
  | 'refusal'

export interface AcpStreamEvent {
  readonly kind: 'text' | 'thought' | 'tool_call' | 'tool_result' | 'status'
  readonly text?: string
  readonly raw?: unknown
}

export interface AcpRunRequest {
  readonly engine: AcpEngineId
  readonly prompt: string
  readonly cwd: string
  readonly mode: AcpRunMode
  readonly model?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly transport?: AcpTransportKind
  readonly timeoutMs?: number
  readonly disposeGraceMs?: number
  readonly env?: Record<string, string | undefined>
  readonly signal?: AbortSignal
  readonly onEvent?: (event: AcpStreamEvent) => void
}

export interface AcpRunResult {
  readonly engine: string
  readonly mode: AcpRunMode
  readonly transport: AcpTransportKind
  readonly command: string
  readonly sessionId?: string
  readonly stopReason: AcpStopReason
  readonly text: string
  readonly eventsCount: number
  readonly durationMs: number
  readonly exitCode?: number | null
  readonly error?: string
}

export interface AcpDetectedCli {
  readonly engine: 'antigravity-acp' | 'gemini-acp' | 'codex-acp' | 'grok-build-acp'
  readonly command: string
  readonly resolvedPath?: string
  readonly available: boolean
  readonly version?: string
  readonly transport: AcpTransportKind
  readonly acpReady?: boolean
  readonly authMethods?: readonly string[]
  readonly acpReason?: string
}

export interface AcpVerificationCheck {
  readonly command: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly durationMs: number
  readonly outputTail: string
  readonly passed: boolean
}

export interface AcpWorktreeRepairRequest {
  readonly engine: AcpEngineId
  readonly prompt: string
  readonly repoDir: string
  readonly baseRef?: string
  readonly model?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly transport?: AcpTransportKind
  readonly checks?: readonly string[]
  readonly keepWorktree?: boolean
  readonly timeoutMs?: number
  readonly disposeGraceMs?: number
  readonly env?: Record<string, string | undefined>
  readonly signal?: AbortSignal
  readonly onEvent?: (event: AcpStreamEvent) => void
}

export interface AcpWorktreeRepairResult {
  readonly run: AcpRunResult
  readonly branch: string
  readonly baseRef: string
  readonly worktreePath?: string
  readonly kept: boolean
  readonly diffStat: string
  readonly changedFiles: readonly string[]
  readonly checks: readonly AcpVerificationCheck[]
  readonly allChecksPassed: boolean
}

export interface AcpStatusResponse {
  readonly plugin: '@ai-workspace-lab/dsh-subagent-acp'
  readonly version: string
  readonly engines: readonly string[]
  readonly modes: readonly AcpRunMode[]
  readonly clis: readonly AcpDetectedCli[]
  readonly recommendedEngine?: string
}

export interface SubagentAcpConfig {
  readonly defaultEngine?: AcpEngineId
  readonly defaultTimeoutMs?: number
  readonly disposeGraceMs?: number
  readonly antigravityCommand?: string
  readonly geminiCommand?: string
  readonly codexAcpCommand?: string
  readonly codexCommand?: string
  readonly grokCommand?: string
}

export interface SubprocessLikeHandle {
  readonly stdin?: NodeJS.WritableStream | null
  readonly stdout?: NodeJS.ReadableStream | null
  readonly stderr?: NodeJS.ReadableStream | null
  readonly done: Promise<{ readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }>
  terminate(): void
}

export interface SubprocessLikeService {
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    stdio: {
      stdin: 'ignore' | 'pipe'
      stdout: 'pipe'
      stderr: 'pipe'
    }
    graceMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }): SubprocessLikeHandle
}
