import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { redactSecrets } from './env-scrub.js'
import type {
  AcpRunRequest,
  AcpRunResult,
  AcpWorktreeRepairRequest,
  AcpWorktreeRepairResult,
} from './types.js'

interface ToolOutputBlock {
  type: string
  [key: string]: unknown
}

interface ToolDefinitionLike {
  name: string
  description?: string
  parameters?: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: Record<string, unknown>, value: unknown) => ToolOutputBlock[]
  }
  execute: (input: Record<string, unknown>, execution?: unknown) => Promise<unknown>
}

interface ToolRegistryLike {
  register(definition: ToolDefinitionLike): () => void
}

interface SubagentRegistryLike {
  registerProvider?(provider: {
    readonly name: string
    readonly capabilities: {
      readonly agentOptions: boolean
      readonly agentPreset: boolean
      readonly outputSchema: boolean
      readonly depthLimit: boolean
    }
    readonly inheritsParentContext: boolean
    start(request: {
      readonly cwd: string
      readonly prompt: unknown
      readonly signal: AbortSignal
    }): Promise<{
      readonly id: string
      readonly result: Promise<{
        readonly output: readonly { type: 'text'; text: string }[]
        readonly diagnostic?: string
        readonly stopReason: string
      }>
      dispose(): Promise<void>
    }>
  }): unknown
}

export interface AcpRunnerService {
  runReadonly(
    request: Omit<AcpRunRequest, 'mode'> & { readonly mode?: 'readonly' },
  ): Promise<AcpRunResult>
  runWorktreeRepair(request: AcpWorktreeRepairRequest): Promise<AcpWorktreeRepairResult>
  runSubagent(request: AcpRunRequest): Promise<AcpRunResult>
}

function getOptionalService<T>(ctx: Context, key: string): T | undefined {
  return (ctx as unknown as { get?: (k: string) => unknown }).get?.(key) as T | undefined
}

function createJsonToolOutput() {
  return {
    schema: {},
    render: (_args: Record<string, unknown>, value: unknown): ToolOutputBlock[] => {
      if (typeof value === 'string') return [{ type: 'text', text: value }]
      try {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      } catch (err) {
        return [{ type: 'text', text: String(err) }]
      }
    },
  }
}

function promptFromBlocks(prompt: unknown): string {
  if (typeof prompt === 'string') return prompt
  if (Array.isArray(prompt)) {
    return prompt
      .map((block) => {
        if (typeof block === 'string') return block
        if (
          block &&
          typeof block === 'object' &&
          typeof (block as Record<string, unknown>).text === 'string'
        ) {
          return (block as Record<string, unknown>).text as string
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return String(prompt ?? '')
}

export function registerAcpTools(
  toolsCtx: Context,
  service: AcpRunnerService,
  defaultEngine: string,
): () => void {
  const tools = getOptionalService<ToolRegistryLike>(toolsCtx, 'tools')
  if (!tools || typeof tools.register !== 'function') {
    return () => {}
  }

  const disposers: Array<() => void> = []
  const output = createJsonToolOutput()

  const safeRegister = (definition: ToolDefinitionLike) => {
    try {
      const dispose = tools.register(definition)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (err) {
      toolsCtx.logger.warn(`dsh-subagent-acp: failed to register tool "${definition.name}": %o`, err)
    }
  }

  safeRegister({
    name: 'acp_readonly_run',
    description:
      'Run an external ACP subagent (auto, antigravity-acp, codex-acp, grok-build-acp, gemini-acp, or custom) in strict read-only inspection mode with scrubbed environment and standard ACP auth (no API keys). Claude Code CLI is prohibited.',
    parameters: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          description:
            'Engine preset: auto (default, picks first standard-ACP ready engine), antigravity-acp, codex-acp, grok-build-acp, gemini-acp, or custom; Claude Code CLI is prohibited',
        },
        prompt: { type: 'string', description: 'Read-only investigation or diagnostics prompt' },
        cwd: { type: 'string', description: 'Working directory (defaults to process cwd)' },
        model: { type: 'string', description: 'Optional model override' },
        command: { type: 'string', description: 'Optional CLI binary override' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional extra CLI args' },
        timeoutMs: { type: 'number', description: 'Execution timeout in milliseconds' },
      },
      required: ['prompt'],
    },
    output,
    execute: async (input, execution) => {
      const signal = (execution as { signal?: AbortSignal } | undefined)?.signal
      return service.runReadonly({
        engine: typeof input.engine === 'string' && input.engine ? input.engine : defaultEngine,
        prompt: String(input.prompt ?? ''),
        cwd: typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd(),
        ...(typeof input.model === 'string' && input.model ? { model: input.model } : {}),
        ...(typeof input.command === 'string' && input.command ? { command: input.command } : {}),
        ...(Array.isArray(input.args) ? { args: input.args.map(String) } : {}),
        ...(typeof input.timeoutMs === 'number' ? { timeoutMs: input.timeoutMs } : {}),
        ...(signal ? { signal } : {}),
      })
    },
  })

  safeRegister({
    name: 'acp_worktree_repair',
    description:
      'Create an isolated temporary git worktree, run a standard ACP subagent (defaults to auto-selecting the first ready no-API-key engine) in worktree_repair mode, execute verification checks, and return diffStat + check results.',
    parameters: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          description:
            'Engine preset: auto (default, picks first standard-ACP ready engine), antigravity-acp, codex-acp, grok-build-acp, gemini-acp, or custom; Claude Code CLI is prohibited',
        },
        prompt: { type: 'string', description: 'Repair task instructions' },
        repoDir: { type: 'string', description: 'Git repository directory' },
        baseRef: { type: 'string', description: 'Base git ref (defaults to main)' },
        model: { type: 'string', description: 'Optional model override' },
        command: { type: 'string', description: 'Optional CLI binary override' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional extra CLI args' },
        checks: { type: 'array', items: { type: 'string' }, description: 'Shell commands to verify repairs' },
        keepWorktree: { type: 'boolean', description: 'Keep the temporary worktree instead of cleaning it up' },
        timeoutMs: { type: 'number', description: 'Execution timeout in milliseconds' },
      },
      required: ['prompt', 'repoDir'],
    },
    output,
    execute: async (input, execution) => {
      const signal = (execution as { signal?: AbortSignal } | undefined)?.signal
      return service.runWorktreeRepair({
        engine: typeof input.engine === 'string' && input.engine ? input.engine : defaultEngine,
        prompt: String(input.prompt ?? ''),
        repoDir: String(input.repoDir ?? ''),
        ...(typeof input.baseRef === 'string' && input.baseRef ? { baseRef: input.baseRef } : {}),
        ...(typeof input.model === 'string' && input.model ? { model: input.model } : {}),
        ...(typeof input.command === 'string' && input.command ? { command: input.command } : {}),
        ...(Array.isArray(input.args) ? { args: input.args.map(String) } : {}),
        ...(Array.isArray(input.checks) ? { checks: input.checks.map(String) } : {}),
        ...(typeof input.keepWorktree === 'boolean' ? { keepWorktree: input.keepWorktree } : {}),
        ...(typeof input.timeoutMs === 'number' ? { timeoutMs: input.timeoutMs } : {}),
        ...(signal ? { signal } : {}),
      })
    },
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (err) {
        toolsCtx.logger.warn('dsh-subagent-acp: tool dispose failed: %o', err)
      }
    }
  }
}

export function registerAcpSubagentProviders(
  subCtx: Context,
  service: AcpRunnerService,
): () => void {
  const subagents = getOptionalService<SubagentRegistryLike>(subCtx, 'subagents')
  if (!subagents || typeof subagents.registerProvider !== 'function') {
    return () => {}
  }

  const disposers: Array<() => void> = []
  for (const engine of ['antigravity-acp', 'codex-acp', 'grok-build-acp', 'gemini-acp'] as const) {
    try {
      const maybeDispose = subagents.registerProvider({
        name: engine,
        capabilities: {
          agentOptions: false,
          agentPreset: false,
          outputSchema: false,
          depthLimit: false,
        },
        inheritsParentContext: false,
        async start(request) {
          const controller = new AbortController()
          const onAbort = () => controller.abort()
          request.signal.addEventListener('abort', onAbort, { once: true })

          const runPromise = service
            .runSubagent({
              engine,
              prompt: promptFromBlocks(request.prompt),
              cwd: request.cwd,
              mode: 'worktree_repair',
              signal: controller.signal,
            })
            .finally(() => {
              request.signal.removeEventListener('abort', onAbort)
            })

          return {
            id: randomUUID(),
            result: runPromise.then((res) => ({
              output: res.text ? [{ type: 'text', text: res.text }] : [],
              stopReason: res.stopReason === 'timeout' ? 'error' : res.stopReason,
              ...(res.error ? { diagnostic: redactSecrets(res.error).slice(0, 4000) } : {}),
            })),
            async dispose() {
              controller.abort()
              await runPromise.catch((err) => {
                subCtx.logger.warn(`dsh-subagent-acp "${engine}" dispose error: %o`, err)
              })
            },
          }
        },
      })
      if (typeof maybeDispose === 'function') {
        disposers.push(maybeDispose as () => void)
      }
    } catch (err) {
      subCtx.logger.warn(`dsh-subagent-acp: failed to register subagent provider "${engine}": %o`, err)
    }
  }

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (err) {
        subCtx.logger.warn('dsh-subagent-acp: subagent provider dispose failed: %o', err)
      }
    }
  }
}
