import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openCodeExecutable } from "../src/opencode-install.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const binary = process.env.OPENCODE_TEST_BIN;

test(
  "OpenCode v2 loads bridge tools and reads a temporary state with no Codex process",
  {
    skip: !binary && "Set OPENCODE_TEST_BIN to an absolute OpenCode v2.5.1 executable path",
    timeout: 65_000,
  },
  async () => {
    assert.ok(isAbsolute(binary));
    const opencode = openCodeExecutable(binary);
    assert.ok(opencode, "Cannot locate the native OpenCode executable beside the npm shim");
    const directory = await mkdtemp(join(tmpdir(), "bridge-opencode-e2e-"));
    const directories = Object.fromEntries(
      ["home", "config", "data", "cache", "state", "project", "fixture"].map((name) => [name, join(directory, name)]),
    );
    const requests = [];
    let providerError;
    const provider = createServer(async (request, response) => {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push(input);
        const toolName = "codex_list_tasks";
        const called = requests.some((q) =>
          q.messages?.some((m) => m.role === "tool" && m.tool_call_id === "call_bridge_smoke"),
        );
        const useTool = !called && input.tools?.some((tool) => tool.function?.name === toolName);
        const delta = useTool
          ? {
              role: "assistant",
              tool_calls: [
                { index: 0, id: "call_bridge_smoke", type: "function", function: { name: toolName, arguments: "{}" } },
              ],
            }
          : { role: "assistant", content: "BRIDGE_SMOKE_DONE" };
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        const frame = (d, finish_reason) => ({
          id: "chatcmpl-fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake",
          choices: [{ index: 0, delta: d, finish_reason }],
        });
        response.write(`data: ${JSON.stringify(frame(delta, null))}\n\n`);
        response.write(
          `data: ${JSON.stringify({ ...frame({}, useTool ? "tool_calls" : "stop"), usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`,
        );
        response.end("data: [DONE]\n\n");
      } catch (error) {
        providerError = error;
        response.writeHead(400).end("Invalid fixture request");
      }
    });
    await Promise.all(Object.values(directories).map((path) => mkdir(path)));
    await new Promise((resolve, reject) => {
      provider.once("error", reject);
      provider.listen(0, "127.0.0.1", resolve);
    });
    try {
      const stateDb = join(directories.fixture, "bridge.sqlite");
      // A missing executable fails if invoked. No credentials or configured Codex paths are inherited.
      const codex = join(directories.fixture, process.platform === "win32" ? "never-codex.exe" : "never-codex");
      const config = {
        plugins: [
          {
            package: join(repo, "src", "opencode-plugin"),
            options: {
              node: process.execPath,
              bridge: join(repo, "mcp.cjs"),
              stateDb,
              codex,
              defaultMode: "cli",
              workspace: directories.project,
            },
          },
        ],
        model: "fixture/fake",
        update: false,
        share: "disabled",
        providers: {
          fixture: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: "local-fixture" },
            models: {
              fake: { name: "Fixture", capabilities: { toolCall: true }, limit: { context: 8000, output: 1000 } },
            },
          },
        },
      };
      const configPath = join(directories.project, "opencode.json");
      await writeFile(configPath, JSON.stringify(config));
      const agents = join(directories.project, ".opencode", "agents");
      await mkdir(agents, { recursive: true });
      await writeFile(join(agents, "agydex.md"), await readFile(join(repo, "src", "agent.opencode.md")));
      const env = {
        PATH: process.env.PATH,
        HOME: directories.home,
        USERPROFILE: directories.home,
        XDG_CONFIG_HOME: directories.config,
        XDG_DATA_HOME: directories.data,
        XDG_CACHE_HOME: directories.cache,
        XDG_STATE_HOME: directories.state,
        APPDATA: directories.config,
        LOCALAPPDATA: directories.data,
        SystemRoot: process.env.SystemRoot,
        NO_PROXY: "127.0.0.1,localhost",
      };
      const result = await new Promise((resolve, reject) => {
        const child = spawn(
          opencode,
          ["run", "--standalone", "--format", "json", "--agent", "agydex", "List the bridge tasks in this session."],
          {
            cwd: directories.project,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          },
        );
        let stdout = "",
          stderr = "";
        const timeout = setTimeout(() => child.kill("SIGKILL"), 55_000);
        child.stdout.setEncoding("utf8").on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.once("close", (status) => {
          clearTimeout(timeout);
          resolve({ status, stdout, stderr });
        });
      });
      assert.ifError(providerError);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /BRIDGE_SMOKE_DONE/u);
      assert.ok(await stat(stateDb), "the sidecar uses the explicit fixture DB");
      const toolResponse = requests
        .flatMap((r) => r.messages ?? [])
        .find((m) => m.role === "tool" && m.tool_call_id === "call_bridge_smoke");
      assert.ok(toolResponse, "OpenCode completed the actual bridge tool call");
      assert.deepEqual(JSON.parse(toolResponse.content), { tasks: [], bindings: [] });
    } finally {
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
