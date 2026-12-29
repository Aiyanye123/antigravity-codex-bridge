# antigravity-codex-bridge

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

antigravity-codex-bridge connects Antigravity CLI to Codex on Windows, macOS, and Linux so Gemini can coordinate and review work that Codex performs in your project.

- Gemini prepares and dispatches tasks, waits in the background, checks results, and follows up on gaps. It receives a result summary by default to save context and can fetch the full reply on request.
- For a short read-only task, Gemini can delegate to `agydex-local` inside Antigravity without opening a Codex chat. Use Codex for changes, builds, tests, and larger investigations.
- Open or bind Codex chats in a default session and any number of parallel sessions. Independent tasks can run in separate Git worktrees (separate directories).
- Gemini can gather evidence and perform authorized routine Git operations with Antigravity's native terminal. Codex handles source edits, code review, builds, tests, and long materials.
- The bridge runs locally without a persistent background service. It keeps bindings and task records in SQLite and clears stored reply text from finished tasks after 30 days.

## Installation

Set up these tools on the same computer, then sign in to Antigravity and Codex.

| Requirement | Where to get it |
| --- | --- |
| Node.js 22.13 or newer, with 24 LTS recommended | [Node.js downloads](https://nodejs.org/en/download) |
| Antigravity CLI, preferably 1.5.13 or newer | [Google Antigravity installation guide](https://antigravity.google/docs/cli/tutorial) |
| Native Codex CLI with `app-server` and `queue` support | [OpenAI's Codex CLI installation guide](https://learn.chatgpt.com/docs/cli) |
| ChatGPT with Codex, for Codex App mode. On Linux, the app is in Preview and the bridge uses `xdg-open`. | [Windows](https://learn.chatgpt.com/docs/windows/windows-app) · [macOS](https://learn.chatgpt.com/docs/app) · [Linux](https://learn.chatgpt.com/docs/linux/linux-app) |
| PowerShell 7, if using the Windows `Install.ps1` wrapper | [Microsoft installation guide](https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows) |
| Git, for creating separate worktrees | [Git downloads](https://git-scm.com/downloads) |

In a new terminal, check the commands below. The `queue` help should list `--thread` and `--message`. Codex CLI mode uses the Codex CLI 0.171.0 app-server protocol. On Windows, `Get-Command codex.exe` should find a native executable.

```text
node --version
agy --version
codex queue --help
codex app-server --help
```

### Install manually

On GitHub, choose **Code → Download ZIP** and extract it to a folder you can keep. You can also clone the repository with Git.

```sh
git clone https://github.com/Aiyanye123/antigravity-codex-bridge.git
cd antigravity-codex-bridge
```

From the bridge directory, run the installer for the current user. The repository includes the runtime files.

```text
node install.mjs --global
```

The existing PowerShell 7 entry point on Windows accepts the same settings.

```powershell
.\Install.ps1 -Global
```

To scope the bridge to one project, run `node install.mjs --workspace <path>` or `.\Install.ps1 -Workspace <path>` from the bridge directory.

In an interactive terminal, omit `--target` (PowerShell `-Target`) to choose Antigravity, OpenCode or both. Hosts already configured in this scope are marked `(current)` and checked. On a first install, the menu checks hosts found on PATH, or Antigravity if neither is found. Move with ↑/↓, j/k or Tab. Press Space to toggle the highlighted host or 1 or 2 to toggle a host directly. Select at least one and press Enter. In line mode, enter `1`, `2`, `1,2`, `1 2` or `all`, or press Enter to keep the defaults.

If you omit the mode flag, use the up or down arrow and press Enter to choose Codex App or CLI mode next. The menu starts on App for a new install and highlights CLI when reinstalling an existing CLI configuration. Press Esc or Ctrl+C to cancel.

For scripts, use `--target antigravity|opencode|all` and `--default-mode app|cli` (PowerShell `-Target` and `-DefaultMode`) to skip the respective menus. With redirected input or output, the defaults are Antigravity and App.

Start `agy --agent agydex` from the folder where Codex should work. Keep the bridge's installation folder in place because Antigravity references files there.

### OpenCode v2 (opt-in)

OpenCode v2 is an optional second host. Use [OpenCode v2.5.1](https://github.com/anomalyco/opencode/releases/tag/v2.5.1) and a separate Node.js 22.13+ executable on the same computer. Choose the scope explicitly:

```sh
node install.mjs --workspace /path/to/project --target opencode --default-mode cli
# Or: node install.mjs --global --target opencode --default-mode cli
```

Use `--target all` to configure both hosts and `--target antigravity` for Antigravity alone. Restart the OpenCode server after installation, open the target project and select the installed bridge agent before dispatching a task. Do not paste a v1 `plugin` or `promptAsync` example into v2. Keep the bridge directory; local configuration points to it.

OpenCode tasks use a separate owner namespace in the same bridge state. To preserve cross-host CLI writer protection, point both hosts at the **same physical** SQLite file on the same machine via the existing state directory option. Do not copy the active database. Keep approval decisions in the Codex UI or the host's actual confirmation prompt, not in synthetic notification text. A queued notification is not a model response: use the status tool to check a task when its notification has not arrived. TUI records without verified OpenCode session status remain visible.

The installed bridge delegates actual jobs to Codex; this is separate from installing or running the mock-based development checks. To exercise the integration without a real call, use a disposable workspace, temporary configuration/state and a fake Codex executable.

Run the optional OpenCode integration check against a downloaded v2.5.1 binary. It uses a local mock model, temporary state and no Codex login:

```sh
OPENCODE_TEST_BIN=/absolute/path/to/opencode node --test test/opencode-e2e.test.mjs
```

On Windows, run the following from the bridge directory in PowerShell 7. Use `-Target all` for both hosts or `-Target antigravity` for Antigravity alone. The installer and optional test locate the native executable inside the official npm package through its PATH shim. You can also set `OPENCODE_TEST_BIN` to the absolute path of `opencode.exe`.

```powershell
.\Install.ps1 -Workspace 'C:\Work\MyProject' -Target opencode -DefaultMode cli

# Optional integration test
$env:OPENCODE_TEST_BIN = (Get-Command opencode).Source
node --test test/opencode-e2e.test.mjs
```

### Use Codex CLI mode

Use `node install.mjs --global --default-mode cli`, or `.\Install.ps1 -Global -DefaultMode cli` in PowerShell, to start turns through Codex CLI, including over SSH or on a headless host. To use Codex App mode by default, rerun the installer for the same scope with `--default-mode app` or `-DefaultMode app`. Restart Antigravity after changing the installation. The default applies to new chats and bindings. To switch the mode of an existing binding, tell Antigravity which mode to use for its next task.

To upgrade, update the bridge files in the same folder and rerun the installer with the desired default mode before restarting Antigravity. Repeat for any workspace installs. The installer reuses the state directory in the managed configuration unless you pass `--state-directory <path>`. It refreshes the managed agent and MCP settings, keeps other MCP servers, and stops on an edited agent or conflicting server. The bridge converts saved task and binding modes on its first launch after the upgrade.

### Ask an agent to install it

Copy this prompt into an agent that can use your local terminal.

```text
Install antigravity-codex-bridge for my current user on this computer.
Read and follow the README at https://github.com/Aiyanye123/antigravity-codex-bridge
If you are already in a local copy of the project, use it. Otherwise, clone it with Git or download the ZIP into a permanent folder my user can write to. Preserve any existing configuration and session database.
Check for Node.js 22.13+, Antigravity CLI, and the native Codex CLI. Check codex queue --help and codex app-server --help. For App mode, check Codex App. Use the official guides linked in the README for missing prerequisites and tell me if sign-in or a system prompt needs my attention.
Run node install.mjs --global --default-mode app from the bridge folder. Use --default-mode cli if I asked for CLI-only operation. If there is a configuration conflict, preserve the existing files and tell me where it is.
Use agy agents and agy mcp list to verify that agydex and codex_bridge are available. Tell me where the bridge is installed, what you verified, and how to run agy --agent agydex from my work folder. Verify the installation without dispatching a real task.
```

## Quick start

### Give a small task to Antigravity

After installing or upgrading, restart in your project with `agy --agent agydex`. Try: **“Ask the local Antigravity helper to read README.md and list the prerequisites. Don't use Codex.”** The coordinator passes the paths and question to `agydex-local`, a [native Antigravity subagent](https://antigravity.google/docs/subagents/?tab=cli) with a fresh conversation in the same workspace. It inherits the Antigravity model and can read specified files and message the parent. It has no shell, editing tools, nested delegation, or inherited MCP servers. It can also return a text draft without writing a file.

Use `/agents` in the running CLI to inspect the child or press `k` on that child to stop it. Its reply goes to the originating Antigravity conversation; it does not create a bridge task, start a Codex turn, or change a binding. If local delegation is unavailable or insufficient, the coordinator reports the limitation rather than silently switching providers. Saying “use Codex” still takes the usual bridge route. The OpenCode host is unchanged.

The helper is instructed to use only `read_file` and `send_message`. CLI 1.6.4 also advertises `list_resources`, `read_resource`, and `manage_task` to the helper. The tool list alone does not guarantee isolation.

To verify this without an account or a real model request, set `AGY_TEST_BIN` to the absolute path of a native `agy` executable and run `node --test test/antigravity-e2e.test.mjs` (tested with CLI 1.6.5). The test uses a temporary home and a scripted Gemini-compatible endpoint on loopback to exercise the actual child invocation, file read, and reply.

### Start a new Codex chat in your working folder

Go to the folder where you want Codex to work and start Antigravity. Use your actual project path, for example `C:\Work\MyProject` on Windows or `~/Work/MyProject` on macOS or Linux.

```sh
cd ~/Work/MyProject
agy --agent agydex
```

Give Antigravity a task, such as “Ask Codex to inspect this folder and briefly explain the main files. Leave the files as they are.”

In Codex App mode (`app`), the bridge opens a new chat with a prefilled App draft. Review the text, keep the task marker, then click **Send**. In Codex CLI mode (`cli`), Codex CLI starts the turn immediately.

When the bridge opens or reopens an App draft, the coordinator prompts you to send it and immediately starts watching in the background. If it detects the send within 30 seconds, the same watch continues through execution. If it still sees an unsent draft, it reports `watch_state: "awaiting_send"`, reminds you, and tries one more 30-second watch. If the second watch still sees an unsent draft, automatic retries stop. You can send it and ask for the result, reopen it, or dismiss it. If multiple chats contain the same task marker, the coordinator shows the warning and waits for you to identify the correct chat.

When the encoded URL for a new App draft exceeds 20,000 characters, the bridge saves the full task text under `draft-specs/` beside the state database. The composer keeps the task marker, a preview, the specification path, and the receipt instructions. `submit` and `resume_draft` return that path as `draft_spec_file`. Reopening an unsent draft reuses the file or rebuilds it from the saved draft if missing. At startup, the bridge can delete a specification after Codex has confirmed the turn ended and 30 days have elapsed. Drafts awaiting delivery, dismissed tasks, and files without a matching task are retained.

Codex App needs read access to the specification path, which may be outside the chat's workspace. If a strict workspace sandbox blocks the read, you can approve access to that file under your policy or resolve the original draft and dispatch through CLI mode, which passes the task text directly.

### Bind an existing Codex chat

To copy the active chat's link in Codex App, press `⌘` + `⌥` + `L` on macOS or `Ctrl` + `Alt` + `L` on Windows and Linux. In a CLI-only setup, give Antigravity the full UUID of the saved Codex session. [Codex App keyboard shortcuts](https://learn.chatgpt.com/docs/reference/commands#keyboard-shortcuts)

```text
Bind this Codex chat codex://threads/00000000-0000-4000-8000-000000000001
```

After Gemini confirms the binding and working folder, give Antigravity a task. In App mode, tasks enter the App queue for that chat and use its working folder and model settings. If a task stays queued, open the target chat in Codex App.

When you explicitly give Gemini a chat link or UUID and ask it to dispatch a task, it can send both in one `submit` call with `bind_session`. The named slot must be unbound or already point to that chat, with any pending draft resolved first. An existing binding to the same chat keeps its saved mode by default. This option cannot be combined with `new_chat: true`, `worktree: true`, or `follow_up_task_id`. If dispatch fails after the binding is made, the binding remains. If delivery is unconfirmed, check the original task before sending again.

### Codex CLI mode and approvals

To switch to CLI mode, ask Antigravity to use `execution_mode: "cli"` in `submit`. This starts the task immediately in a new or existing chat. Later tasks on the same binding keep using CLI mode. To switch back, use `execution_mode: "app"`.

CLI turns use Codex's local settings unless you explicitly request a different `sandbox` or `approval_policy`. An explicit read-only or workspace-write sandbox uses MXC for the child process on Windows. Keep Antigravity open for approval requests and the result summary. You can ask Gemini to adjust an active CLI turn mid-run or interrupt it. When Codex asks for approval or an answer, Gemini shows the request and sends your decision through `approve`. If `submit` or `approve` already returns a request the bridge can answer, Gemini shows it immediately and waits for your decision. It calls `watch` when the task is still running and there is no new request to show.

CLI dispatch uses the binding's saved model and reasoning effort when both `model` and `effort` are omitted. You can save or clear those settings in the TUI while the session is idle. Saving in the TUI supplies consent for later dispatches to use those values. Explicitly passing either field for an existing chat still requires `persist_thread_settings: true` with your consent. Once accepted, a turn with explicit settings replaces the saved pair. An omitted field in that pair inherits Codex's setting. The bridge checks effective values using the target workspace's model catalog for a new chat or the provider returned when resuming an existing chat.

The bridge releases the chat when a CLI turn finishes. If another process is using the chat, a CLI task using the chat's settings and carrying only text or ordinary files can fall back to the App queue once. The bridge reports this as `app_fallback: true`. A task with a sandbox or approval override, an explicit or saved CLI model or effort, or native images reports the conflict. Wait for the chat to become idle or confirm retrying in App mode with the App chat's settings and any images sent as workspace paths.

For a running task in CLI mode, `status` with `include_progress: true` shows the latest short plan, active operations, patch evidence, token usage, and any reported model reroutes. Use `can_steer` and `can_interrupt` to see whether the current bridge can send those requests. When the connection is unavailable, the tool gives a reason. `watch` keeps waiting through ordinary progress updates.

In App and CLI modes, the final `watch` result and `status(report_mode: "summary")` default to `evidence_mode: "compact"`. Compact evidence shows the observed command count when available, short command results, excerpts of failed commands' output, and a bounded list of successful native patches (`changed_files`) with move destinations and truncation flags. Successful command output is available in `evidence_mode: "full"`, which expands the evidence the bridge retained. `status` defaults to `evidence_mode: "none"` when fetching the full reply or querying state alone. To fetch evidence on its own, use `status` with `report_mode: "none", evidence_mode: "full"`. Check the final Git diff separately when you need to account for shell writes or verify the net changes. Live progress and reported model reroutes are available in CLI mode. History recovery preserves any reroutes recorded before a disconnect. Evidence and task replies follow the same 30-day retention period.

When you already know you need the full reply, use `watch(report_mode: "full")`. It omits evidence by default and accepts an explicit `evidence_mode`. If tasks share a Codex turn, the bridge can deliver one full reply after a summary. After the full reply, subsequent waits on that shared turn omit the duplicate report. `status` can still reread it on demand.

In full mode, `watch` and `status` keep replies inline when the body is at most 12,288 UTF-8 bytes and the MCP tool result JSON is at most 14,336 bytes. If either limit is exceeded, they return a summary and `report_kind: "file"`. Open `report_file` with `read_file`, or use `report_headings` to read a range of file lines. The UTF-8 Markdown export keeps the original body below task metadata and is stored beside the state database in `reports/<project>-<hash6>/`. Requesting the full reply again can rebuild a missing export while SQLite still holds the report. On startup, the bridge deletes expired managed exports after 30 days and removes empty project directories.

For a reported turn, `watch`, `status`, `list_tasks`, and the latest task in each binding can show an optional `outcome`. Codex uses `completed` for delivered work, `partial` when work or verification remains, and `blocked` when a missing prerequisite prevents the main delivery. It describes the whole turn and does not change the task state. Summaries omit the recognized tag line. Full replies keep it.

### Run tasks in parallel

Keep using the default session for everyday work. To work in parallel, ask Antigravity to use separate sessions such as `docs` and `feature-a`. Name the same session when reopening its draft or following up. The `bindings` overview shows each binding's Codex chat, working directory, latest task state, and number of pending approvals or questions. To see recent tasks across sessions in one list, ask Antigravity to use `list_tasks` with `all_sessions: true` and omit `session_name`.

`status` includes the overview and current bound directory by default when you omit `task_id`. For a specific task, pass `include_bindings: true` to request both.

To isolate changes, ask for a new session in a Git worktree. Git must be on PATH and the current checkout must have a commit. For session `feature-a`, the bridge creates a sibling directory such as `MyProject-agy-feature-a-3f8a1b2c` on branch `agy/feature-a-3f8a1b2c`, starting from the current checkout's HEAD. The suffix uses the first eight characters of the task UUID without hyphens. Uncommitted files stay in the current checkout. You can also bind a chat that already uses a worktree. Unbinding or dismissing a task leaves the worktree and branch on disk for you to merge or clean up.

For acceptance, ask Antigravity to use `list_tasks` with `include_worktrees: true`. This read-only view lists worktrees bound to the current conversation and bridge-named linked worktrees in the current repository, including legacy UUID names. It shows commit counts and file changes when the baseline is known, uncommitted changes, and whether the branch tip is an ancestor of the main checkout's HEAD. File lists show up to 20 entries each, with a truncation flag.

`cleanup_ready` is `true` when all visible checks pass, `false` when a blocker is found, or `null` when readiness cannot be established. `cleanup_blockers` includes conditions such as local changes, ignored files, unmerged commits, locks, active tasks, and any remaining binding. Ignored filenames are omitted from the check. Occupancy covers the shared bridge database and cannot see external processes or manual App activity. You decide whether to clean up the worktree.

When a worktree is created, `worktree_environment.missing_local_paths` can list common local files or dependency directories present in the main checkout and absent in the new one. The bridge checks only presence and Git tracking for those candidates. It leaves copying and setup to you.

### Everyday commands

For complex tasks or unclear requirements, use Antigravity's built-in `/grill-me` to clarify requirements and acceptance criteria one at a time before `agydex` dispatches the task to Codex. If clarification requires a closer look at the codebase, Codex handles the read-only review.

| What you want | What to do |
| --- | --- |
| Check which chat is bound | Ask “Which Codex chat is bound?” |
| Check progress or results | Say “Check progress” for status, “Check the result” for the result summary, or “Show the full reply” for the original reply. You can specify a task ID. |
| Review a bound chat | Ask what you last discussed in the bound Codex chat. The bridge returns up to six completed replies, each with a short question excerpt and reply. |
| See recent tasks | Ask “List my tasks.” The list includes IDs, states, folders and UTC timestamps. Historical times that were never recorded appear as unknown. |
| Reopen an unsent first task | Say “Resume draft” with the task ID. The bridge keeps the draft text locally until it is accepted or dismissed. Click Send in only one window. Older drafts without saved text can be sent from the original window. |
| Abandon a draft or stop tracking | Give the task ID and say “Abandon this draft” or “Stop tracking.” Close any abandoned draft in the app. A task already sent to Codex can keep running. |
| Switch to another existing chat | Send the new Codex chat link and ask to bind it. |
| Remove the current binding | Say “Unbind.” Previously dispatched tasks remain available to check. |
| Switch to a new chat | Say “Start a new Codex chat for this task.” App mode opens an App draft. Ask for CLI mode to send immediately. |
| Resume after exiting | Use `/resume` to select the original Antigravity conversation. In the same folder, `agy --agent agydex -c` resumes the most recent conversation. To pick a specific one by ID, use `--conversation` followed by the ID. |

### Terminal and bridge tools

The `agydex` agent enables Antigravity's terminal with `commandExecutionPolicy: sandbox`, subject to Antigravity's own sandbox and permissions. Its built-in tool list includes file viewing and search. Gemini limits commands to read-only checks in the Antigravity workspace and authorized routine Git operations. It skips credentials, lockfiles, and links, and limits output. For targeted checks, the terminal can use optional `rg` for text and `rga` for formats supported by its installed adapters. Check availability with `rg --version` and `rga --version`. Short Office documents can also be read with an available read-only parser. [ripgrep-all](https://github.com/phiresky/ripgrep-all)

Gemini delegates source edits, code review, builds, tests, work in other folders, and lengthy reviews to Codex. Before writing to Git, it checks whether a Codex task is active in the same worktree. Pulls and merges must be fast-forward, and pushes require explicit user authorization for the destination branch. Force pushes, `reset --hard`, `clean`, and history rewrites are prohibited.

The bridge provides 14 MCP tools. `bind`, `unbind`, `submit`, `status`, `list_tasks`, `recent_replies`, `dismiss`, `resume_draft`, `steer`, `interrupt`, `approve`, and `watch` manage sessions and tasks. Two read-only tools work from the current workspace without a binding.

- `list_codex_models` shows the effective model settings and the configured provider's catalog. By default, available reasoning efforts and service tiers are lists of names. Use `detail: "full"` to get the description objects. Pagination is the same in both views.
- `list_codex_threads` shows recent unarchived sessions recorded in the local Codex index for this exact workspace, including sessions from `codex exec`. It can include sessions saved under other accounts and returns titles and links you can use with `bind`. The index can lag behind recent activity. If it is unavailable, the tool reports the error.

`dismiss`, `resume_draft`, `recent_replies`, `list_codex_models`, and `list_codex_threads` load on demand through Antigravity's local schema cache and `call_mcp_tool`. The other tools are loaded eagerly, and `watch` runs in the background. Rerun the installer for the same scope and restart Antigravity to pick up these settings.

### Local CLI and TUI

Run `npm link` in the bridge checkout to make `agydex` available on your PATH. Then open a terminal in your project and run `agydex` for the interactive interface, or `agydex sessions` and `agydex models` for direct queries. You can also run `node /path/to/antigravity-codex-bridge/tui.mjs` from your project, or `npm run tui -- --workspace <project>` from the bridge checkout.

The tool looks for `codex_bridge` in the workspace's `.agents/mcp_config.json` first, then in `~/.gemini/config/mcp_config.json`. Use `--scope project` or `--scope global` to select a specific configuration. The TUI header shows the source. You can also set `--workspace <directory>`, `--state-db <existing-file>`, `--codex <program>`, and `--default-mode app|cli`.

| Commands | What they do |
| --- | --- |
| `sessions`, `bind <thread-link-or-UUID>`, `unbind --yes`, `mode app\|cli` | Inspect and manage bindings. Add `--owner <code>` from `sessions` to distinguish conversations and `--session <name>` to select a named session. |
| `model <id> [--effort <level>]`, `model --clear` | Set or clear CLI model settings for an idle bound session. Supports `--owner` and `--session`. |
| `tasks`, `resume <task-id>`, `dismiss <task-id> --yes`, `replies <thread-id>` | Read saved task states and report paths, reopen the original App draft, stop tracking, or preview recent replies. Send a reopened draft in a single window. Codex may continue a dispatched task after tracking stops. |
| `threads`, `models`, `worktrees` | Browse Codex chats, inspect the model catalog, and check worktree occupancy and cleanup blockers. Use `threads --directory <path> --query <keyword>` to filter the current page for a linked worktree. `threads` and `models` accept `--cursor`. |
| `worktrees --prune [--yes]` | Preview stale Git worktree registrations in the current repository. Add `--yes` to prune. |

Add `--json` to the commands in the table for machine-readable output. The TUI starts on Home by default, with shortcuts for Bind, Sessions, Worktree, Settings, and Monitor at the top. Type `/` to open the command menu. `Tab` completes commands or moves between the input, shortcuts, list, and action buttons. In a business view, typing filters the loaded rows, and `Esc` clears the filter or returns Home. Click shortcuts and actions in terminals with mouse support. Type `/quit` or press `Ctrl+C` to exit. In standalone Git Bash on Windows, use `winpty node ...` if native Node does not detect a terminal.

At 96 columns or wider, business views open as a split workbench. Drag the divider to set the ratio, release to save it, or double-click to restore 55/45. Narrow terminals stack the list and overview. Sessions show the three latest tasks and their saved commands, exit codes, and file changes. Tasks show the report summary, export path, and saved tool records. Click the overview or focus it with `Tab` to scroll longer records.

Click **Bind** in the top bar or enter `/bind` to select a Codex chat, then choose an idle, unbound bridge session. Saved Antigravity chats that use the `agydex` agent in the current workspace or a linked worktree can bind their `default` session for the first time. With a Codex link or UUID, enter `/bind <link-or-UUID>` to go directly to the bridge session picker. To replace an existing binding, select it in **Sessions**, then click **Change binding** to browse chats or paste a link or UUID.

In **Sessions**, select a bound chat and choose **Switch model**. Pick a model and its default or a supported reasoning effort, or choose **Use Codex defaults** to clear both fields. In **Models**, select a model and choose **Apply to session**, then choose an idle session and an effort from that session's workspace catalog. A running task, a CLI writer, or a pending draft blocks changes. App mode keeps the saved settings for later CLI use. Rebinding to a different chat, starting a replacement chat, or unbinding clears them. The `bindings` entries in MCP `status` and `list_tasks` show the saved `cli_model` and `cli_effort`. A null value inherits Codex's setting.

Sessions lists bound chats by default. Use **Show unbound** at the bottom to view older slots. Choose **Settings → Interface & language → Automatic refresh interval**, then enter a duration such as `30s` or `2m`. The default is four seconds. The interval applies immediately to the idle Home, Sessions, Tasks, and first page of Codex chats, as well as the open binding picker. Use `/refresh` to recheck chat titles, Git worktree scope, and report export paths. Use the task and copy buttons for actions on the selected row.

The Sessions view and binding picker show whether the Antigravity chat is open. For unbound sessions, they show the latest completed task summary or the Antigravity chat title for context. To remove an old entry from the TUI, select it in **Sessions** and choose **Archive session**. Archiving preserves the binding, task history, and original chat. Use **Archived** to restore it. Archiving requires a confirmed closed Antigravity chat and a bridge session with no active task, draft, or reservation. Archived entries reappear when the TUI detects an open chat, unknown status, or active work.

Run `agydex monitor` or choose **Monitor** / `/monitor` inside the TUI to see live task activity across Antigravity chats and Codex sessions. Select a session to see its commands, plan, and latest result. Command previews show the underlying command when a shell wrapper can be recognized. The monitor reads SQLite and local CLI heartbeat files. App mode shows task state and elapsed time. **Pause animation** keeps live updates running. Run `agydex monitor --demo` or `/monitor demo` to simulate three concurrent sessions in memory. The demo can start without a bridge database.

Open `/theme` to preview the eight palettes alongside sample code, a diff, and the current logo. Press `Enter` to save or `Esc` to revert. New profiles start with Mist Blue and the pixel bridge. In `/settings`, choose a category, switch between English and Simplified Chinese, or add a local PNG, JPG, or BMP wallpaper. The terminal renders wallpaper at two vertical samples per cell, with brightness from 10% to 40%. Windows uses System.Drawing. On macOS or Linux, use ffmpeg, ImageMagick, or Python 3 with Pillow. **Terminal background** selects the transparent theme and generates a Windows Terminal profile snippet for the original image. Preferences live in `~/.config/agy-bridge/tui-settings.json` or the file set by `AGY_BRIDGE_TUI_CONFIG`.

The local manager leaves dispatch, live progress and approvals, steering, interruption, and watching to the original bridge. Binding changes are refused while the session or either Codex thread is busy.

On **Worktree**, choose **Prune stale records** to review the branches and missing paths before confirming. The action uses `git worktree prune` on the current repository and keeps existing directories and local branches. A registration with an active bridge task blocks pruning, as does a Git preview that includes entries outside the confirmed set.

In **Logo style → Custom logo**, use a UTF-8 `.txt` file or a local PNG, JPG, JPEG, or BMP. A transparent PNG preserves the cutout in the Home screen and the settings preview.

## Completion, files, and local data

- **Waiting and reporting.** While the Antigravity conversation is open, Gemini can wait for a reply in the background for up to an hour at a time. It checks the Codex reply against your request, follows up on gaps, and reports in the language you are using. It asks questions in that language and uses it for Codex task instructions unless you specify another. It can consult a document or a named result file when needed and follow up on routine work you already authorized. It will ask about scope changes, material decisions, or approvals in Codex App. If you exit Antigravity, resume the original conversation and say “Check the result.”
- **Images and files.** In either mode, `submit` accepts up to 10 PNG, JPEG, or WebP files in `image_paths` (10 MiB each) and up to 10 regular files without symlinks in `file_paths` (20 MiB each). Supply absolute local paths. The image entry takes precedence if a path appears in both lists. CLI sends images as native `localImage` inputs. App prompts Codex to open images with `view_image`, and both modes prompt Codex to read ordinary files as needed.
- **Attachment storage.** Path-based attachments inside the target workspace are read from their original locations, including when reopening a draft. External files are copied into `.agydex-attachments/<task-id>/` in the target workspace or new worktree. The bridge adds a local Git exclude rule when staging in a repository. Copies stay available while a task is pending or running. The bridge removes them after a confirmed dispatch failure or dismissal of an unsent draft, and prunes copies for terminal tasks without an active writer after 30 days at startup. An uncertain or already dispatched task keeps its copies until the bridge can confirm it has ended.
- **Configuration and records.** Global configuration lives in `~/.gemini/config` (`%USERPROFILE%\.gemini\config` on Windows). Workspace configuration lives in `.agents` under the project. Bindings, task state, and replies are stored in `.state/bridge.sqlite` under the bridge installation folder by default. On startup, the bridge clears local reply text from finished tasks last updated over 30 days ago. Task records and bindings are kept. The bridge starts with Antigravity. Each tool uses its own model service to process tasks.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `Agent Not Found` | From your working folder, run `agy agents` and `agy mcp list` and look for `agydex` and `codex_bridge`. Run the installer for the intended scope, then start a fresh Antigravity process from that folder. |
| PowerShell blocks `Install.ps1` from a ZIP | Use the Node install command for your scope, such as `node install.mjs --global`. You can also review the script and use `Unblock-File -LiteralPath .\Install.ps1` before rerunning the wrapper. |
| Codex CLI probes fail | Install or update the native Codex CLI using the official guide above. On Windows, verify `Get-Command codex.exe`. On macOS or Linux, use `command -v codex`. |
| Linux cannot open an App draft | In a graphical session, check `xdg-open` and the `codex://` association. Over SSH or on a headless host, ask for CLI mode or set `--default-mode cli`. If the opener timed out, check for the original draft before resending. |
| `thread/read: thread not loaded` | In App mode, open the bound chat in Codex App and retry. In CLI mode, bind a chat the local CLI can read or start a new chat. |
| Codex finished but Antigravity is quiet | Say “Check the result” in the original conversation. Send pending App drafts in Codex App. Approval requests appear in Antigravity in CLI mode and in Codex App in App mode. |

## License

antigravity-codex-bridge is released under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). See [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) for third-party notices.
