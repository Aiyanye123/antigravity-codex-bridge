// Opt-in integration: the real AGY CLI, its native tool dispatcher, and a
// scripted Gemini-compatible provider on loopback. No Google/Codex account.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const agy = process.env.AGY_TEST_BIN;
const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";

test(
  "agy --agent agydex delegates a file read and receives its reply without a Codex turn",
  {
    skip: !agy && "set AGY_TEST_BIN to an installed Antigravity CLI",
    timeout: 60_000,
  },
  async (t) => {
    assert.ok(path.isAbsolute(agy), "AGY_TEST_BIN must be an absolute path");
    const root = mkdtempSync(path.join(tmpdir(), "agydex-native-"));
    const mainId = Promise.withResolvers(),
      sent = Promise.withResolvers();
    const server = createServer();
    t.after(async () => {
      sent.resolve();
      mainId.resolve("");
      if (server.listening) {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
      if (windows) {
        await exec(
          "pwsh",
          [
            "-NoProfile",
            "-Command",
            "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:BRIDGE_TEST_DIR,'OnlyErrorDialogs','SendToRecycleBin')",
          ],
          { env: { ...process.env, BRIDGE_TEST_DIR: root }, windowsHide: true, timeout: 10000 },
        );
      } else {
        await rm(root, { recursive: true, force: true });
      }
    });
    const home = path.join(root, "home"),
      bin = path.join(root, "bin"),
      cwd = path.join(root, "workspace");
    const config = path.join(home, ".gemini/antigravity-cli"),
      state = path.join(root, "state");
    for (const dir of [bin, cwd, config]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(config, "settings.json"),
      JSON.stringify({ modelProvider: "gemini", enableTelemetry: false }),
    );
    const file = path.join(cwd, "label.txt"),
      label = "fixture-" + randomUUID();
    writeFileSync(file, label + "\n");

    // The installer probes a native executable. The fixture accepts help only.
    const codex = path.join(bin, windows ? "codex.exe" : "codex");
    const unexpectedCodex = path.join(root, "unexpected-codex");
    if (windows) {
      copyFileSync(process.execPath, codex);
      const probe =
        'if (process.argv[2] !== "--help") { require("node:fs").writeFileSync(process.env.PROBE_SENTINEL, "called"); process.exit(9); }\n' +
        'console.log("--thread --message --listen");\n';
      for (const name of ["queue", "app-server"]) writeFileSync(path.join(cwd, name), probe);
    } else {
      writeFileSync(
        codex,
        [
          "#!/bin/sh",
          'case "$1:$2" in',
          'queue:--help|app-server:--help) echo "--thread --message --listen";;',
          '*) echo called > "$PROBE_SENTINEL"; exit 9;;',
          "esac",
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
    }
    const agyName = windows ? "agy.exe" : "agy";
    if (path.basename(agy).toLowerCase() !== agyName) copyFileSync(agy, path.join(bin, agyName));

    let received = false,
      read = false,
      invoked = false,
      problem;
    const call = (name, args) => ({ functionCall: { name, args } });
    server.on("request", async (req, res) => {
      try {
        assert.equal(req.method, "POST");
        assert.match(req.url, /:streamGenerateContent/);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        const names = body.tools.flatMap((group) => (group.functionDeclarations ?? []).map((tool) => tool.name));
        const parts = body.contents.flatMap((turn) => turn.parts ?? []);
        const results = parts.map((p) => p.functionResponse).filter(Boolean);
        let part;
        if (names.includes("invoke_subagent")) {
          if (!results.some((result) => result.name === "invoke_subagent")) {
            invoked = true;
            part = call("invoke_subagent", {
              TypeName: "agydex-local",
              Role: "Label checker",
              Prompt: "Read " + file + " and report the label.",
              Workspace: "inherit",
            });
          } else if (parts.some((p) => p.text?.includes(label))) {
            received = true;
            part = { text: label };
          } else {
            // The parent and child can issue model requests concurrently. Wait
            // for the child before yielding so the headless turn can receive it.
            await sent.promise;
            part = { text: "Waiting for the local helper's report." };
          }
        } else {
          // AGY 1.6.4 also advertises resource and conversation task tools even with inheritMcp disabled.
          const required = ["read_file", "send_message"];
          const allowed = [...required, "list_resources", "read_resource", "manage_task"];
          for (const name of required) assert.ok(names.includes(name), `Missing helper tool: ${name}`);
          for (const name of names) assert.ok(allowed.includes(name), `Unexpected helper tool: ${name}`);
          const evidence = results.find((result) => result.name === "read_file");
          if (!evidence) part = call("read_file", { Path: file });
          else if (!results.some((result) => result.name === "send_message")) {
            assert.ok(JSON.stringify(evidence.response).includes(label), "native read returned the file content");
            read = true;
            part = call("send_message", { Recipient: await mainId.promise, Message: "label.txt:1: " + label });
          } else {
            sent.resolve();
            part = { text: "Sent the label." };
          }
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const candidate = { content: { role: "model", parts: [part] }, finishReason: "STOP" };
        res.end("data: " + JSON.stringify({ candidates: [candidate] }) + "\n\n");
      } catch (error) {
        problem ??= error;
        sent.resolve();
        res.writeHead(500).end("fixture error");
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const env = {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      LANG: "C.UTF-8",
      ...(windows && { SystemRoot: process.env.SystemRoot }),
      PATH: [bin, path.dirname(agy), path.dirname(process.execPath), ...(windows ? [] : ["/usr/bin", "/bin"])].join(
        path.delimiter,
      ),
      GEMINI_API_KEY: "local-fixture-only",
      GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:" + server.address().port,
      NO_PROXY: "127.0.0.1,localhost",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      PROBE_SENTINEL: unexpectedCodex,
    };
    const opts = { cwd, env, timeout: 40_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
    await exec(
      process.execPath,
      [
        path.join(repo, "install.mjs"),
        "--global",
        "--target",
        "antigravity",
        "--state-directory",
        state,
        "--default-mode",
        "cli",
      ],
      opts,
    );
    const run = exec(
      agy,
      [
        "--no-server",
        "--agent",
        "agydex",
        "--output-format",
        "stream-json",
        "--print-timeout",
        "25s",
        "-p",
        "Delegate reading label.txt to the local helper; do not use Codex.",
      ],
      opts,
    );
    createInterface({ input: run.child.stdout }).on("line", (line) => {
      try {
        const event = JSON.parse(line);
        const id = event.init?.conversation_id ?? event.step_update?.conversation_id;
        if (id) mainId.resolve(id);
      } catch {
        /* Other CLI output need not be NDJSON. */
      }
    });
    const { stdout } = await run;
    assert.ifError(problem);
    assert.ok(invoked && read && received, "the file content made a round trip through the native child");
    const result = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
      .findLast((event) => event.result)?.result;
    assert.equal(result?.status, "SUCCESS");
    assert.ok(result.response.includes(label));
    assert.ok(!existsSync(unexpectedCodex), "no Codex process beyond installer help probes");
    const db = path.join(state, "bridge.sqlite");
    if (existsSync(db)) {
      const connection = new DatabaseSync(db, { readOnly: true });
      try {
        assert.equal(connection.prepare("SELECT count(*) AS n FROM tasks").get().n, 0);
      } finally {
        connection.close();
      }
    }
  },
);
