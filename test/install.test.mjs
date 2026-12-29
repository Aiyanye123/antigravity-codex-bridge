import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const tempRoot = realpathSync.native(tmpdir());
const isWindows = process.platform === "win32";
const warning = "--disable-warning=ExperimentalWarning";
const pwsh =
  isWindows &&
  execFileSync("pwsh", ["-NoProfile", "-Command", "[Console]::Write((Get-Process -Id $PID).Path)"], {
    encoding: "utf8",
  });
let scratch, bridge, invocation, bin, env, sourceAgent, codex, queueProbe, serverProbe, mockTty;

const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));
const sha512 = (value) => createHash("sha512").update(value, "utf8").digest("hex");
const eagerTools = ["bind", "unbind", "submit", "status", "list_tasks", "steer", "interrupt", "approve", "watch"];
const lazyTools = ["dismiss", "resume_draft", "recent_replies", "list_codex_models", "list_codex_threads"];
const tools = [...eagerTools, ...lazyTools].sort();
const validQueue = 'console.log("--thread <id> --message <text>");';
const validServer = 'console.log("--listen <url>");';

before(() => {
  scratch = mkdtempSync(path.join(tempRoot, "agy-install-test-"));
  bridge = path.join(scratch, "bridge ' 中文 & files");
  invocation = path.join(scratch, "invocation");
  bin = path.join(scratch, "native-bin");
  sourceAgent = path.join(bridge, "src", "agent.md");
  for (const directory of [path.dirname(sourceAgent), invocation, bin]) mkdirSync(directory, { recursive: true });
  copyFileSync(path.join(repo, "src", "agent.md"), sourceAgent);
  mkdirSync(path.join(bridge, "src/opencode-plugin"));
  for (const file of [
    "install.mjs",
    "Install.ps1",
    "mcp.cjs",
    "core.cjs",
    "src/opencode-install.mjs",
    "src/agent.local.md",
    "src/agent.opencode.md",
    "src/opencode-plugin/server.ts",
  ]) {
    copyFileSync(path.join(repo, file), path.join(bridge, file));
  }
  codex = path.join(bin, isWindows ? "codex.exe" : "codex");
  queueProbe = path.join(invocation, "queue");
  serverProbe = path.join(invocation, "app-server");
  if (isWindows) {
    copyFileSync(process.execPath, codex);
    linkSync(codex, path.join(bin, "agy.exe"));
    linkSync(codex, path.join(bin, "node.exe"));
    writeFileSync(queueProbe, validQueue);
    writeFileSync(serverProbe, validServer);
  } else {
    writeFileSync(path.join(bin, "agy"), "#!/bin/sh\nprintf '1.5.17\\n'\n", { mode: 0o700 });
    writeFileSync(
      codex,
      "#!/bin/sh\ncase \"$1\" in\nqueue) printf '%s\\n' '--thread --message';;\napp-server) printf '%s\\n' '--listen';;\n*) exit 1;;\nesac\n",
      { mode: 0o700 },
    );
  }
  const profile = path.join(scratch, "test-profile");
  env = {
    ...process.env,
    USERPROFILE: profile,
    HOME: profile,
    PATH: [bin, ...(isWindows ? [path.dirname(pwsh)] : [])].join(path.delimiter),
  };
  mockTty = pathToFileURL(path.join(scratch, "mock-tty.mjs")).href;
  writeFileSync(
    fileURLToPath(mockTty),
    `
    import assert from "node:assert/strict";
    import cp from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import path from "node:path";
    import { PassThrough } from "node:stream";
    delete process.env.NODE_OPTIONS;
    const spawn = cp.spawnSync;
    cp.spawnSync = (file, ...args) => {
      if (path.basename(file, ".exe") === "opencode")
        return { status: 0, stdout: "opencode v2.5.1", stderr: "" };
      return spawn(file, ...args);
    };
    syncBuiltinESMExports();
    const input = new PassThrough();
    input.isTTY = true;
    if (process.env.AGY_TEST_LINE_INPUT !== "true") {
      input.isRaw = false;
      input.setRawMode = value => { input.isRaw = value; };
    }
    Object.defineProperty(process, "stdin", { value: input });
    process.stdout.isTTY = true;
    process.stdout.hasColors = () => true;
    const answers = [JSON.parse(process.env.AGY_TEST_KEYS)].flat();
    input.on("resume", () => setImmediate(() => {
      if (process.env.AGY_CHANGE_FILE) writeFileSync(process.env.AGY_CHANGE_FILE, "{}");
      input.write(answers.shift());
    }));
    process.once("exit", () => {
      assert.ok(!input.isRaw, "raw mode must be restored");
      for (const event of ["data", "end", "error", "keypress"]) assert.equal(input.listenerCount(event), 0, event);
      assert.equal(process.listenerCount("SIGINT"), 0);
    });
  `,
  );
});

after(() => {
  if (!scratch) return;
  assert.equal(path.dirname(realpathSync.native(scratch)), tempRoot);
  assert.ok(path.basename(scratch).startsWith("agy-install-test-"));
  if (isWindows) {
    execFileSync(
      pwsh,
      [
        "-NoProfile",
        "-Command",
        "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:BRIDGE_TEST_DIR,'OnlyErrorDialogs','SendToRecycleBin')",
      ],
      { env: { ...process.env, BRIDGE_TEST_DIR: scratch } },
    );
  } else {
    // Keep the fixture together for recycling on the host.
    process.stdout.write(`Installer fixture directory: ${scratch}\n`);
  }
});

function install(args, { wrapper = false, cwd = invocation, testEnv = env, error, keys, lineInput = false } = {}) {
  const command = wrapper ? pwsh : process.execPath;
  const prefix = wrapper ? ["-NoProfile", "-File", path.join(bridge, "Install.ps1")] : [warning];
  if (keys !== undefined) {
    if (!wrapper) prefix.push("--import", mockTty);
    testEnv = {
      ...testEnv,
      ...(wrapper && { NODE_OPTIONS: "--import=" + mockTty }),
      AGY_TEST_KEYS: JSON.stringify(keys),
      AGY_TEST_LINE_INPUT: String(lineInput),
      NO_COLOR: "1",
    };
  }
  if (!wrapper) prefix.push(path.join(bridge, "install.mjs"));
  const result = spawnSync(command, [...prefix, ...args], { encoding: "utf8", cwd, env: testEnv, timeout: 20000 });
  assert.ifError(result.error);
  if (error) {
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, error);
  } else {
    assert.equal(result.status, 0, result.stderr);
  }
  return result.stdout;
}

function workspace(name) {
  const dir = path.join(scratch, name);
  mkdirSync(dir);
  return dir;
}

function files(configRoot) {
  return {
    agent: path.join(configRoot, "agents/agydex/agent.md"),
    helper: path.join(configRoot, "agents/agydex-local/agent.md"),
    mcp: path.join(configRoot, "mcp_config.json"),
  };
}

function modeInstallArgs(dir) {
  return ["--workspace", dir, "--state-directory", path.join(scratch, "mode-test-state"), "--target", "antigravity"];
}

test("host keys reject empty selection, move focus and run the mode prompt second", () => {
  const dir = workspace("host-keys");
  const args = ["--workspace", dir, "--state-directory", dir + "-state"];
  const output = install(args, { keys: [" \r\x1b[Bjk\t\x1b[A 21\r", "2\r"] });
  assert.ok(output.includes("> 1. [x] Antigravity\n  2. [ ] OpenCode"));
  assert.match(output, /Select at least one host/);
  assert.ok(output.includes("> 2. [x] OpenCode"));
  assert.match(output, /Selected hosts: Antigravity\.\s+Choose the default Codex mode/);
  assert.equal(json(files(path.join(dir, ".agents")).mcp).mcpServers.codex_bridge.args[5], "cli");
  assert.equal(existsSync(path.join(dir, ".opencode")), false);
});

test("host defaults prefer current configurations and line input selects one or both hosts", () => {
  const extra = workspace("opencode-bin");
  writeFileSync(path.join(extra, isWindows ? "opencode.exe" : "opencode"), "", { mode: 0o700 });
  const testEnv = { ...env, PATH: [extra, env.PATH].join(path.delimiter) };
  const dir = workspace("host-lines");
  const args = ["--workspace", dir, "--state-directory", dir + "-state", "--default-mode", "cli"];
  const run = (keys) => install(args, { keys, lineInput: true, testEnv });
  const first = run("2\n");
  assert.ok(first.includes("[x] Antigravity\n  2. [x] OpenCode"));
  assert.match(first, /Configured OpenCode in/);
  assert.ok(!existsSync(path.join(dir, ".agents")));
  const current = run("\n");
  assert.ok(current.includes("[ ] Antigravity\n> 2. [x] OpenCode (current)"));
  assert.match(current, /Configured OpenCode in/);
  assert.match(run("1\n"), /Configured Antigravity in/);
  for (const answer of ["1,2", "1 2", "all", ""]) {
    const both = run(answer + "\n");
    assert.ok(both.includes("[x] Antigravity (current)\n  2. [x] OpenCode (current)"));
    assert.match(both, /Configured Antigravity and OpenCode in/);
  }
  const broken = path.join(dir, ".opencode/opencode.jsonc");
  writeFileSync(broken, "{broken");
  assert.match(run("1\n"), /Configured Antigravity in/);
  assert.equal(readFileSync(broken, "utf8"), "{broken");
});

test("host prompt cancels without writes and falls back to Antigravity on an empty PATH", () => {
  const dir = workspace("host-cancel");
  for (const keys of ["\x03", "\x1b", "\x03\n"]) {
    const lineInput = keys.endsWith("\n");
    const output = install(["--workspace", dir], {
      keys,
      lineInput,
      testEnv: { ...env, PATH: "" },
      error: /Installation cancelled/,
    });
    assert.ok(output.includes("[x] Antigravity\n  2. [ ] OpenCode"));
    if (!lineInput) assert.ok(output.includes("\x1b[?25h"));
    assert.doesNotMatch(output, /Choose the default Codex mode/);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test("a selected host changed during the menu is not overwritten", () => {
  const dir = workspace("host-change");
  const file = path.join(dir, "opencode.json");
  install(["--workspace", dir, "--default-mode", "app"], {
    keys: "12\r",
    testEnv: { ...env, AGY_CHANGE_FILE: file },
    error: /Configuration changed/,
  });
  assert.equal(readFileSync(file, "utf8"), "{}");
  assert.deepEqual(readdirSync(dir), ["opencode.json"]);
});

test("TTY first install offers App on Enter and switches to CLI with Down", (t) => {
  const app = workspace("interactive-app");
  const appOutput = install(modeInstallArgs(app), { keys: "\r" });
  assert.ok(appOutput.includes("> 1. Codex App mode\n  2. Codex CLI mode"));
  assert.ok(appOutput.includes("\x1b[?25hSelected default mode: Codex App mode."));
  assert.ok(!appOutput.includes("\x1b[7m"));
  assert.equal(json(files(path.join(app, ".agents")).mcp).mcpServers.codex_bridge.args.length, 5);
  t.diagnostic(appOutput.slice(0, appOutput.indexOf("\x1b[2A")).replace("\x1b[?25l", "").trimEnd());

  const cli = workspace("interactive-cli");
  const cliOutput = install(modeInstallArgs(cli), { keys: "\x1b[B\r" });
  assert.ok(cliOutput.includes("  1. Codex App mode\n> 2. Codex CLI mode"));
  assert.match(cliOutput, /Selected default mode: Codex CLI mode\./);
  assert.equal(json(files(path.join(cli, ".agents")).mcp).mcpServers.codex_bridge.args[5], "cli");
});

test("TTY reinstall highlights the existing CLI mode and Up can switch to App", () => {
  const dir = workspace("interactive-reinstall");
  const args = modeInstallArgs(dir);
  const { mcp } = files(path.join(dir, ".agents"));
  install([...args, "--default-mode", "cli"]);
  const output = install(args, { keys: "\r" });
  assert.match(output, /> 2\. Codex CLI mode \(current\)/);
  assert.match(output, /Selected default mode: Codex CLI mode\./);
  assert.equal(json(mcp).mcpServers.codex_bridge.args[5], "cli");
  const switched = install(args, { keys: "\x1b[A\r" });
  assert.ok(switched.includes("> 1. Codex App mode\n  2. Codex CLI mode (current)"));
  assert.equal(json(mcp).mcpServers.codex_bridge.args.length, 5);
});

test("TTY Ctrl+C and Esc cancel before any installation writes", () => {
  for (const [name, keys] of [
    ["ctrl-c", "\x03"],
    ["escape", "\x1b"],
  ]) {
    const dir = workspace(name);
    const state = path.join(scratch, `${name}-state`);
    const output = install(["--workspace", dir, "--state-directory", state, "--target", "antigravity"], {
      keys,
      error: /Installation cancelled/,
    });
    assert.match(output, /Choose the default Codex mode/);
    assert.ok(output.includes("\x1b[?25h"));
    assert.doesNotMatch(output, /Selected default mode/);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(existsSync(state), false);
  }
});

test("explicit mode bypasses TTY input and non-TTY installation defaults to App", () => {
  const dir = workspace("mode-bypass");
  const args = modeInstallArgs(dir);
  const { mcp } = files(path.join(dir, ".agents"));
  const explicit = install([...args, "--default-mode", "cli"], { keys: "\x03" });
  assert.doesNotMatch(explicit, /Choose the default Codex mode/);
  assert.equal(json(mcp).mcpServers.codex_bridge.args[5], "cli");
  const implicit = install(args);
  assert.doesNotMatch(implicit, /Choose the default Codex mode/);
  assert.equal(json(mcp).mcpServers.codex_bridge.args.length, 5);
});

test("TTY without raw support accepts numbered line input", () => {
  const dir = workspace("mode-line-input");
  const output = install(modeInstallArgs(dir), { keys: "2\n", lineInput: true });
  assert.match(output, /Enter 1 or 2/);
  assert.ok(!output.includes("\x1b["));
  assert.equal(json(files(path.join(dir, ".agents")).mcp).mcpServers.codex_bridge.args[5], "cli");
});

test("isolated global install keeps both agents, their receipts and the bridge configuration unchanged on rerun", () => {
  const { agent, helper, mcp } = files(path.join(env.HOME, ".gemini/config"));
  const state = path.join(bridge, ".state");
  const testEnv = { ...env, PATH: bin };
  assert.match(install(["--global"], { testEnv }), /Codex App mode by default/);
  const server = json(mcp).mcpServers.codex_bridge;
  assert.deepEqual(server.args, [warning, path.join(bridge, "mcp.cjs"), ".", path.join(state, "bridge.sqlite"), codex]);
  assert.equal(server.command, process.execPath);
  assert.equal(server.timeoutSeconds, 3700);
  assert.deepEqual(Object.keys(server.tools).sort(), tools);
  for (const tool of eagerTools) {
    assert.deepEqual(server.tools[tool], tool === "watch" ? { eager: true, background: "always" } : { eager: true });
  }
  for (const tool of lazyTools) assert.deepEqual(server.tools[tool], {});
  const receiptDir = path.join(state, "managed-agents");
  const receipts = readdirSync(receiptDir);
  assert.equal(receipts.length, 2);
  for (const name of receipts) assert.match(name, /^[a-f0-9]{128}\.sha512$/);
  const paths = [agent, helper, mcp, ...receipts.map((name) => path.join(receiptDir, name))];
  const times = paths.map((file) => statSync(file).mtimeMs);
  install(["--global"], { testEnv });
  assert.deepEqual(
    paths.map((file) => statSync(file).mtimeMs),
    times,
  );
  assert.equal(existsSync(path.join(state, "bridge.sqlite")), false);
});

test("legacy configuration and SHA-512 fingerprint support App and CLI mode switching and preserve user fields", async () => {
  const dir = workspace("Legacy 中文");
  const configRoot = path.join(dir, ".agents");
  const { agent: folderAgent, mcp } = files(configRoot);
  const agent = path.join(configRoot, "agents/agydex.md");
  const legacyAgent = path.join(configRoot, "agents/codex-agy/agent.md");
  const legacyFlat = path.join(configRoot, "agents/codex-agy.md");
  const state = path.join(scratch, "existing-state");
  const receipts = path.join(state, "managed-agents");
  const oldAgent = "name: agydex\n\nOriginal managed coordinator\n";
  mkdirSync(path.dirname(legacyAgent), { recursive: true });
  mkdirSync(receipts, { recursive: true });
  writeFileSync(legacyAgent, "original legacy folder");
  writeFileSync(legacyFlat, "original legacy flat");
  writeFileSync(agent, "\uFEFF" + oldAgent.replaceAll("\n", "\r\n"));
  const pathKey = isWindows ? agent.toUpperCase() : agent;
  const receipt = path.join(receipts, sha512(pathKey) + ".sha512");
  writeFileSync(receipt, sha512(oldAgent));
  const thirdParty = { command: "unrelated-tool", args: ["--example"], env: { TEST: "untouched" } };
  writeJson(mcp, {
    mcpServers: {
      other: thirdParty,
      codex_bridge: {
        command: isWindows ? "C:\\old\\node.exe" : "/old/node",
        args: [warning, path.join(bridge, "mcp.cjs"), dir, path.join(state, "bridge.sqlite"), codex, "direct"],
        timeoutSeconds: 45,
        disabled: true,
        tools: { search_workspace: {} },
      },
    },
  });

  install(["--workspace", dir, "--default-mode", "cli"]);
  const content = readFileSync(sourceAgent, "utf8");
  assert.equal(readFileSync(agent, "utf8"), content);
  assert.equal(existsSync(folderAgent), false);
  assert.equal(readFileSync(legacyAgent, "utf8"), "original legacy folder");
  assert.equal(readFileSync(legacyFlat, "utf8"), "original legacy flat");
  assert.equal(readFileSync(receipt, "utf8"), sha512(content.replaceAll("\r\n", "\n")));
  const { helper } = files(configRoot);
  const helperKey = isWindows ? helper.toUpperCase() : helper;
  assert.deepEqual(readdirSync(receipts).sort(), [path.basename(receipt), sha512(helperKey) + ".sha512"].sort());
  assert.equal(readFileSync(helper, "utf8"), readFileSync(path.join(bridge, "src/agent.local.md"), "utf8"));
  const { codex_bridge: cliEntry, other } = json(mcp).mcpServers;
  assert.deepEqual(other, thirdParty);
  assert.equal(cliEntry.disabled, true);
  assert.equal(cliEntry.args[3], path.join(state, "bridge.sqlite"));
  assert.equal(cliEntry.args[5], "cli");

  install(["--workspace", dir, "--default-mode", "app"]);
  const appEntry = json(mcp).mcpServers.codex_bridge;
  assert.deepEqual(appEntry.args, cliEntry.args.slice(0, 5));
  assert.equal(appEntry.disabled, true);
  const config = json(mcp);
  config.mcpServers.codex_bridge.args.push("desktop");
  writeJson(mcp, config);
  install(["--workspace", dir, "--default-mode", "cli"]);
  assert.equal(json(mcp).mcpServers.codex_bridge.args[5], "cli");

  const client = new Client({ name: "install-test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: cliEntry.command,
      args: cliEntry.args.map((arg, index) => (index === 3 ? ":memory:" : arg)),
      cwd: dir,
    }),
  );
  try {
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), tools);
    const status = await client.callTool({
      name: "status",
      arguments: {},
      _meta: { "antigravity.google/root_conversation_id": "test" },
    });
    assert.equal(status.structuredContent.execution_mode, "cli");
  } finally {
    await client.close();
  }
});

test("PowerShell wrapper forwards scope, relative state, defaults and failure exit code", { skip: !isWindows }, () => {
  const menu = install(["-Workspace", invocation, "-DefaultMode", "cli"], {
    wrapper: true,
    keys: "\x03",
    error: /Installation cancelled/,
  });
  assert.match(menu, /Choose one or both hosts/);
  const profile = path.join(scratch, "wrapper-profile");
  const target = files(path.join(profile, ".gemini/config"));
  const state = "wrapper-state";
  install(["-Global", "-StateDirectory", state, "-DefaultMode", "cli"], {
    wrapper: true,
    testEnv: { ...env, USERPROFILE: profile },
  });
  assert.deepEqual(json(target.mcp).mcpServers.codex_bridge.args.slice(2), [
    ".",
    path.join(invocation, state, "bridge.sqlite"),
    codex,
    "cli",
  ]);

  const implicit = workspace("wrapper-current-folder");
  copyFileSync(queueProbe, path.join(implicit, "queue"));
  copyFileSync(serverProbe, path.join(implicit, "app-server"));
  install([], { wrapper: true, cwd: implicit });
  const entry = json(files(path.join(implicit, ".agents")).mcp).mcpServers.codex_bridge;
  assert.equal(entry.args[2], implicit);
  assert.equal(entry.args[3], path.join(bridge, ".state", "bridge.sqlite"));

  const dir = workspace("wrapper-explicit-workspace");
  const args = ["-Workspace", dir, "-StateDirectory", state];
  install(args, { wrapper: true });
  assert.deepEqual(readdirSync(dir), [".agents"]);
  assert.equal(
    json(files(path.join(dir, ".agents")).mcp).mcpServers.codex_bridge.args[3],
    path.join(invocation, state, "bridge.sqlite"),
  );
  install(["-Workspace", path.join(dir, "missing")], { wrapper: true, error: /Workspace must be a directory/ });
});

test("conflicts protect the agent and unrelated server before any writes", () => {
  const dir = workspace("conflicts");
  const { agent, mcp } = files(path.join(dir, ".agents"));
  const args = ["--workspace", dir, "--state-directory", path.join(scratch, "conflict-state")];
  install(args);
  const originalAgent = readFileSync(agent, "utf8");
  const originalMcp = readFileSync(mcp, "utf8");
  writeFileSync(agent, "My coordinator\n");
  const output = install(args, { keys: "\r", error: /Custom coordinator preserved/ });
  assert.doesNotMatch(output, /Choose the default Codex mode/);
  assert.equal(readFileSync(agent, "utf8"), "My coordinator\n");
  assert.equal(readFileSync(mcp, "utf8"), originalMcp);
  writeFileSync(agent, originalAgent);
  for (const remote of [false, true]) {
    const config = JSON.parse(originalMcp);
    const entry = config.mcpServers.codex_bridge;
    if (remote) entry.url = "https://mcp.example.invalid";
    else entry.args[1] = path.join(scratch, "other-bridge", "mcp.cjs");
    writeJson(mcp, config);
    install(args, { error: /Conflicting codex_bridge preserved/ });
    assert.deepEqual(json(mcp), config);
    assert.equal(readFileSync(agent, "utf8"), originalAgent);
  }
});

test("Antigravity installs a native, subagent-only helper with file reading and parent replies, outside the MCP protocol", () => {
  const dir = workspace("native-helper");
  const { agent, helper, mcp } = files(path.join(dir, ".agents"));
  install(modeInstallArgs(dir));
  const header = (file) => readFileSync(file, "utf8").split(/^---\s*$/m)[1];
  const toolList = (frontmatter) => [...frontmatter.matchAll(/^  - (\S+)\s*$/gm)].map((match) => match[1]);
  assert.match(header(agent), /^subagent: false$/m); // The coordinator cannot recursively delegate to itself.
  for (const name of ["invoke_subagent", "send_message", "manage_subagents"])
    assert.ok(toolList(header(agent)).includes(name), name);
  const worker = header(helper);
  for (const field of ["name: agydex-local", "mainAgent: false", "subagent: true", "inheritMcp: false", "model: inherit"])
    assert.ok(worker.trim().split(/\r?\n/).includes(field), field);
  assert.deepEqual(toolList(worker), ["read_file", "send_message"]);
  assert.deepEqual(Object.keys(json(mcp).mcpServers.codex_bridge.tools).sort(), tools);
});

test("custom and ambiguous local helper definitions stop a workspace installation before any writes", () => {
  const dir = workspace("custom-local-helper");
  const state = dir + "-state";
  const args = ["--workspace", dir, "--state-directory", state, "--target", "antigravity"];
  const config = path.join(dir, ".agents");
  const { agent, helper, mcp } = files(config);
  const flat = path.join(config, "agents/agydex-local.md");
  mkdirSync(path.dirname(flat), { recursive: true });
  writeFileSync(flat, "My helper\n");
  install(args, { error: /Custom agydex-local preserved/ });
  assert.ok(!existsSync(helper));
  mkdirSync(path.dirname(helper), { recursive: true });
  writeFileSync(helper, "Another helper\n");
  install(args, { error: /Two definitions of agydex-local preserved/ });
  assert.equal(readFileSync(flat, "utf8"), "My helper\n");
  assert.equal(readFileSync(helper, "utf8"), "Another helper\n");
  for (const file of [agent, mcp, state]) assert.ok(!existsSync(file), file);
});

test("CLI validates scope and app capabilities and skips relative PATH entries", { skip: !isWindows }, () => {
  const dir = workspace("invalid");
  const args = ["--workspace", dir];
  install([...args, "--global"], { error: /--global cannot be combined/ });
  for (const mode of ["invalid", "desktop", "direct"]) {
    install([...args, "--default-mode", mode], { error: /must be app or cli/ });
  }

  linkSync(codex, path.join(invocation, "codex.exe"));
  const shims = path.join(scratch, "shims");
  mkdirSync(shims);
  writeFileSync(path.join(shims, "codex.cmd"), "@echo NOT A NATIVE CODEX\r\n");
  linkSync(codex, path.join(shims, "agy.exe"));
  install(args, {
    testEnv: { ...env, PATH: [".", "", shims].join(path.delimiter) },
    error: /Only a .cmd\/.bat shim for codex/,
  });
  try {
    writeFileSync(queueProbe, 'console.log("--thread");');
    install(args, { error: /must support --thread and --message/ });
    writeFileSync(queueProbe, validQueue);
    writeFileSync(serverProbe, "process.exitCode = 2;");
    install(args, { error: /app-server --help failed/ });
  } finally {
    writeFileSync(queueProbe, validQueue);
    writeFileSync(serverProbe, validServer);
  }
  assert.deepEqual(readdirSync(dir), []);
});
