import { spawn } from 'node:child_process'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { ResolvedCommandSpec } from './cli-detect.js'
import { buildScrubbedEnv, redactSecrets } from './env-scrub.js'
import type {
  AcpRunRequest,
  AcpRunResult,
  AcpStopReason,
  AcpTransportKind,
  SubprocessLikeHandle,
  SubprocessLikeService,
} from './types.js'

export const DEFAULT_TIMEOUT_MS = 300_000
export const DEFAULT_DISPOSE_GRACE_MS = 2_000

export function buildChildEnv(
  request: AcpRunRequest,
  resolvedPath?: string,
): Record<string, string> {
  const env = buildScrubbedEnv(request.env)
  if (resolvedPath) {
    const binDir = path.dirname(resolvedPath)
    const parts = (env.PATH ?? '').split(path.delimiter).filter(Boolean)
    if (!parts.includes(binDir)) {
      env.PATH = [binDir, ...parts].join(path.delimiter)
    }
  }
  return env
}

export function spawnManagedChild(
  spec: ResolvedCommandSpec,
  request: AcpRunRequest,
  stdinMode: 'pipe' | 'ignore',
  graceMs: number,
  signal: AbortSignal,
  subprocess?: SubprocessLikeService,
): SubprocessLikeHandle {
  const argv = [spec.resolvedPath ?? spec.command, ...spec.args]
  const env = buildChildEnv(request, spec.resolvedPath)

  if (subprocess && typeof subprocess.spawn === 'function') {
    return subprocess.spawn({
      argv,
      cwd: request.cwd,
      stdio: { stdin: stdinMode, stdout: 'pipe', stderr: 'pipe' },
      graceMs,
      signal,
      env,
    })
  }

  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: request.cwd,
    env,
    stdio: [stdinMode, 'pipe', 'pipe'],
  })

  let forceTimer: ReturnType<typeof setTimeout> | undefined
  const terminate = () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill('SIGTERM')
    } catch {
      return
    }
    if (!forceTimer) {
      forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process already exited.
          }
        }
      }, graceMs)
      forceTimer.unref?.()
    }
  }

  const onAbort = () => terminate()
  signal.addEventListener('abort', onAbort, { once: true })

  const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', (err) => {
      if (forceTimer) clearTimeout(forceTimer)
      signal.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.once('close', (exitCode, sig) => {
      if (forceTimer) clearTimeout(forceTimer)
      signal.removeEventListener('abort', onAbort)
      resolve({ exitCode, signal: sig })
    })
  })

  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done, terminate }
}

export function createLineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  stream.on('data', (chunk: Buffer | string) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let idx = buffer.indexOf('\n')
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '')
      buffer = buffer.slice(idx + 1)
      if (line.trim()) onLine(line)
      idx = buffer.indexOf('\n')
    }
  })
  stream.on('end', () => {
    buffer += decoder.end()
    const tail = buffer.replace(/\r$/, '').trim()
    if (tail) onLine(tail)
  })
}

function extractJsonlText(event: Record<string, unknown>, transport: AcpTransportKind): string | undefined {
  if (transport === 'codex-exec-json') {
    const item = event.item
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      if ((rec.type === 'agent_message' || rec.type === 'message') && typeof rec.text === 'string') {
        return rec.text
      }
    }
    if (event.type === 'agent_message' && typeof event.text === 'string') return event.text
    if (typeof event.delta === 'string') return event.delta
    return undefined
  }
  if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') {
    return event.content
  }
  if (event.type === 'result' && typeof event.response === 'string') {
    return event.response
  }
  return undefined
}

export async function runJsonlCli(
  spec: ResolvedCommandSpec,
  request: AcpRunRequest,
  options: { subprocess?: SubprocessLikeService; disposeGraceMs?: number },
): Promise<AcpRunResult> {
  const startedAt = Date.now()
  const graceMs = request.disposeGraceMs ?? options.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  let aborted = false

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

  const handle = spawnManagedChild(spec, request, 'ignore', graceMs, controller.signal, options.subprocess)
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
    handle.terminate()
  }, timeoutMs)
  timer.unref?.()

  const textParts: string[] = []
  const stderrChunks: string[] = []
  let eventsCount = 0
  let jsonError: string | undefined

  handle.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderrChunks.length < 64) {
      stderrChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    }
  })

  if (handle.stdout) {
    createLineReader(handle.stdout, (line) => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        eventsCount += 1
        const text = extractJsonlText(parsed, spec.transport)
        if (text) {
          textParts.push(text)
          request.onEvent?.({ kind: 'text', text, raw: parsed })
        } else {
          request.onEvent?.({ kind: 'status', raw: parsed })
        }
        if (parsed.type === 'error' || parsed.type === 'turn.failed') {
          const msg = parsed.message ?? (parsed.error as Record<string, unknown> | undefined)?.message
          if (typeof msg === 'string') jsonError = msg
        }
      } catch {
        // Ignore non-JSON diagnostic lines.
      }
    })
  }

  try {
    const outcome = await handle.done
    const stopReason: AcpStopReason = timedOut
      ? 'timeout'
      : aborted
        ? 'aborted'
        : outcome.exitCode === 0 && !jsonError
          ? 'completed'
          : 'error'
    const errorMsg =
      stopReason === 'error'
        ? redactSecrets(jsonError ?? (stderrChunks.join('').trim() || `Exited with code ${outcome.exitCode}`))
        : undefined
    return {
      engine: request.engine,
      mode: request.mode,
      transport: spec.transport,
      command: spec.command,
      stopReason,
      text: redactSecrets(textParts.join('')),
      eventsCount,
      durationMs: Date.now() - startedAt,
      exitCode: outcome.exitCode,
      ...(errorMsg ? { error: errorMsg } : {}),
    }
  } catch (err: unknown) {
    return {
      engine: request.engine,
      mode: request.mode,
      transport: spec.transport,
      command: spec.command,
      stopReason: timedOut ? 'timeout' : aborted ? 'aborted' : 'error',
      text: redactSecrets(textParts.join('')),
      eventsCount,
      durationMs: Date.now() - startedAt,
      error: redactSecrets(err instanceof Error ? err.message : String(err)),
    }
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', onParentAbort)
  }
}
