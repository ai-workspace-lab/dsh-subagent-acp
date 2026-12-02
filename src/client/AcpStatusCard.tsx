import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type { AcpDetectedCli, AcpStatusResponse } from '../types.js'

export interface AcpStatusCardProps {
  readonly initialStatus?: AcpStatusResponse | null
  readonly fetchImpl?: typeof fetch
}

const STATUS_ENDPOINT = '/plugins/subagent-acp/status'

function formatCliMeta(cli: AcpDetectedCli): string {
  const cmdLabel = cli.version ? `${cli.command} ${cli.version}` : cli.command
  return `${cmdLabel} · ${cli.transport}`
}

export function AcpStatusCard({
  initialStatus = null,
  fetchImpl,
}: AcpStatusCardProps = {}): ReactElement {
  const [status, setStatus] = useState<AcpStatusResponse | null>(initialStatus)
  const [loading, setLoading] = useState<boolean>(initialStatus === null)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadStatus = useCallback(async () => {
    const fetcher = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)
    if (!fetcher) {
      if (mountedRef.current) {
        setLoading(false)
        setError('当前环境不支持网络请求')
      }
      return
    }

    if (mountedRef.current) {
      setLoading(true)
      setError(null)
    }

    try {
      const response = await fetcher(STATUS_ENDPOINT, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const data = (await response.json()) as AcpStatusResponse
      if (mountedRef.current) {
        setStatus(data)
        setError(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        const message = err instanceof Error ? err.message : String(err)
        setError(message || '无法获取 ACP 状态')
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false)
      }
    }
  }, [fetchImpl])

  useEffect(() => {
    if (initialStatus !== null) return
    void loadStatus()
  }, [initialStatus, loadStatus])

  const clis = status?.clis ?? []
  const modes = status?.modes ?? []

  return (
    <section className="acp-status-card" data-acp-status-card>
      <div className="acp-card-header">
        <div>
          <h3 className="acp-card-title">ACP / Headless Code Agent</h3>
          <p className="acp-card-subtitle">@ai-workspace-lab/dsh-subagent-acp</p>
        </div>
        <button
          type="button"
          className="acp-refresh-btn"
          data-acp-refresh
          disabled={loading}
          onClick={() => {
            void loadStatus()
          }}
        >
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {error && (
        <div className="acp-status-error" role="status">
          状态检测失败：{error}
        </div>
      )}

      {!error && loading && !status && (
        <div className="acp-status-hint">正在检测本地 ACP CLI…</div>
      )}

      {clis.length > 0 && (
        <div className="acp-cli-list">
          {clis.map((cli) => (
            <div key={cli.engine} className="acp-cli-row" data-acp-cli={cli.engine}>
              <div className="acp-cli-main">
                <span className="acp-cli-engine">{cli.engine}</span>
                <span className="acp-cli-meta" title={cli.resolvedPath ?? cli.command}>
                  {formatCliMeta(cli)}
                </span>
              </div>
              <span
                className={`acp-badge ${cli.available ? 'acp-badge-available' : 'acp-badge-missing'}`}
                data-acp-available={cli.available ? 'true' : 'false'}
              >
                {cli.available ? '可用' : '未检测到'}
              </span>
            </div>
          ))}
        </div>
      )}

      {modes.length > 0 && (
        <div className="acp-modes-row" data-acp-modes>
          <span className="acp-modes-label">模式</span>
          {modes.map((mode) => (
            <span key={mode} className="acp-mode-pill" data-acp-mode={mode}>
              {mode}
            </span>
          ))}
        </div>
      )}
    </section>
  )
}
