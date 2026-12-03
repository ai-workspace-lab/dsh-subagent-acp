import type { ResolvedCommandSpec } from './cli-detect.js'
import { redactSecrets } from './env-scrub.js'
import { createLineReader, spawnManagedChild } from './process-runner.js'
import type { AcpRunRequest, SubprocessLikeService } from './types.js'

export interface AcpAuthSelection {
  readonly methodId?: string
  readonly isDefault?: boolean
  readonly nonApiKeyMethods: readonly string[]
}

export interface AcpReadinessProbeResult {
  readonly acpReady: boolean
  readonly version?: string
  readonly authMethods: readonly string[]
  readonly reason?: string
}

export const DEFAULT_AUTH_TIMEOUT_MS = 8_000
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000

const NON_API_KEY_AUTH_PRIORITY = [
  'cached_token',
  'chatgpt',
  'codex-login',
  'oauth-personal',
  'oauth',
  'oidc',
] as const

const API_KEY_AUTH_RE = /api[-_]?key|vertex/i
export const ACP_AUTH_ERROR_RE = /auth|api\s*key|login|unauthenticated|-32000/i

function isApiKeyAuthMethod(method: Record<string, unknown>): boolean {
  const id = typeof method.id === 'string' ? method.id : ''
  const type = typeof method.type === 'string' ? method.type : ''
  const meta =
    method._meta && typeof method._meta === 'object'
      ? (method._meta as Record<string, unknown>)
      : undefined
  if (type === 'env_var') return true
  if (meta && 'api-key' in meta) return true
  return API_KEY_AUTH_RE.test(id)
}

/**
 * Inspect ACP `initialize` result and select the preferred non-API-key auth method.
 */
export function selectPreferredAcpAuthMethod(
  initResult: Record<string, unknown>,
): AcpAuthSelection {
  const rawMethods = Array.isArray(initResult.authMethods)
    ? (initResult.authMethods as Array<unknown>)
    : []

  const nonApiKeyMethods: string[] = []
  for (const item of rawMethods) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (!id || isApiKeyAuthMethod(rec)) continue
    if (!nonApiKeyMethods.includes(id)) {
      nonApiKeyMethods.push(id)
    }
  }

  const meta =
    initResult._meta && typeof initResult._meta === 'object'
      ? (initResult._meta as Record<string, unknown>)
      : undefined
  const defaultId =
    typeof meta?.defaultAuthMethodId === 'string' ? meta.defaultAuthMethodId.trim() : ''
  if (defaultId && nonApiKeyMethods.includes(defaultId)) {
    return { methodId: defaultId, isDefault: true, nonApiKeyMethods }
  }

  for (const candidate of NON_API_KEY_AUTH_PRIORITY) {
    const matched = nonApiKeyMethods.find((m) => m.toLowerCase() === candidate)
    if (matched) {
      return { methodId: matched, isDefault: false, nonApiKeyMethods }
    }
  }

  if (nonApiKeyMethods.length > 0) {
    return { methodId: nonApiKeyMethods[0], isDefault: false, nonApiKeyMethods }
  }

  return { nonApiKeyMethods }
}

function extractAgentVersion(initResult: Record<string, unknown>): string | undefined {
  const info =
    initResult.agentInfo && typeof initResult.agentInfo === 'object'
      ? (initResult.agentInfo as Record<string, unknown>)
      : undefined
  if (typeof info?.version === 'string' && info.version.trim()) {
    return info.version.trim()
  }
  const meta =
    initResult._meta && typeof initResult._meta === 'object'
      ? (initResult._meta as Record<string, unknown>)
      : undefined
  if (typeof meta?.agentVersion === 'string' && meta.agentVersion.trim()) {
    return meta.agentVersion.trim()
  }
  return undefined
}

/**
 * Probe a standard `acp-stdio` CLI (`initialize` -> optional default `authenticate` -> `session/new`)
 * without consuming API keys or triggering interactive OAuth popups.
 */
export async function probeAcpReadiness(
  spec: ResolvedCommandSpec,
  options: {
    readonly cwd?: string
    readonly timeoutMs?: number
    readonly subprocess?: SubprocessLikeService
  } = {},
): Promise<AcpReadinessProbeResult> {
  if (spec.transport !== 'acp-stdio') {
    return {
      acpReady: false,
      authMethods: [],
      reason: `Transport "${spec.transport}" is not standard acp-stdio`,
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const controller = new AbortController()
  const request: AcpRunRequest = {
    engine: 'custom',
    command: spec.command,
    cwd: options.cwd ?? process.cwd(),
    mode: 'readonly',
    prompt: '',
    timeoutMs,
  }

  const handle = spawnManagedChild(
    spec,
    request,
    'pipe',
    500,
    controller.signal,
    options.subprocess,
  )
  if (!handle.stdin || !handle.stdout) {
    handle.terminate()
    return { acpReady: false, authMethods: [], reason: 'ACP child process missing piped stdin/stdout' }
  }

  let nextId = 1
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >()
  const rejectPending = (err: Error) => {
    for (const entry of pending.values()) entry.reject(err)
    pending.clear()
  }

  const sendRequest = (method: string, params: Record<string, unknown>) => {
    const id = nextId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      handle.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  const timer = setTimeout(() => {
    controller.abort()
    handle.terminate()
    rejectPending(new Error(`ACP probe timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()

  createLineReader(handle.stdout, (line) => {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
      const waiter = pending.get(msg.id)
      if (!waiter) return
      pending.delete(msg.id)
      if (msg.error && typeof msg.error === 'object') {
        const errMsg = (msg.error as Record<string, unknown>).message
        waiter.reject(new Error(typeof errMsg === 'string' ? errMsg : JSON.stringify(msg.error)))
      } else {
        waiter.resolve((msg.result ?? {}) as Record<string, unknown>)
      }
    }
  })

  const donePromise = handle.done.then(
    (outcome) => {
      rejectPending(
        new Error(
          `ACP process exited (code=${outcome.exitCode ?? 'null'}, signal=${outcome.signal ?? 'null'})`,
        ),
      )
      return outcome
    },
    (err: unknown) => {
      const wrapped = err instanceof Error ? err : new Error(String(err))
      rejectPending(wrapped)
      throw wrapped
    },
  )

  let version: string | undefined
  let authMethods: readonly string[] = []
  let selectedNonApiMethod: string | undefined

  try {
    const initRes = await sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: '@ai-workspace-lab/dsh-subagent-acp', version: '0.1.0' },
    })

    version = extractAgentVersion(initRes)
    const authChoice = selectPreferredAcpAuthMethod(initRes)
    authMethods = authChoice.nonApiKeyMethods
    selectedNonApiMethod = authChoice.methodId

    if (authChoice.methodId && authChoice.isDefault) {
      await sendRequest('authenticate', { methodId: authChoice.methodId })
    }

    const sessionRes = await sendRequest('session/new', {
      cwd: request.cwd,
      mcpServers: [],
    })
    const sid = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : undefined
    return sid
      ? { acpReady: true, ...(version ? { version } : {}), authMethods }
      : {
          acpReady: false,
          ...(version ? { version } : {}),
          authMethods,
          reason: 'ACP session/new did not return sessionId',
        }
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err))
    const reason =
      selectedNonApiMethod && ACP_AUTH_ERROR_RE.test(msg)
        ? `Requires one-time interactive OAuth sign-in via CLI (${selectedNonApiMethod}); no API key required`
        : msg
    return {
      acpReady: false,
      ...(version ? { version } : {}),
      authMethods,
      reason,
    }
  } finally {
    clearTimeout(timer)
    try {
      handle.stdin?.end()
    } catch {
      // Ignore stdin close errors during probe cleanup.
    }
    handle.terminate()
    await donePromise.catch(() => ({ exitCode: null }))
  }
}
