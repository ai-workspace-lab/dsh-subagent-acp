# @ai-workspace-lab/dsh-subagent-acp

Optional standalone ACP (Agent Client Protocol) subagent plugin for **DeepSeek Harness (`dsh`)** and **XWorkmate**.

- **Non-built-in / Optional**: Designed to be installed, enabled, disabled, or uninstalled independently via `dshmarket` or `dsh` profile configuration without modifying core distro manifests, and with zero hard runtime dependencies on other optional plugins.
- **Standard ACP (JSON-RPC 2.0 over stdio)**: Implements `initialize` -> `session/new` -> `session/prompt` -> streaming `session/update` notifications, permission handling (`plan` vs `auto_edit`), and timeout/`SIGTERM`/`SIGKILL` cancellation cleanup.
- **Engine Presets & CLI Auto-Detection**:
  - `gemini-acp`: invokes `gemini --acp` (or headless `-p ... -o stream-json`), supporting `--approval-mode plan` in `readonly` mode and `--approval-mode auto_edit` in `worktree_repair` mode.
  - `codex-acp`: uses `codex-acp` over ACP stdio when present, or automatically adapts to `codex exec --json --sandbox <read-only|workspace-write> -C <cwd> <prompt>` with JSONL event parsing.
  - `grok-build-acp`: connects through the official Grok Build `grok agent stdio` command.
  - Claude Code CLI is strictly prohibited, including through `custom` command requests.
  - `custom`: supports any custom ACP JSON-RPC 2.0 stdio command.
- **Scrubbed Child Environments**: Uses an explicit allowlist (`PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TERM`, `TMPDIR`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `XDG_*`, and non-admin engine auth) and strips sensitive tokens (`VAULT_TOKEN`, `VAULT_SECRET_ID`, `GITHUB_TOKEN`, `GH_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `CLOUDFLARE_API_TOKEN`, `GITEA_TOKEN`, `GITLAB_TOKEN`, `OWL_TEMP_CODE`, `DSH_*`), plus `redactSecrets()`.
- **Isolated Git Worktree Repair (`acp_worktree_repair`)**: Creates a temporary `git worktree` on `acp-fix/<id>` under `os.tmpdir()/dsh-acp-worktrees/` without touching the active checkout or `main`, runs the repair subagent, executes caller-specified verification `checks` inside the worktree, and returns real `diffStat`, `changedFiles`, and check exit codes.
- **Guarded Host Status Endpoint**: Registers `GET /plugins/subagent-acp/status` protected by `webServer.verifyDesktop`.

## Registered Tools & Services

- Service: `subagentAcp` (`WorkbenchAcpService`)
- Tools (via optional `tools` injection):
  - `acp_readonly_run`: Run `gemini-acp`, `codex-acp`, or `custom` in strict `readonly` mode.
  - `acp_worktree_repair`: Run repairs inside an isolated temporary git worktree with real verification checks.
- Subagent Providers (via optional `subagents` injection): `gemini-acp`, `codex-acp`, `grok-build-acp`.
- HTTP Route (via optional `webServer` injection): `GET /plugins/subagent-acp/status`.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run check
```
