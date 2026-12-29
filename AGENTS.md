# Agent guide

This project connects Antigravity CLI to Codex on Windows, macOS, and Linux. Codex App mode opens new chats as drafts for manual sending and uses `codex queue` for existing chats. Codex CLI mode runs a per-turn `codex app-server` process. The bridge uses SQLite to track tasks and runs without a persistent background service.

## Repository map

- `core.cjs` owns SQLite schema and migration, bindings, task transitions, and Codex process helpers.
- `src/mcp-entry.mjs` registers `bind`, `unbind`, `submit`, `status`, `list_tasks`, `recent_replies`, `dismiss`, `resume_draft`, `steer`, `interrupt`, `approve`, `watch`, and the discovery tools below. `mcp.cjs` is the tracked bundle used by the installer.
- `src/codex-discovery.mjs` implements `list_codex_models` for the workspace provider's model catalog and `list_codex_threads` for recent sessions in the workspace's Codex index.
- `src/direct-run.mjs` owns the write connection for a CLI turn, including approvals, steering, interruption, and shutdown.
- `src/worktree.mjs` inspects linked Git worktrees and creates isolated checkouts for new chats.
- `src/task-state.mjs` reconciles tasks with Codex history. `src/receipt.mjs` extracts replies and formats result summaries.
- `install.mjs` configures the bridge on all three platforms. `Install.ps1` forwards the Windows PowerShell arguments.
- `src/agent.md` guides the Antigravity coordinator. `src/agent.local.md` is its native read-only child for small questions; keep it subagent-only, without shell, write, nested delegation or MCP access. OpenCode uses a separate coordinator. `README.md` and `README.zh-CN.md` document installation and usage.
- `src/agent.zh-CN.md` is a local Chinese reading copy excluded by `.gitignore`. When updating `src/agent.md`, keep the Chinese copy in sync if it exists locally.

## Build and verify

- Use Node.js 22.13 or later with `node:sqlite` and a native Codex CLI that supports `app-server` and `queue`. The Windows wrapper requires PowerShell 7. Git must be on PATH to create worktrees.
- Run `npm run build` after changing `src/mcp-entry.mjs` or any bundled `src/*.mjs` dependency. Include the regenerated `mcp.cjs`.
- Review the changed code first. Verify only the affected behavior, using an independent temporary state directory and a disposable Git repository for worktree checks.
- Update `src/agent.md`, `README.md`, and `README.zh-CN.md` when changing an MCP tool contract.

## Runtime and data boundaries

- Never read, write, or migrate the live `.state\bridge.sqlite` directly during development or verification. Use a separate Git worktree for schema changes so installed MCP commands can keep using the active checkout.
- Run a global install in the user's real configuration only with explicit authorization. Use an isolated home and state directory for installer tests.
- Preserve user worktrees and uncommitted changes. Leave worktree cleanup to the user, and move individual files to the Recycle Bin when deletion is authorized.
- The Antigravity coordinator uses its native terminal with `commandExecutionPolicy: sandbox`. Its tool list includes file viewers and search tools. Keep terminal commands scoped to read-only evidence gathering and authorized routine Git operations. Check for active Codex tasks in the same worktree before writing to Git and obtain explicit authorization for the destination branch before pushing. Keep commands away from sensitive files, cap their output, and delegate source edits, builds, and tests to Codex. `rg` and [ripgrep-all](https://github.com/phiresky/ripgrep-all) are optional.
- The runtime takes `<workspace> <state-db> <codex> [app|cli]` and defaults to `app`. The installer appends `cli` for `--default-mode cli`. The default applies to new chats and new bindings. Existing bindings keep their saved mode until an explicit switch or an automatic fallback to the App queue. Rerun the installer on upgrade to replace older launch arguments. The database converts saved mode values when it opens.
- Keep execution and history reads on separate connections. A CLI turn keeps its slot and thread reserved until the process using the chat exits. If turn admission remains unconfirmed, keep the reservation and reconcile from the original task after the owning bridge process exits. Fall back to the App queue once if another process is using the chat before turn submission and the task has no explicit sandbox, approval-policy, model, or effort override and no image attachments. Report that the queued turn uses the App chat's settings.
- Require explicit user consent via `persist_thread_settings` before changing an existing chat's model or reasoning effort. Validate a new chat against the actual workspace catalog and an existing chat against the provider returned by `thread/resume`. Pass image paths as native `localImage` inputs.
- Keep approvals tied to the originating RPC connection and require the user's decision. CLI execution inherits Codex settings. For an explicitly requested restricted sandbox on Windows, pass MXC to the child process only.
- Keep CLI progress in the owning process and expose it on request through `status(include_progress: true)`. Ordinary progress events must never wake `watch`.
- Use one extractor for command results and successful native `fileChange` items in CLI events and full turn history. Store bounded evidence in the versioned `tool_results_json` payload, keep the legacy array readable, and follow the existing 30-day retention. Preserve recorded CLI model reroutes during history recovery. Use Git diff to verify shell writes and net changes independently.
- Cross-process history may report an active turn as `interrupted`. Treat that history state as terminal only when it includes a valid `completedAt`.
