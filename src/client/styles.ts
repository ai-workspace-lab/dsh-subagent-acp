export const ACP_STATUS_CARD_CSS = `
.acp-status-card {
  --acp-surface: var(--xw-surface-primary, #ffffff);
  --acp-surface-muted: var(--xw-surface-secondary, #f4f6fa);
  --acp-border: var(--xw-border-subtle, #e4e8f0);
  --acp-text: var(--xw-text-primary, #111827);
  --acp-text-muted: var(--xw-text-secondary, #6b7280);
  --acp-accent: var(--xw-accent-primary, #0b57d0);
  --acp-ok-bg: rgba(16, 185, 129, 0.14);
  --acp-ok-text: #047857;
  --acp-ok-border: rgba(16, 185, 129, 0.28);
  --acp-muted-bg: #f1f5f9;
  --acp-muted-text: #64748b;
  --acp-muted-border: #e2e8f0;
  --acp-err-bg: rgba(239, 68, 68, 0.1);
  --acp-err-text: #b91c1c;
  --acp-err-border: rgba(239, 68, 68, 0.25);

  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
  border: 1px solid var(--acp-border);
  border-radius: 14px;
  background: var(--acp-surface);
  color: var(--acp-text);
  font-size: 13px;
  line-height: 1.45;
  box-sizing: border-box;
}

body[data-ds-dark-theme] .acp-status-card {
  --acp-surface: var(--xw-surface-primary, #1b2030);
  --acp-surface-muted: var(--xw-surface-secondary, #22293b);
  --acp-border: var(--xw-border-subtle, #2b3347);
  --acp-text: var(--xw-text-primary, #f3f4f6);
  --acp-text-muted: var(--xw-text-secondary, #9ca3af);
  --acp-accent: var(--xw-accent-primary, #4b8fe8);
  --acp-ok-bg: rgba(16, 185, 129, 0.18);
  --acp-ok-text: #34d399;
  --acp-ok-border: rgba(52, 211, 153, 0.3);
  --acp-muted-bg: rgba(148, 163, 184, 0.12);
  --acp-muted-text: #94a3b8;
  --acp-muted-border: rgba(148, 163, 184, 0.24);
  --acp-err-bg: rgba(239, 68, 68, 0.16);
  --acp-err-text: #fca5a5;
  --acp-err-border: rgba(248, 113, 113, 0.3);
}

.acp-card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.acp-card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--acp-text);
}

.acp-card-subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--acp-text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.acp-refresh-btn {
  padding: 5px 11px;
  border: 1px solid var(--acp-border);
  border-radius: 8px;
  background: var(--acp-surface-muted);
  color: var(--acp-text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

.acp-refresh-btn:hover:not(:disabled) {
  border-color: var(--acp-accent);
  color: var(--acp-accent);
}

.acp-refresh-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

.acp-cli-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.acp-cli-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 10px;
  background: var(--acp-surface-muted);
  border: 1px solid var(--acp-border);
}

.acp-cli-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.acp-cli-engine {
  font-size: 13px;
  font-weight: 600;
  color: var(--acp-text);
}

.acp-cli-meta {
  font-size: 12px;
  color: var(--acp-text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  border: 1px solid transparent;
}

.acp-badge-available {
  background: var(--acp-ok-bg);
  color: var(--acp-ok-text);
  border-color: var(--acp-ok-border);
}

.acp-badge-missing {
  background: var(--acp-muted-bg);
  color: var(--acp-muted-text);
  border-color: var(--acp-muted-border);
}

.acp-modes-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.acp-modes-label {
  font-size: 12px;
  color: var(--acp-text-muted);
  margin-right: 2px;
}

.acp-mode-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 7px;
  background: var(--acp-surface-muted);
  border: 1px solid var(--acp-border);
  color: var(--acp-text);
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.acp-status-hint {
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  background: var(--acp-surface-muted);
  color: var(--acp-text-muted);
  border: 1px solid var(--acp-border);
}

.acp-status-error {
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  background: var(--acp-err-bg);
  color: var(--acp-err-text);
  border: 1px solid var(--acp-err-border);
}
`
