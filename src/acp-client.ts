import {
  ACP_AUTH_ERROR_RE,
  DEFAULT_AUTH_TIMEOUT_MS,
  probeAcpReadiness,
  selectPreferredAcpAuthMethod,
  type AcpAuthSelection,
  type AcpReadinessProbeResult,
} from './acp-probe.js'
import {
  detectLocalClis,
  resolveCommandSpec,
  resolveExecutable,
  type CliDetectOptions,
  type ResolvedCommandSpec,
} from './cli-detect.js'
import { redactSecrets } from './env-scrub.js'
import {
  createLineReader,
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_TIMEOUT_MS,
  runJsonlCli,
  spawnManagedChild,
} from './process-runner.js'
import type {
  AcpRunRequest,
  AcpRunResult,
  AcpStopReason,
  AcpStreamEvent,
  SubprocessLikeService,
} from './types.js'

export {
  detectLocalClis,
  probeAcpReadiness,
  resolveExecutable,
  selectPreferredAcpAuthMethod,
  type AcpAuthSelection,
  type AcpReadinessProbeResult,
  type CliDetectOptions,
}

export interface AcpClientOptions extends CliDetectOptions {
  readonly subprocess?: SubprocessLikeService
  readonly disposeGraceMs?: number
}

function extractTextFromUpdate(params: Record<string, unknown>): {
  kind: AcpStreamEvent['kind']
  text?: string
} {
  const update =
    params.update && typeof params.update === 'object'
      ? (params.update as Record<string, unknown>)
      : params
  const kindRaw = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
  const kind: AcpStreamEvent['kind'] =
    kindRaw === 'agent_thought_chunk'
      ? 'thought'
      : kindRaw === 'tool_call' || kindRaw === 'tool_call_update'
        ? 'tool_call'
        : 'text'

  const content = update.content
  if (typeof content === 'string') return { kind, text: content }
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as Record<string, unknown>).text
    if (typeof text === 'string') return { kind, text }
  }
  if (Array.isArray(content)) {
    const joined = content
      .map((item) =>
        item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string'
          ? ((item as Record<string, unknown>).text as string)
          : '',
      )
      .join('')
    if (joined) return { kind, text: joined }
  }
  if (typeof update.text === 'string') return { kind, text: update.text }
  if (typeof update.delta === 'string') return { kind, text: update.delta }
  return { kind }
}

function mapAcpStopReason(raw: unknown): AcpStopReason {
  if (raw === 'end_turn' || raw === 'completed') return 'completed'
  if (raw === 'cancelled' || raw === 'aborted') return 'aborted'
  if (raw === 'max_tokens' || raw === 'max-tokens') return 'max-tokens'
  if (raw === 'refusal') return 'refusal'
  return 'completed'
}

function selectSessionModeId(
  sessionRes: Record<string, unknown>,
  mode: AcpRunRequest['mode'],
): string | undefined {
  const modes =
    sessionRes.modes && typeof sessionRes.modes === 'object'
      ? (sessionRes.modes as Record<string, unknown>)
      : undefined
  if (!modes) return undefined
  const currentModeId = typeof modes.currentModeId === 'string' ? modes.currentModeId : undefined
  const available = Array.isArray(modes.availableModes)
    ? (modes.availableModes as Array<unknown>)
    : []
  const targetMode = mode === 'readonly' ? 'plan' : 'accept-edits'
  const hasTarget = available.some(
    (entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>).id === targetMode,
  )
  if (!hasTarget || currentModeId === targetMode) return undefined
  return targetMode
}

function pickPermissionOutcome(
  params: Record<string, unknown>,
  mode: AcpRunRequest['mode'],
): Record<string, unknown> {
  const options = Array.isArray(params.options)
    ? (params.options as Array<Record<string, unknown>>)
    : []
  if (mode === 'readonly') {
    const rejectOpt = options.find(
      (opt) => opt.kind === 'reject_once' || opt.kind === 'reject_always',
    )
    if (rejectOpt && typeof rejectOpt.optionId === 'string') {
      return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
    }
    return { outcome: { outcome: 'cancelled' } }
  }
  const allowOpt = options.find(
    (opt) => opt.kind === 'allow_once' || opt.kind === 'allow_always',
  )
  if (allowOpt && typeof allowOpt.optionId === 'string') {
    return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
  }
  return { outcome: { outcome: 'cancelled' } }
}

async function runAcpStdio(
  spec: ResolvedCommandSpec,
  request: AcpRunRequest,
  options: AcpClientOptions,
): Promise<AcpRunResult> {
  const startedAt = Date.now()
  const graceMs = request.disposeGraceMs ?? options.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  let aborted = false
  let sessionId: string | undefined

  const onParentAbort = () => {
    aborted = true
    controller.abort()
  }
  if (request.signal) {
    if (request.signal.aborted) {
      return {
        engine: request.engine,
        mode: request.mode,
        transport: spec.transport,
        command: spec.command,
        stopReason: 'aborted',
        text: '',
        eventsCount: 0,
        durationMs: Date.now() - startedAt,
      }
    }
    request.signal.addEventListener('abort', onParentAbort, { once: true })
  }

  const handle = spawnManagedChild(spec, request, 'pipe', graceMs, controller.signal, options.subprocess)
  if (!handle.stdin || !handle.stdout) {
    request.signal?.removeEventListener('abort', onParentAbort)
    handle.terminate()
    throw new Error('ACP child process missing piped stdin/stdout')
  }

  const stderrChunks: string[] = []
  handle.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderrChunks.length < 64) {
      stderrChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    }
  })

  let nextId = 1
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >()
  const textParts: string[] = []
  let eventsCount = 0

  const sendMessage = (payload: Record<string, unknown>) => {
    handle.stdin?.write(`${JSON.stringify(payload)}\n`)
  }

  const sendRequest = (method: string, params: Record<string, unknown>) => {
    const id = nextId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      sendMessage({ jsonrpc: '2.0', id, method, params })
    })
  }

  const sendRequestWithTimeout = (
    method: string,
    params: Record<string, unknown>,
    ms: number,
  ) => {
    const id = nextId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const reqTimer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`ACP "${method}" timed out after ${ms}ms`))
      }, ms)
      reqTimer.unref?.()
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(reqTimer)
          resolve(value)
        },
        reject: (err) => {
          clearTimeout(reqTimer)
          reject(err)
        },
      })
      sendMessage({ jsonrpc: '2.0', id, method, params })
    })
  }

  const rejectPending = (err: Error) => {
    for (const entry of pending.values()) {
      entry.reject(err)
    }
    pending.clear()
  }

  const timer = setTimeout(() => {
    timedOut = true
    if (sessionId) {
      try {
        sendMessage({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      } catch {
        // Ignore write errors during timeout cancellation.
      }
    }
    controller.abort()
    handle.terminate()
    rejectPending(new Error(`ACP request timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()

  controller.signal.addEventListener(
    'abort',
    () => {
      if (sessionId && !timedOut) {
        try {
          sendMessage({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
        } catch {
          // Ignore write errors during abort.
        }
      }
      handle.terminate()
      if (!timedOut) {
        rejectPending(new Error('ACP request aborted'))
      }
    },
    { once: true },
  )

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
      return
    }

    if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
      eventsCount += 1
      const parsed = extractTextFromUpdate(msg.params as Record<string, unknown>)
      if (parsed.kind === 'text' && parsed.text) {
        textParts.push(parsed.text)
      }
      request.onEvent?.({ kind: parsed.kind, text: parsed.text, raw: msg.params })
      return
    }

    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        const result = pickPermissionOutcome((msg.params ?? {}) as Record<string, unknown>, request.mode)
        sendMessage({ jsonrpc: '2.0', id: msg.id, result })
      } else {
        sendMessage({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        })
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

  try {
    const initRes = await sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: '@ai-workspace-lab/dsh-subagent-acp', version: '0.1.0' },
    })

    const authChoice = selectPreferredAcpAuthMethod(initRes)
    let authAttempted = false
    if (authChoice.methodId && authChoice.isDefault) {
      authAttempted = true
      await sendRequestWithTimeout(
        'authenticate',
        { methodId: authChoice.methodId },
        DEFAULT_AUTH_TIMEOUT_MS,
      )
    }

    let sessionRes: Record<string, unknown>
    try {
      sessionRes = await sendRequest('session/new', {
        cwd: request.cwd,
        mcpServers: [],
      })
    } catch (sessionErr: unknown) {
      const errText = sessionErr instanceof Error ? sessionErr.message : String(sessionErr)
      if (!authAttempted && authChoice.methodId && ACP_AUTH_ERROR_RE.test(errText)) {
        authAttempted = true
        try {
          await sendRequestWithTimeout(
            'authenticate',
            { methodId: authChoice.methodId },
            DEFAULT_AUTH_TIMEOUT_MS,
          )
        } catch (authErr: unknown) {
          const authMsg = authErr instanceof Error ? authErr.message : String(authErr)
          if (authMsg.includes('timed out')) {
            throw new Error(
              `ACP auth method "${authChoice.methodId}" requires one-time interactive account sign-in in the external CLI; standard ACP does not use API keys`,
            )
          }
          throw authErr
        }
        sessionRes = await sendRequest('session/new', {
          cwd: request.cwd,
          mcpServers: [],
        })
      } else {
        throw sessionErr
      }
    }

    sessionId = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : undefined
    if (!sessionId) {
      throw new Error('ACP session/new response did not include sessionId')
    }

    const desiredModeId = selectSessionModeId(sessionRes, request.mode)
    if (desiredModeId) {
      await sendRequestWithTimeout(
        'session/set_mode',
        { sessionId, modeId: desiredModeId },
        DEFAULT_AUTH_TIMEOUT_MS,
      )
    }

    const promptRes = await sendRequest('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: request.prompt }],
    })

    if (textParts.length === 0 && typeof promptRes.text === 'string') {
      textParts.push(promptRes.text)
    }

    handle.stdin.end()
    const outcome = await Promise.race([
      donePromise,
      new Promise<{ exitCode: number | null }>((resolve) => {
        setTimeout(() => {
          handle.terminate()
          resolve({ exitCode: null })
        }, 250).unref?.()
      }),
    ])

    return {
      engine: request.engine,
      mode: request.mode,
      transport: spec.transport,
      command: spec.command,
      sessionId,
      stopReason: mapAcpStopReason(promptRes.stopReason),
      text: redactSecrets(textParts.join('')),
      eventsCount,
      durationMs: Date.now() - startedAt,
      exitCode: outcome.exitCode,
    }
  } catch (err: unknown) {
    handle.terminate()
    await donePromise.catch(() => ({ exitCode: null }))
    const stderrTail = redactSecrets(stderrChunks.join('').trim().slice(-500))
    const baseMsg = redactSecrets(err instanceof Error ? err.message : String(err))
    return {
      engine: request.engine,
      mode: request.mode,
      transport: spec.transport,
      command: spec.command,
      ...(sessionId ? { sessionId } : {}),
      stopReason: timedOut ? 'timeout' : aborted ? 'aborted' : 'error',
      text: redactSecrets(textParts.join('')),
      eventsCount,
      durationMs: Date.now() - startedAt,
      error: stderrTail ? `${baseMsg} (${stderrTail})` : baseMsg,
    }
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', onParentAbort)
  }
}

/**
 * Execute an ACP or adapted CLI subagent run with scrubbed env and timeout/cancellation cleanup.
 */
export async function runAcpSubagent(
  request: AcpRunRequest,
  options: AcpClientOptions = {},
): Promise<AcpRunResult> {
  const spec = resolveCommandSpec(request, options)
  if (spec.transport === 'acp-stdio') {
    return runAcpStdio(spec, request, options)
  }
  return runJsonlCli(spec, request, options)
}
