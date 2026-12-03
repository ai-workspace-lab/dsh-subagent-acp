# @ai-workspace-lab/dsh-subagent-acp

Optional standalone ACP (Agent Client Protocol) subagent plugin for **DeepSeek Harness (`dsh`)** and **XWorkmate**.

- **Non-built-in / Optional**: Designed to be installed, enabled, disabled, or uninstalled independently via `dshmarket` or `dsh` profile configuration without modifying core distro manifests, and with zero hard runtime dependencies on other optional plugins.
- **Standard ACP (JSON-RPC 2.0 over stdio)**: Implements `initialize` -> non-API-key `authenticate` -> `session/new` -> `session/set_mode` -> `session/prompt` -> streaming `session/update` notifications, permission handling (`plan` / `reject_*` vs `accept-edits` / `allow_*`), and timeout/`SIGTERM`/`SIGKILL` cancellation cleanup.
- **Engine Presets & CLI Auto-Detection**:
  - `antigravity-acp`: invokes `agy acp` (with `--sandbox` + ACP `plan` mode in `readonly` mode and `accept-edits` in `worktree_repair` mode), reusing the user's existing Antigravity Google OAuth session with zero API keys.
  - `codex-acp`: uses `codex-acp` over ACP stdio when present, or automatically adapts to `codex exec --json --sandbox <read-only|workspace-write> -C <cwd> <prompt>` with JSONL event parsing.
  - `grok-build-acp`: connects through the official Grok Build `grok agent stdio` command.
  - `gemini-acp`: invokes `gemini --acp` (or headless `-p ... -o stream-json`), supporting `--approval-mode plan` in `readonly` mode and `--approval-mode auto_edit` in `worktree_repair` mode.
  - Claude Code CLI is strictly prohibited, including through `custom` command requests.
  - `custom`: supports any custom ACP JSON-RPC 2.0 stdio command.
- **Scrubbed Child Environments**: Uses an explicit allowlist (`PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TERM`, `TMPDIR`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `XDG_*`, and non-admin engine auth) and strips sensitive tokens (`VAULT_TOKEN`, `VAULT_SECRET_ID`, `GITHUB_TOKEN`, `GH_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `CLOUDFLARE_API_TOKEN`, `GITEA_TOKEN`, `GITLAB_TOKEN`, `OWL_TEMP_CODE`, `DSH_*`), plus `redactSecrets()`.
- **Isolated Git Worktree Repair (`acp_worktree_repair`)**: Creates a temporary `git worktree` on `acp-fix/<id>` under `os.tmpdir()/dsh-acp-worktrees/` without touching the active checkout or `main`, runs the repair subagent, executes caller-specified verification `checks` inside the worktree, and returns real `diffStat`, `changedFiles`, and check exit codes.
- **Guarded Host Status Endpoint**: Registers `GET /plugins/subagent-acp/status` protected by `webServer.verifyDesktop`.


## Screenshots

![ACP / Headless Code Agent status card in XWorkmate](assets/screenshot-1.jpg)

## Quick Prompt（C+V 直接执行）

```text
调用 antigravity-acp（只读 plan 模式）在隔离 worktree 中排查当前仓库接口报错根因，给出最小修复方案与回归单测清单，先不要合并 main。
```

## Registered Tools & Services

- Service: `subagentAcp` (`WorkbenchAcpService`)
- Tools (via optional `tools` injection):
  - `acp_readonly_run`: Run `auto`, `antigravity-acp`, `codex-acp`, `grok-build-acp`, `gemini-acp`, or `custom` in strict `readonly` mode.
  - `acp_worktree_repair`: Run repairs inside an isolated temporary git worktree with real verification checks.
- Subagent Providers (via optional `subagents` injection): `antigravity-acp`, `codex-acp`, `grok-build-acp`, `gemini-acp`.
- HTTP Route (via optional `webServer` injection): `GET /plugins/subagent-acp/status`.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run check
```
