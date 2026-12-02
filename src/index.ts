import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { detectLocalClis, runAcpSubagent, type AcpClientOptions } from './acp-client.js'
import { registerAcpRoutes, type AcpStatusProvider } from './routes.js'
import {
  registerAcpSubagentProviders,
  registerAcpTools,
  type AcpRunnerService,
} from './tools.js'
import type {
  AcpDetectedCli,
  AcpRunRequest,
  AcpRunResult,
  AcpStatusResponse,
  AcpWorktreeRepairRequest,
  AcpWorktreeRepairResult,
  SubagentAcpConfig,
  SubprocessLikeService,
} from './types.js'
import {
  cleanupWorktree,
  collectGitDiffStat,
  createIsolatedWorktree,
  runVerificationChecks,
} from './worktree.js'

export * from './types.js'
export * from './env-scrub.js'
export * from './cli-detect.js'
export * from './process-runner.js'
export * from './acp-client.js'
export * from './worktree.js'
export * from './routes.js'
export * from './tools.js'

export const name = '@ai-workspace-lab/dsh-subagent-acp'
export const inject: string[] = []

const PLUGIN_VERSION = '0.1.0'
const SUPPORTED_ENGINES = ['gemini-acp', 'codex-acp', 'grok-build-acp', 'custom'] as const
const SUPPORTED_MODES = ['readonly', 'worktree_repair'] as const

export const Config = z.object({
  defaultEngine: z.string().default('gemini-acp'),
  defaultTimeoutMs: z.number().default(300_000),
  disposeGraceMs: z.number().default(2_000),
  geminiCommand: z.string().default('gemini'),
  codexAcpCommand: z.string().default('codex-acp'),
  codexCommand: z.string().default('codex'),
  grokCommand: z.string().default('grok'),
})

export class WorkbenchAcpService
  extends Service
  implements AcpRunnerService, AcpStatusProvider
{
  readonly #config: SubagentAcpConfig
  #subprocess?: SubprocessLikeService

  constructor(ctx: Context, config: Partial<SubagentAcpConfig> = {}) {
    super(ctx, 'subagentAcp')
    this.#config = config
  }

  setSubprocessService(subprocess?: SubprocessLikeService): void {
    this.#subprocess = subprocess
  }

  #clientOptions(): AcpClientOptions {
    return {
      subprocess: this.#subprocess,
      geminiCommand: this.#config.geminiCommand,
      codexAcpCommand: this.#config.codexAcpCommand,
      codexCommand: this.#config.codexCommand,
      grokCommand: this.#config.grokCommand,
      disposeGraceMs: this.#config.disposeGraceMs,
    }
  }

  async detectClis(): Promise<AcpDetectedCli[]> {
    return detectLocalClis({
      geminiCommand: this.#config.geminiCommand,
      codexAcpCommand: this.#config.codexAcpCommand,
      codexCommand: this.#config.codexCommand,
      grokCommand: this.#config.grokCommand,
    })
  }

  async getStatus(): Promise<AcpStatusResponse> {
    const clis = await this.detectClis()
    return {
      plugin: name,
      version: PLUGIN_VERSION,
      engines: [...SUPPORTED_ENGINES],
      modes: [...SUPPORTED_MODES],
      clis,
    }
  }

  async runSubagent(request: AcpRunRequest): Promise<AcpRunResult> {
    return runAcpSubagent(
      {
        ...request,
        engine: request.engine || this.#config.defaultEngine || 'gemini-acp',
        timeoutMs: request.timeoutMs ?? this.#config.defaultTimeoutMs,
      },
      this.#clientOptions(),
    )
  }

  async runReadonly(
    request: Omit<AcpRunRequest, 'mode'> & { readonly mode?: 'readonly' },
  ): Promise<AcpRunResult> {
    return this.runSubagent({
      ...request,
      mode: 'readonly',
    })
  }

  async runWorktreeRepair(request: AcpWorktreeRepairRequest): Promise<AcpWorktreeRepairResult> {
    const baseRef = request.baseRef ?? 'main'
    const worktree = await createIsolatedWorktree(request.repoDir, baseRef)
    const kept = Boolean(request.keepWorktree)

    try {
      const run = await this.runSubagent({
        engine: request.engine || this.#config.defaultEngine || 'gemini-acp',
        prompt: request.prompt,
        cwd: worktree.worktreePath,
        mode: 'worktree_repair',
        model: request.model,
        command: request.command,
        args: request.args,
        transport: request.transport,
        timeoutMs: request.timeoutMs,
        disposeGraceMs: request.disposeGraceMs,
        env: request.env,
        signal: request.signal,
        onEvent: request.onEvent,
      })

      const { diffStat, changedFiles } = await collectGitDiffStat(worktree.worktreePath)
      const checks = await runVerificationChecks(
        worktree.worktreePath,
        request.checks ?? [],
        request.env,
      )
      const allChecksPassed = checks.every((c) => c.passed)

      return {
        run,
        branch: worktree.branch,
        baseRef,
        ...(kept ? { worktreePath: worktree.worktreePath } : {}),
        kept,
        diffStat,
        changedFiles,
        checks,
        allChecksPassed,
      }
    } finally {
      if (!kept) {
        await cleanupWorktree(
          worktree.repoRoot,
          worktree.worktreePath,
          worktree.branch,
          this.ctx.logger,
        )
      }
    }
  }
}

export function apply(ctx: Context, config: Partial<SubagentAcpConfig> = {}): void {
  const service = new WorkbenchAcpService(ctx, config)
  const injectFn = (ctx as unknown as {
    inject?: (deps: string[], cb: (c: Context) => void) => void
  }).inject

  if (typeof injectFn !== 'function') {
    return
  }

  injectFn.call(ctx, ['subprocess'], (subprocCtx: Context) => {
    const subprocess = (subprocCtx as unknown as { get?: (k: string) => unknown }).get?.(
      'subprocess',
    ) as SubprocessLikeService | undefined
    service.setSubprocessService(subprocess)
    subprocCtx.effect(
      () => () => {
        service.setSubprocessService(undefined)
      },
      'dsh-subagent-acp: subprocess',
    )
  })

  injectFn.call(ctx, ['tools'], (toolsCtx: Context) => {
    const dispose = registerAcpTools(toolsCtx, service, config.defaultEngine ?? 'gemini-acp')
    toolsCtx.effect(() => dispose, 'dsh-subagent-acp: tools')
  })

  injectFn.call(ctx, ['subagents'], (subCtx: Context) => {
    const dispose = registerAcpSubagentProviders(subCtx, service)
    subCtx.effect(() => dispose, 'dsh-subagent-acp: subagents')
  })

  injectFn.call(ctx, ['webServer'], (serverCtx: Context) => {
    const dispose = registerAcpRoutes(serverCtx, service)
    serverCtx.effect(() => dispose, 'dsh-subagent-acp: webServer')
  })
}
