# @ai-workspace-lab/dsh-subagent-acp

适用于 **DeepSeek Harness (`dsh`)** 与 **XWorkmate** 的独立可选 ACP（Agent Client Protocol）子代理插件。

- **独立非内置**：不写入发行版默认内置清单，无任何其他可选插件硬依赖，可通过 `dshmarket` 或 `dsh` 配置自由安装、启停与卸载。
- **标准 ACP（stdio 上的 JSON-RPC 2.0）**：完整实现 `initialize` -> `session/new` -> `session/prompt` -> `session/update` 流式通知、权限协商（`plan` / `auto_edit`）与超时/取消时的 `SIGTERM`/`SIGKILL` 进程清理。
- **引擎预设与本地 CLI 自动发现**：
  - `gemini-acp`：默认通过 `gemini --acp` 运行（也支持 `-p ... -o stream-json` 无头模式），在 `readonly` 模式下使用 `--approval-mode plan`，在 `worktree_repair` 模式下使用 `--approval-mode auto_edit`。
  - `codex-acp`：优先使用 `codex-acp` 标准 ACP stdio，当系统仅安装 `codex` 时自动适配 `codex exec --json --sandbox <read-only|workspace-write> -C <cwd> <prompt>` 并解析 JSONL 事件流。
  - `grok-build-acp`：通过 Grok Build 官方 `grok agent stdio` 接入 ACP。
  - Claude Code CLI：严格禁止；即使通过 `custom` 指定其命令也会拒绝启动。
  - `custom`：支持自定义 ACP JSON-RPC 2.0 命令。
- **子进程环境清洗与脱敏**：基于白名单构建子进程环境（保留 `PATH`、`HOME`、`USER`、`LANG`、`LC_ALL`、`TERM`、`TMPDIR`、`SSL_CERT_FILE`、`NODE_EXTRA_CA_CERTS`、`XDG_*` 与非管理员引擎配置），强制剥离 `VAULT_TOKEN`、`VAULT_SECRET_ID`、`GITHUB_TOKEN`、`GH_TOKEN`、`AWS_SECRET_ACCESS_KEY`、`AWS_SESSION_TOKEN`、`CLOUDFLARE_API_TOKEN`、`GITEA_TOKEN`、`GITLAB_TOKEN`、`OWL_TEMP_CODE` 及 `DSH_*`，并提供 `redactSecrets()` 输出脱敏。
- **隔离 Git Worktree 修复（`acp_worktree_repair`）**：在 `os.tmpdir()/dsh-acp-worktrees/<id>` 创建独立分支 `acp-fix/<id>` 的临时 worktree（绝不污染当前工作区与 `main`），执行修复后在 worktree 内运行调用方指定的验证命令 `checks`，返回真实 `diffStat`、`changedFiles` 与退出码（默认自动清理，支持 `keepWorktree` 保留）。
- **桌面鉴权状态接口**：通过 `webServer.verifyDesktop` 保护 `GET /plugins/subagent-acp/status`，返回本地 Codex、Gemini、Grok Build CLI 检测与引擎状态（零凭据暴露）。

## 开发与校验

```bash
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run check
```
