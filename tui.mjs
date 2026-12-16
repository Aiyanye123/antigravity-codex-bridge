#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import core from "./core.cjs";
import { rowDetails, rowTitle } from "./src/tui-display.mjs";
import { openTuiService } from "./src/tui-service.mjs";
import { cleanLine } from "./src/tui-terminal.mjs";
import { runTui } from "./src/tui-ui.mjs";
import { settingsPath } from "./src/tui-settings.mjs";

const usage = `用法
  agydex [选项]                        打开交互界面
  agydex [选项] <命令> [参数]          直接查看或管理

命令
  sessions                            列出桥接会话和近期任务
  bind <Codex 链接或 UUID>             绑定或改绑
  unbind --yes                        解绑
  mode <app|cli>                      切换已绑定会话的执行模式
  model <模型 ID> [--effort <强度>]    为已绑定的空闲会话保存 CLI 模型
  model --clear                       清除 CLI 模型和强度，跟随 Codex 默认
  tasks                               列出近期任务
  resume <任务 ID>                    重开待发 App 草稿
  dismiss <任务 ID> --yes              放弃草稿或停止跟踪
  replies <Codex 链接或 UUID>          列出近期简短回复
  threads [--directory <目录>]        浏览 Codex 会话
  models                              查看 Codex 模型目录
  worktrees                           检查 Git 工作树
  worktrees --prune [--yes]           预览失效工作树登记，加 --yes 清理
  monitor [--demo]                    打开终端实时监控或演示回放

选项
  --workspace <目录>                  工作区，默认为当前目录
  --scope <project|global>            选择项目或全局 MCP 配置
  --state-db <文件>                    指定已有桥接数据库
  --codex <程序>                      覆盖 Codex 程序
  --default-mode <app|cli>             覆盖新绑定的默认模式
  --owner <短码或完整 ID>              选择 Antigravity 或 OpenCode 对话（保留 opencode: 前缀）
  --session <名称>                    选择桥接会话，默认为 default
  --limit <数量>                      用于 tasks、threads、models、replies
  --cursor <游标>                      用于 threads、models
  --query <关键词>                     筛选 threads 当前页中的标题和 ID
  --json                              输出机器可读 JSON
  -h, --help                          查看帮助`;

const optionTypes = {
  workspace: { type: "string" },
  scope: { type: "string" },
  "state-db": { type: "string" },
  codex: { type: "string" },
  "default-mode": { type: "string" },
  owner: { type: "string" },
  session: { type: "string" },
  limit: { type: "string" },
  cursor: { type: "string" },
  directory: { type: "string" },
  query: { type: "string" },
  effort: { type: "string" },
  clear: { type: "boolean" },
  prune: { type: "boolean" },
  demo: { type: "boolean" },
  json: { type: "boolean" },
  yes: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};
const commandOptions = {
  sessions: [],
  bind: ["owner", "session"],
  unbind: ["owner", "session", "yes"],
  mode: ["owner", "session"],
  model: ["owner", "session", "effort", "clear"],
  tasks: ["limit"],
  resume: [],
  dismiss: ["yes"],
  replies: ["limit"],
  threads: ["directory", "cursor", "limit", "query"],
  models: ["cursor", "limit"],
  worktrees: ["prune", "yes"],
  monitor: ["demo"],
};
const globalOptions = ["workspace", "scope", "state-db", "codex", "default-mode", "json", "help"];
const requiresValue = new Set(["bind", "mode", "resume", "dismiss", "replies"]);

function programPath(value, cwd) {
  return /[\\/]/.test(value) ? resolve(cwd, value) : value;
}

async function installedConfig(file, scope, workspace) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let entry;
  try {
    entry = JSON.parse(raw.replace(/^\uFEFF/, "")).mcpServers?.codex_bridge;
  } catch (error) {
    throw new Error(`无法解析 MCP 配置 ${file}。`, { cause: error });
  }
  if (!entry) return null;
  const args = entry.args;
  const start = Array.isArray(args)
    ? args.findIndex((arg) => typeof arg === "string" && basename(arg) === "mcp.cjs")
    : -1;
  if (start < 0 || (entry.cwd !== undefined && typeof entry.cwd !== "string")) {
    throw new Error(`无法识别 ${file} 中的 codex_bridge 启动参数。`);
  }
  const [directory, stateDb, codex, mode = "app", ...extra] = args.slice(start + 1);
  if (
    extra.length ||
    ![directory, stateDb, codex].every((arg) => typeof arg === "string" && arg) ||
    !["app", "cli", "desktop", "direct"].includes(mode)
  ) {
    throw new Error(`无法识别 ${file} 中的 codex_bridge 启动参数。`);
  }
  const cwd = resolve(workspace, entry.cwd ?? ".");
  return {
    scope,
    workspace: scope === "global" && directory === "." ? workspace : resolve(cwd, directory),
    stateDb: resolve(cwd, stateDb),
    codex: programPath(codex, cwd),
    defaultMode: { desktop: "app", direct: "cli" }[mode] ?? mode,
  };
}

export async function discoverConfig(values, { cwd = process.cwd(), home = homedir() } = {}) {
  const scope = values.scope;
  const defaultMode = values["default-mode"];
  if (scope !== undefined && !["project", "global"].includes(scope))
    throw new Error("--scope 只能是 project 或 global。");
  if (defaultMode !== undefined && !["app", "cli"].includes(defaultMode))
    throw new Error("--default-mode 只能是 app 或 cli。");
  if (["workspace", "state-db", "codex"].some((name) => values[name] === ""))
    throw new Error("工作区、数据库和 Codex 程序参数不能为空。");
  const workspace = core.workspacePath(resolve(cwd, values.workspace ?? "."));
  const withOverrides = (config = {}) => ({
    workspace: config.workspace ?? workspace,
    stateDb: values["state-db"] ? resolve(cwd, values["state-db"]) : config.stateDb,
    codex: values.codex ? programPath(values.codex, cwd) : (config.codex ?? "codex"),
    defaultMode: defaultMode ?? config.defaultMode ?? "app",
  });
  let installed;
  if (scope || !values["state-db"] || !values.codex) {
    if (scope !== "global") {
      installed = await installedConfig(resolve(workspace, ".agents/mcp_config.json"), "project", workspace);
    }
    if (!installed && scope !== "project") {
      installed = await installedConfig(resolve(home, ".gemini/config/mcp_config.json"), "global", workspace);
    }
    if (scope && !installed) throw new Error(`所选 ${scope} 配置中找不到 codex_bridge。`);
  }
  const config = withOverrides(installed || undefined);
  if (!config.stateDb) throw new Error("找不到 codex_bridge 配置。请检查安装，或指定 --state-db。");
  const info = await stat(config.stateDb).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info?.isFile()) throw new Error(`找不到桥接数据库 ${config.stateDb}`);
  return {
    ...config,
    workspace: core.workspacePath(config.workspace),
    scope: scope ?? (values["state-db"] ? "explicit" : (installed?.scope ?? "explicit")),
  };
}

function listOptions(values, fallback, max) {
  const limit = values.limit === undefined ? fallback : Number(values.limit);
  if (values.limit !== undefined && (!/^\d+$/u.test(values.limit) || limit < 1 || limit > max)) {
    throw new Error(`--limit 必须是 1 到 ${max} 的整数。`);
  }
  return { limit, cursor: values.cursor };
}

function formatResult(command, result) {
  if (result.prune_records) {
    return [
      result.message,
      ...result.prune_records.map((record) => `${record.branch ?? "分离 HEAD"}  ·  ${record.path}`),
    ].join("\n");
  }
  if (result.message) return [result.message, result.note, result.draft_spec_file].filter(Boolean).join("\n");
  if (command === "replies") {
    return (
      result.replies.map((reply) => [reply.user, reply.reply].filter(Boolean).join("\n")).join("\n\n") ||
      "没有近期回复。"
    );
  }
  const rows = result[command];
  const heading =
    command === "threads"
      ? result.workspace
      : command === "models"
        ? `模型提供方 ${result.configured.model_provider ?? "默认"}`
        : null;
  return [
    heading,
    ...rows.map((row) => [rowTitle(command, row), ...rowDetails(command, row).map((line) => "  " + line)].join("\n")),
    !rows.length && "没有记录。",
    result.next_cursor && `下一页 --cursor ${result.next_cursor}`,
    result.worktrees_note,
  ]
    .filter(Boolean)
    .join("\n");
}

async function runMonitor(values, { cwd, home, stdout, openService }) {
  if (values.json) throw new Error("monitor 不支持 --json。");
  let config;
  let service;
  const getConfig = async () => (config ??= await discoverConfig(values, { cwd, home }));
  const initial = values.demo
    ? { workspace: resolve(cwd, values.workspace ?? "."), defaultMode: "app" }
    : await getConfig();
  try {
    await runTui(undefined, initial, {
      output: stdout,
      settingsFile: settingsPath(home),
      startupView: "monitor",
      monitorDemo: values.demo,
      getMonitorConfig: getConfig,
      async connect() {
        const config = await getConfig();
        service ??= openService(config);
        return { config, service };
      },
    });
  } finally {
    await service?.close();
  }
}

export async function runCli(
  args,
  { cwd = process.cwd(), home = homedir(), stdout = process.stdout, openService = openTuiService } = {},
) {
  const { values, positionals } = parseArgs({ args, options: optionTypes, allowPositionals: true });
  if (values.help) {
    stdout.write(usage + "\n");
    return;
  }
  const [command, value, ...rest] = positionals;
  if (command && !Object.hasOwn(commandOptions, command))
    throw new Error(`未知命令 ${command}。请运行 agydex --help。`);
  const needsValue = command === "model" ? !values.clear : requiresValue.has(command);
  if (rest.length || needsValue !== Boolean(value)) throw new Error("命令参数无效。请运行 agydex --help。");
  for (const option of Object.keys(values)) {
    if (!globalOptions.includes(option) && !commandOptions[command]?.includes(option)) {
      throw new Error(`当前命令不接受 --${option}。`);
    }
  }
  if (!command && values.json) throw new Error("--json 需要指定子命令。");
  if (values.clear && values.effort !== undefined) throw new Error("--clear 不能与 --effort 一起使用。");
  if (command === "worktrees" && values.yes && !values.prune)
    throw new Error("worktrees 的 --yes 需要与 --prune 一起使用。");
  if (["dismiss", "unbind"].includes(command) && !values.yes) {
    throw new Error(
      command === "dismiss"
        ? "已派出的任务可能仍在 Codex 中运行。确认停止跟踪时请加 --yes。"
        : "确认解绑时请加 --yes。",
    );
  }
  const session = values.session ?? core.defaultSession;
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/u.test(session))
    throw new Error("会话名须为 1–40 位小写字母、数字、下划线或连字符，并以字母或数字开头。");
  if (values.owner !== undefined && !values.owner.trim()) throw new Error("--owner 不能为空。");
  if (command === "monitor") return runMonitor(values, { cwd, home, stdout, openService });
  const config = await discoverConfig(values, { cwd, home });
  const readOnly =
    ["sessions", "tasks", "threads", "models", "worktrees", "replies"].includes(command) &&
    !(command === "worktrees" && values.prune && values.yes);
  const service = openService(config, { readOnly });
  try {
    if (!command) {
      await runTui(service, config, { output: stdout, settingsFile: settingsPath(home) });
      return;
    }
    let result;
    switch (command) {
      case "sessions":
        result = { sessions: await service.sessions() };
        break;
      case "tasks":
        result = { tasks: await service.tasks(listOptions(values, 25, 100).limit) };
        break;
      case "threads":
        result = await service.threads({
          ...listOptions(values, 20, 30),
          query: values.query,
          directory: values.directory ? resolve(cwd, values.directory) : undefined,
        });
        break;
      case "models":
        result = await service.models(listOptions(values, 30, 100));
        break;
      case "worktrees": {
        if (!values.prune) {
          result = await service.worktrees();
          break;
        }
        const plan = await service.worktreePrunePlan();
        const records = values.yes && plan.records.length ? await service.pruneWorktrees(plan) : plan.records;
        const message = !records.length
          ? "没有可清理的失效工作树记录。"
          : values.yes
            ? `已清理 ${records.length} 条失效工作树记录。`
            : "仅清除 Git 失效登记。现有目录和分支会保留。确认后加 --yes 执行。";
        result = { prune_records: records.map(({ branch, path }) => ({ branch, path })), message };
        break;
      }
      case "replies":
        result = await service.replies(value, listOptions(values, 3, 6).limit);
        break;
      case "resume":
        result = await service.resume(value);
        break;
      case "dismiss":
        result = await service.dismiss(value);
        break;
      case "bind":
      case "unbind":
      case "model":
      case "mode": {
        const slot = await service.selectSlot(values.owner?.trim(), session, { allowNew: command === "bind" });
        const setting = command === "model" ? { model: value, effort: values.effort } : value;
        result = await service.changeBinding(slot, command, setting);
        break;
      }
    }
    const output = values.json
      ? JSON.stringify(result, null, 2)
      : formatResult(command, result).split("\n").map(cleanLine).join("\n");
    stdout.write(output + "\n");
  } finally {
    await service.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    await runCli(args);
  } catch (error) {
    const message =
      error.errcode === 5 || error.errcode === 6
        ? "桥接数据库正在处理其他请求，请刷新后重试。"
        : cleanLine(error.message);
    process.stderr.write((args.includes("--json") ? JSON.stringify({ error: message }) : message) + "\n");
    process.exitCode = 1;
  }
}
