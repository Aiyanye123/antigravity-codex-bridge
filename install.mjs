import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { clearScreenDown, createInterface, cursorTo, emitKeypressEvents, moveCursor } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const script = fileURLToPath(import.meta.url);
const root = path.dirname(script);
const warningFlag = "--disable-warning=ExperimentalWarning";
const toolNames = [
  "bind",
  "unbind",
  "submit",
  "steer",
  "interrupt",
  "approve",
  "resume_draft",
  "dismiss",
  "list_tasks",
  "recent_replies",
  "list_codex_models",
  "list_codex_threads",
  "status",
  "watch",
];
const lazyTools = new Set(["dismiss", "resume_draft", "recent_replies", "list_codex_models", "list_codex_threads"]);
const windows = process.platform === "win32";
const usage = `Usage: node install.mjs [--global | --workspace <path>]
                        [--target antigravity|opencode|all]
                        [--state-directory <path>] [--default-mode <app|cli>]`;

function options(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      global: { type: "boolean" },
      target: { type: "string", default: "antigravity" },
      workspace: { type: "string" },
      "state-directory": { type: "string" },
      "default-mode": { type: "string" },
      help: { type: "boolean" },
    },
  });
  const { global, workspace, target, "state-directory": stateDirectory, "default-mode": mode, help } = values;
  if (!["antigravity", "opencode", "all"].includes(target))
    throw new Error("--target must be antigravity, opencode or all.");
  if (global && workspace !== undefined) throw new Error("--global cannot be combined with --workspace.");
  if (mode !== undefined && !["app", "cli"].includes(mode)) throw new Error("--default-mode must be app or cli.");
  if (workspace === "" || stateDirectory === "")
    throw new Error("Workspace and state directory paths must be nonempty.");
  return { global, workspace, target, stateDirectory, mode, help };
}

const modeNames = { app: "Codex App mode", cli: "Codex CLI mode" };

async function chooseWithKeys(input, output, initial, draw) {
  const keys = new PassThrough();
  emitKeypressEvents(keys);
  const wasRaw = Boolean(input.isRaw);
  let mode = initial;
  let cancel, onError;
  const clearOptions = () => {
    moveCursor(output, 0, -2);
    cursorTo(output, 0);
    clearScreenDown(output);
  };
  let drawn = false;
  input.setRawMode(true);
  try {
    output.write("\x1b[?25l");
    draw(mode);
    drawn = true;
    return await new Promise((resolve, reject) => {
      const finish = (choice) => {
        keys.removeAllListeners("keypress");
        resolve(choice);
      };
      cancel = () => finish();
      onError = reject;
      input.once("end", cancel);
      input.once("error", onError);
      process.once("SIGINT", cancel);
      keys.on("keypress", (_text, key) => {
        const { name, ctrl } = key;
        if (name === "escape" || (ctrl && name === "c")) return cancel();
        if (name === "return" || name === "enter") return finish(mode);
        let next = mode;
        if (name === "1") next = "app";
        else if (name === "2") next = "cli";
        else if (["up", "down", "k", "j", "tab"].includes(name)) next = mode === "app" ? "cli" : "app";
        if (next === mode) return;
        mode = next;
        clearOptions();
        draw(mode);
      });
      input.pipe(keys);
    });
  } finally {
    input.unpipe(keys);
    keys.removeAllListeners("keypress");
    keys.destroy();
    if (cancel) {
      input.off("end", cancel);
      input.off("error", onError);
      process.off("SIGINT", cancel);
    }
    input.pause();
    try {
      input.setRawMode(wasRaw);
    } finally {
      if (drawn) clearOptions();
      output.write("\x1b[?25h");
    }
  }
}

async function chooseWithLines(input, output, initial) {
  const lines = createInterface({ input, terminal: false });
  const cancel = () => lines.close();
  process.once("SIGINT", cancel);
  try {
    for await (const line of lines) {
      const choice = line.trim();
      if (choice === "") return initial;
      if (choice === "1") return "app";
      if (choice === "2") return "cli";
      if (choice === "\x1b" || choice === "\x03") return;
      output.write("Enter 1 or 2, then press Enter.\n");
    }
  } finally {
    process.off("SIGINT", cancel);
    lines.close();
  }
}

async function chooseDefaultMode(current, host) {
  const input = process.stdin;
  const output = process.stdout;
  const initial = current ?? "app";
  const raw = typeof input.setRawMode === "function";
  const color = raw && !Object.hasOwn(process.env, "NO_COLOR") && output.hasColors?.();
  const draw = (selected) => {
    const rows = Object.entries(modeNames).map(([mode, label], index) => {
      const active = mode === selected;
      const row = `${active ? ">" : " "} ${index + 1}. ${label}${mode === current ? " (current)" : ""}`;
      return active && color ? `\x1b[7m${row}\x1b[0m` : row;
    });
    output.write(rows.join("\n") + "\n");
  };
  output.write(
    "Choose the default Codex mode.\n" +
      "App opens drafts for new chats and queues turns in existing chats.\n" +
      `CLI runs codex app-server with approvals in ${host}.\n`,
  );
  let mode;
  if (raw) {
    output.write("Use ↑/↓ or 1/2, then Enter. Esc cancels.\n");
    mode = await chooseWithKeys(input, output, initial, draw);
  } else {
    draw(initial);
    output.write("Enter 1 or 2, or press Enter to keep the selection. Ctrl+C cancels.\n");
    mode = await chooseWithLines(input, output, initial);
  }
  if (!mode) throw new Error("Installation cancelled.");
  output.write(`Selected default mode: ${modeNames[mode]}.\n`);
  return mode;
}

function readText(file) {
  try {
    const info = lstatSync(file);
    if (!info.isFile()) throw new Error(`Expected a regular file at ${file}.`);
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(file, previous) {
  if (previous === undefined) return {};
  let value;
  try {
    value = JSON.parse(previous.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`Invalid JSON in ${file}.`);
  }
  if (!object(value)) throw new Error(`Expected a JSON object in ${file}.`);
  return value;
}

function fingerprint(text) {
  return createHash("sha512")
    .update(text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n"), "utf8")
    .digest("hex");
}

function samePath(first, second) {
  if (!path.isAbsolute(first)) return false;
  if (path.resolve(first) === path.resolve(second)) return true;
  try {
    return realpathSync.native(first) === realpathSync.native(second);
  } catch {
    return false;
  }
}

function findApplication(name) {
  const executable = windows ? `${name}.exe` : name;
  let shim = false;
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    const entry = windows ? directory.replace(/^"(.*)"$/, "$1") : directory;
    if (!entry || !path.isAbsolute(entry)) continue;
    const file = path.join(entry, executable);
    try {
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
        accessSync(file, constants.X_OK);
        return file;
      }
      if (windows && !shim) {
        shim = [".cmd", ".bat"].some((ext) =>
          statSync(path.join(entry, name + ext), { throwIfNoEntry: false })?.isFile(),
        );
      }
    } catch {
      continue;
    }
  }
  if (shim)
    throw new Error(
      `Only a .cmd/.bat shim for ${name} was found on PATH. Install the native ${executable} and check PATH.`,
    );
  throw new Error(`Cannot find ${executable} on PATH. Install it and check PATH.`);
}

function probe(command, args) {
  return spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
}

function agentPathKey(file) {
  const resolved = path.resolve(file);
  return fingerprint(windows ? resolved.toUpperCase() : resolved);
}

function planAgent(configRoot, stateRoot, previousStateRoot, source = "src/agent.md") {
  const flat = path.join(configRoot, "agents/agydex.md");
  const flatFile = readText(flat);
  const file = flatFile === undefined && source === "src/agent.md" ? path.join(configRoot, "agents/agydex/agent.md") : flat;
  const previous = file === flat ? flatFile : readText(file);
  const text = readText(path.join(root, source));
  if (text === undefined) throw new Error(`Bridge file missing: ${source}`);
  const hash = fingerprint(text);
  const targetKey = agentPathKey(file);
  const receiptPath = (directory) => path.join(directory, "managed-agents", `${targetKey}.sha512`);
  const receipt = receiptPath(stateRoot);
  const receiptText = readText(receipt);
  const receiptHash = receiptText?.trim();
  const installedHash = previous === undefined ? null : fingerprint(previous);
  if (installedHash && installedHash !== hash && installedHash !== receiptHash) {
    const prior =
      previousStateRoot && previousStateRoot !== stateRoot ? readText(receiptPath(previousStateRoot))?.trim() : null;
    if (installedHash !== prior) {
      throw new Error(
        `Custom coordinator preserved at ${file}. Restore its managed version or merge it with ${source} before retrying.`,
      );
    }
  }
  return [
    ...(installedHash !== hash ? [{ file, text, previous }] : []),
    ...(receiptHash !== hash ? [{ file: receipt, text: hash, previous: receiptText }] : []),
  ];
}

function isManagedServer(entry, server) {
  if (
    !object(entry) ||
    typeof entry.command !== "string" ||
    !Array.isArray(entry.args) ||
    entry.args.some((arg) => typeof arg !== "string")
  )
    return false;
  const name = path.basename(entry.command);
  return (
    (entry.command === process.execPath ||
      (windows ? /^node(?:\.exe)?$/i.test(name) : ["node", "nodejs"].includes(name))) &&
    (entry.args.length === 5 ||
      (entry.args.length === 6 && ["app", "cli", "desktop", "direct"].includes(entry.args[5]))) &&
    entry.args[0] === warningFlag &&
    samePath(entry.args[1], server) &&
    !["url", "serverUrl", "httpUrl"].some((key) => Object.hasOwn(entry, key)) &&
    (!Object.hasOwn(entry, "type") || entry.type === "stdio")
  );
}

function stateRootFrom(entry) {
  const file = entry?.args[3];
  return file && path.isAbsolute(file) && path.basename(file) === "bridge.sqlite"
    ? path.dirname(path.resolve(file))
    : null;
}

function readAntigravity(configRoot, server, stateDirectory) {
  const mcpPath = path.join(configRoot, "mcp_config.json");
  const previousConfig = readText(mcpPath);
  const config = readJson(mcpPath, previousConfig);
  if (!Object.hasOwn(config, "mcpServers")) config.mcpServers = {};
  if (!object(config.mcpServers)) throw new Error(`Expected an mcpServers object in ${mcpPath}.`);
  const entry = config.mcpServers.codex_bridge;
  if (Object.hasOwn(config.mcpServers, "codex_bridge") && !isManagedServer(entry, server)) {
    throw new Error(
      `Conflicting codex_bridge preserved in ${mcpPath}. Its launch command does not match this bridge installation.`,
    );
  }
  const previousStateRoot = stateRootFrom(entry);
  if (entry && stateDirectory === undefined && !previousStateRoot)
    throw new Error(`Cannot determine the existing bridge state directory in ${mcpPath}. Specify --state-directory.`);
  return { configRoot, mcpPath, previousConfig, config, entry, previousStateRoot };
}

function planAntigravity({ config, entry, mcpPath, previousConfig }, { node, bridge, stateDb, codex, defaultMode }, project) {
  const args = [warningFlag, bridge, project, stateDb, codex];
  if (defaultMode === "cli") args.push(defaultMode);
  const tools = Object.fromEntries(
    toolNames.map((name) => [
      name,
      {
        ...(!lazyTools.has(name) && { eager: true }),
        ...(name === "watch" && { background: "always" }),
      },
    ]),
  );
  const desired = { ...entry, command: node, args, timeoutSeconds: 3700, tools };
  if (isDeepStrictEqual(entry, desired)) return [];
  config.mcpServers.codex_bridge = desired;
  return [{ file: mcpPath, text: JSON.stringify(config, null, 2) + "\n", previous: previousConfig }];
}

// Stage all files before publishing any. Each rename is atomic; on an ordinary
// error restore previous contents, never overwriting an intervening user edit.
function applyWrites(writes) {
  const staged = new Set();
  const committed = [];
  const stage = (file, text, mode) => {
    const temp = path.join(path.dirname(file), `.agydex-${randomUUID()}.tmp`);
    const fd = openSync(temp, "wx", mode);
    staged.add(temp);
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return temp;
  };
  const check = (file, expected) => {
    if (readText(file) !== expected) throw new Error(`File changed during installation: ${file}`);
  };
  try {
    for (const item of writes) {
      const { file, text, previous } = item;
      mkdirSync(path.dirname(file), { recursive: true });
      check(file, previous);
      if (previous !== undefined) accessSync(file, constants.W_OK);
      item.mode = previous === undefined ? 0o600 : lstatSync(file).mode & 0o777;
      item.temp = stage(file, text, item.mode);
    }
    for (const item of writes) {
      check(item.file, item.previous);
      renameSync(item.temp, item.file);
      staged.delete(item.temp);
      committed.push(item);
    }
  } catch (error) {
    const failed = [];
    for (const { file, previous, text, mode } of committed.reverse()) {
      try {
        check(file, text);
        if (previous === undefined) unlinkSync(file);
        else {
          const temp = stage(file, previous, mode);
          renameSync(temp, file);
          staged.delete(temp);
        }
      } catch {
        failed.push(file);
      }
    }
    if (failed.length) throw new Error(`${error.message} Rollback incomplete; check: ${failed.join(", ")}`);
    throw error;
  } finally {
    for (const file of staged) {
      try {
        unlinkSync(file);
      } catch {
        process.stderr.write(`Could not remove installer temporary file: ${file}\n`);
      }
    }
  }
}

async function install(argv) {
  const { global, workspace, target, stateDirectory, mode: requestedMode, help } = options(argv);
  if (help) {
    process.stdout.write(usage + "\n");
    return;
  }
  try {
    await import("node:sqlite");
  } catch {
    throw new Error("Use Node.js 22.13+ or 24 LTS with node:sqlite support.");
  }

  const node = process.execPath;
  const project = global ? "." : path.resolve(workspace ?? process.cwd());
  if (!global && !statSync(project, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`Workspace must be a directory: ${project}`);
  const configRoot = global ? path.join(homedir(), ".gemini/config") : path.join(project, ".agents");
  const server = path.join(root, "mcp.cjs");
  if (!statSync(server, { throwIfNoEntry: false })?.isFile()) throw new Error(`Bridge file missing: ${server}`);
  const agy = target !== "opencode" && readAntigravity(configRoot, server, stateDirectory);
  const opencode = target !== "antigravity" && (await import("./src/opencode-install.mjs")).readOpenCode({
    root, project: global ? undefined : project, readText, samePath,
  });
  if (stateDirectory === undefined && agy?.previousStateRoot && opencode?.previousStateRoot &&
      !samePath(agy.previousStateRoot, opencode.previousStateRoot)) {
    throw new Error("Existing hosts use different bridge databases. Choose one with --state-directory.");
  }
  const stateRoot = stateDirectory !== undefined
    ? path.resolve(stateDirectory)
    : agy?.previousStateRoot ?? opencode?.previousStateRoot ?? path.join(root, ".state");

  if (agy && probe(findApplication("agy"), ["--version"]).status !== 0)
    throw new Error("Antigravity version check failed: agy --version.");
  if (opencode) {
    const version = probe(findApplication("opencode"), ["--version"]);
    if (version.status !== 0 || !/\bv?2\.\d+\.\d+\b/i.test(`${version.stdout}\n${version.stderr}`))
      throw new Error("OpenCode v2 is required. Check opencode --version.");
  }
  const codex = findApplication("codex");
  const queue = probe(codex, ["queue", "--help"]);
  const queueHelp = `${queue.stdout}\n${queue.stderr}`;
  if (
    queue.status !== 0 ||
    !/(?:^|\s)--thread(?=\s|=|$)/.test(queueHelp) ||
    !/(?:^|\s)--message(?=\s|=|$)/.test(queueHelp)
  ) {
    throw new Error("Update Codex CLI: codex queue --help must support --thread and --message.");
  }
  if (probe(codex, ["app-server", "--help"]).status !== 0)
    throw new Error("Update Codex CLI: codex app-server --help failed.");

  const stateDirectoryInfo = statSync(stateRoot, { throwIfNoEntry: false });
  if (stateDirectoryInfo && !stateDirectoryInfo.isDirectory())
    throw new Error(`State directory must be a directory: ${stateRoot}`);
  const planAgents = () => [
    ...(agy ? planAgent(agy.configRoot, stateRoot, agy.previousStateRoot) : []),
    ...(opencode ? planAgent(opencode.configRoot, stateRoot, opencode.previousStateRoot, "src/agent.opencode.md") : []),
  ];
  let agentWrites = planAgents();
  let mode = requestedMode ?? "app";
  const host = agy ? (opencode ? "Antigravity and OpenCode" : "Antigravity") : "OpenCode";
  if (requestedMode === undefined && process.stdin.isTTY && process.stdout.isTTY) {
    const existing = agy?.entry?.args[5] ?? opencode?.defaultMode;
    mode = await chooseDefaultMode(existing === "cli" ? "cli" : undefined, host);
    agentWrites = planAgents();
  }

  // Check both targets before changing either one, including after any interactive prompt.
  if ((agy && readText(agy.mcpPath) !== agy.previousConfig) || (opencode && opencode.changed()))
    throw new Error("Configuration changed during installation. Rerun the installer.");
  const launch = { node, bridge: server, stateDb: path.join(stateRoot, "bridge.sqlite"), codex, defaultMode: mode };
  const writes = [
    ...(agy ? planAntigravity(agy, launch, project) : []),
    ...(opencode ? opencode.plan(launch) : []),
    ...agentWrites,
  ];
  applyWrites(writes);

  process.stdout.write(
    `Configured ${host} ${global ? "for this user" : `in ${project}`} with Codex ${mode === "cli" ? "CLI" : "App"} mode by default.\n`,
  );
  if (agy) process.stdout.write("Start Antigravity in your working directory: agy --agent agydex\n");
  if (opencode) process.stdout.write("Start opencode in your working directory and select the agydex agent.\n");
  process.stdout.write(`Bridge state directory: ${stateRoot}\n`);
}

if (process.argv[1] && samePath(path.resolve(process.argv[1]), script)) {
  install(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`AGY Codex Bridge: ${error.message}\n`);
    process.exitCode = 1;
  });
}
