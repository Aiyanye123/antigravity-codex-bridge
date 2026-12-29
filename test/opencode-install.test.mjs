import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const read = (file) => readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const windows = process.platform === "win32";

function fixture(t, { agy = false, version = "opencode v2.5.1", shim } = {}) {
  const temp = mkdtempSync(path.join(realpathSync.native(tmpdir()), "opencode-install-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = path.join(temp, "bin");
  const home = path.join(temp, "home");
  const xdg = path.join(home, "my config");
  const state = path.join(temp, "state");
  const dir = path.join(temp, "中文 project");
  const root = path.join(temp, "bridge & files");
  const plugin = path.join(root, "src/opencode-plugin");
  for (const folder of [home, bin, dir, plugin]) mkdirSync(folder, { recursive: true });
  for (const file of ["install.mjs", "src/opencode-install.mjs", "src/agent.opencode.md", "src/agent.md", "src/agent.local.md"]) {
    copyFileSync(new URL("../" + file, import.meta.url), path.join(root, file));
  }
  writeFileSync(path.join(plugin, "server.ts"), "// fixture");
  writeFileSync(path.join(root, "mcp.cjs"), "// fixture");
  const exe = (name) => path.join(bin, windows ? name + ".exe" : name);
  for (const name of ["codex", ...(agy ? ["agy"] : [])]) writeFileSync(exe(name), "", { mode: 0o700 });
  if (shim) {
    writeFileSync(path.join(bin, "opencode." + shim), "must not run");
    const native = path.join(bin, "node_modules/@opencode/cli/bin");
    mkdirSync(native, { recursive: true });
    writeFileSync(path.join(native, "opencode.exe"), "");
  } else {
    writeFileSync(exe("opencode"), "", { mode: 0o700 });
  }

  // Fake all native probes, including on Windows. No real CLI is on the fixture PATH.
  const probe = path.join(temp, "probe.mjs");
  writeFileSync(
    probe,
    [
      'import cp from "node:child_process";',
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import path from "node:path";',
      "cp.spawnSync = (file, args) => {",
      '  const key = [path.basename(file, ".exe"), ...args].join(" ");',
      '  const stdout = { "opencode --version": process.env.TEST_VERSION, "agy --version": "1.5.17",',
      '    "codex queue --help": "--thread --message", "codex app-server --help": "--listen" }[key];',
      '  if (stdout === undefined) throw new Error("Unexpected executable: " + key);',
      '  return { status: 0, stdout, stderr: "" };',
      "};",
      "const rename = fs.renameSync;",
      "let calls = 0;",
      "fs.renameSync = (...args) => {",
      '  if (++calls === Number(process.env.FAIL_RENAME_AT)) throw new Error("Rename failed");',
      "  rename(...args);",
      "};",
      "syncBuiltinESMExports();",
    ].join("\n"),
  );
  const env = { ...process.env, PATH: bin, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, TEST_VERSION: version };
  function run(args, error, failRenameAt = 0) {
    const result = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        pathToFileURL(probe).href,
        path.join(root, "install.mjs"),
        ...args,
      ],
      { env: { ...env, FAIL_RENAME_AT: String(failRenameAt) }, cwd: dir, encoding: "utf8", timeout: 10000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, error ? 1 : 0, result.stderr + result.stdout);
    if (error) assert.match(result.stderr, error);
    return result.stdout;
  }
  const config = path.join(dir, ".opencode/opencode.jsonc");
  const agent = path.join(dir, ".opencode/agents/agydex.md");
  const mcp = path.join(dir, ".agents/mcp_config.json");
  return { run, dir, root, plugin, xdg, state, config, agent, mcp, codex: exe("codex") };
}

const oc = ["--target", "opencode"];
const both = ["--target", "all"];

test("Windows npm shims resolve to the native OpenCode probe", { skip: !windows }, (t) => {
  for (const shim of ["cmd", "bat", "ps1"]) {
    const { run, config } = fixture(t, { shim });
    run(oc);
    assert.equal(json(config).plugins.length, 1);
  }
});

test("all rejects alternate OpenCode agents before writing either host", (t) => {
  for (const file of ["agent/agydex.md", "agents/team/helper.md", "mode/agydex.md", "modes/custom.md"]) {
    const { run, dir, config, mcp } = fixture(t, { agy: true });
    const conflict = path.join(dir, ".opencode", file);
    mkdirSync(path.dirname(conflict), { recursive: true });
    const text = file.endsWith("agydex.md") ? "custom" : "---\r\nname: 'agydex'\r\n---\r\ncustom";
    writeFileSync(conflict, text);
    run(both, /Custom agydex agent preserved in .*\.md/);
    assert.equal(read(conflict), text);
    assert.ok(!existsSync(config) && !existsSync(mcp));
  }
});

test("OpenCode-only project install is standalone, repeatable and keeps the database unopened", (t) => {
  const { run, dir, root, plugin, codex, state, config, agent } = fixture(t);
  const args = [...oc, "--workspace", dir, "--state-directory", state, "--default-mode", "cli"];
  assert.match(run(args), /select the agydex agent/);
  assert.equal(existsSync(path.join(dir, ".agents")), false);
  assert.equal(existsSync(path.join(state, "bridge.sqlite")), false);
  assert.deepEqual(json(config).plugins, [
    {
      package: plugin,
      options: {
        node: process.execPath,
        bridge: path.join(root, "mcp.cjs"),
        stateDb: path.join(state, "bridge.sqlite"),
        codex,
        defaultMode: "cli",
        workspace: dir,
      },
    },
  ]);
  assert.equal(read(agent), read(path.join(root, "src/agent.opencode.md")));
  assert.match(read(agent), /mode: primary/);
  assert.doesNotMatch(read(agent), /call_mcp_tool|Antigravity/);
  const files = [config, agent];
  const mtimes = files.map((file) => statSync(file).mtimeMs);
  run(args);
  assert.deepEqual(
    files.map((file) => statSync(file).mtimeMs),
    mtimes,
  );
});

test("JSONC comments, existing plugins, relative paths and user option fields survive upgrades", (t) => {
  const { run, dir, plugin, state, config } = fixture(t);
  const file = path.join(dir, "opencode.jsonc");
  const unrelated = '    {"package":"./example","options":{"literal":"// /*,] */","list":[{},true,null,3]}}, // keep';
  const original = ["\uFEFF{", '  "default_agent": "build",', '  "plugins": [', unrelated, "  ],", "}", ""].join(
    "\r\n",
  );
  writeFileSync(file, original);
  run([...oc, "--state-directory", state]);
  assert.equal(existsSync(config), false);
  const relative = path.relative(dir, plugin);
  const customized = read(file)
    .replace(JSON.stringify(plugin), JSON.stringify(relative))
    .replace('"defaultMode": "app"', '"defaultMode": /* local */ "app", "future": "untouched"');
  assert.ok(customized.includes(unrelated + "\r\n"));
  assert.ok(customized.startsWith('\uFEFF{\r\n  "default_agent": "build",'));
  assert.ok(customized.includes(JSON.stringify(path.join(state, "bridge.sqlite"))));
  writeFileSync(file, customized);
  run([...oc, "--default-mode", "cli"]);
  assert.equal(read(file), customized.replace('/* local */ "app"', '/* local */ "cli"'));
});

test("global installation uses XDG config, no fixed workspace and no changes to other agents", (t) => {
  const { run, xdg, dir, state } = fixture(t);
  const file = path.join(xdg, "opencode/opencode.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{"agents":{"writer":{"mode":"primary"}},"default_agent":"writer"}\n');
  run([...oc, "--global", "--state-directory", state]);
  assert.deepEqual(json(file).agents, { writer: { mode: "primary" } });
  assert.equal(json(file).default_agent, "writer");
  assert.equal(Object.hasOwn(json(file).plugins[0].options, "workspace"), false);
  assert.ok(existsSync(path.join(xdg, "opencode/agents/agydex.md")));
  assert.deepEqual(readdirSync(dir), []);
});

test("all reuses the installed state, catches divergent databases, and protects edited agents", (t) => {
  const { run, dir, state, config, agent, mcp } = fixture(t, { agy: true });
  run(["--state-directory", state]);
  assert.equal(existsSync(config), false);
  const agyReceipts = readdirSync(path.join(state, "managed-agents"));
  run([...both, "--default-mode", "cli"]);
  const db = path.join(state, "bridge.sqlite");
  assert.equal(json(config).plugins[0].options.stateDb, db);
  assert.equal(json(mcp).mcpServers.codex_bridge.args[3], db);
  const combined = readdirSync(path.join(state, "managed-agents"));
  assert.equal(combined.length, agyReceipts.length + 1);
  assert.ok(agyReceipts.every((name) => combined.includes(name)));
  run([...oc, "--state-directory", path.join(dir, "other")]);
  const before = [read(config), read(mcp)];
  run(both, /different bridge databases/);
  writeFileSync(agent, "my customized coordinator");
  run([...both, "--state-directory", state], /Custom coordinator preserved/);
  assert.deepEqual([read(config), read(mcp)], before);
  assert.equal(read(agent), "my customized coordinator");
});

test("conflicts in either project config fail before installing either host", (t) => {
  const { run, dir, config, state, plugin } = fixture(t, { agy: true });
  writeFileSync(path.join(dir, "opencode.json"), '{"plugins":[]}');
  mkdirSync(path.dirname(config));
  for (const [text, error] of [
    ['{"plugins":[}', /Invalid JSONC/],
    ['{"plugins":{},"plugins":[]}', /Duplicate JSONC key/],
    ['{"plugins":{}}', /plugins array/],
    ['{"agents":{"agydex":{}}}', /Custom agydex/],
    ['{"plugins":["-agydex"]}', /Conflicting agydex/],
    [JSON.stringify({ plugins: [pathToFileURL(plugin).href] }), /Conflicting agydex/],
  ]) {
    writeFileSync(config, text);
    run([...both, "--state-directory", state], error);
    assert.equal(read(config), text);
    assert.equal(existsSync(path.join(dir, ".agents")), false);
    assert.equal(existsSync(state), false);
  }
});

test("a later replacement failure restores both existing and newly installed files", (t) => {
  const { run, dir, state, mcp, config, agent } = fixture(t, { agy: true });
  run(["--state-directory", state]);
  const before = read(mcp);
  const receipts = readdirSync(path.join(state, "managed-agents")).sort();
  run([...both, "--default-mode", "cli"], /Rename failed/, 3);
  assert.equal(read(mcp), before);
  assert.equal(existsSync(config), false);
  assert.equal(existsSync(agent), false);
  assert.deepEqual(readdirSync(path.join(state, "managed-agents")).sort(), receipts);
  assert.ok(!readdirSync(dir, { recursive: true }).some((name) => name.endsWith(".tmp")));
});

test("unsupported hosts and versions fail without writes", (t) => {
  const { run, dir } = fixture(t, { version: "1.17.0" });
  run(["--target", "wrong"], /--target must be/);
  run(both, /Cannot find agy/);
  run(oc, /OpenCode v2 is required/);
  assert.deepEqual(readdirSync(dir), []);
});
