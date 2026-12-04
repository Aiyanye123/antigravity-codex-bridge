import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import core from "./core.cjs";
import { createConsoleApi, HttpError } from "./src/web-console.mjs";

const usage = `用法
  node console.mjs --workspace <目录> [--scope project|global] [--port <端口>] [--open]
  node console.mjs --workspace <目录> --state-db <文件> --codex <程序> [--default-mode app|cli] [--port <端口>] [--open]`;
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/markdown.mjs", ["markdown.mjs", "text/javascript; charset=utf-8"]],
]);

async function installedConfig(file, source, workspace) {
  let text;
  try { text = await readFile(file, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const entry = JSON.parse(text.replace(/^\uFEFF/, "")).mcpServers?.codex_bridge;
  if (!entry) return null;
  const args = entry.args;
  const offset = Array.isArray(args) ? args.findIndex(arg => typeof arg === "string" && basename(arg) === "mcp.cjs") : -1;
  if (offset < 0) throw new Error(`无法识别 ${file} 中的 codex_bridge 启动参数。`);
  const [, directory, database, codex, mode = "app", ...extra] = args.slice(offset);
  if (extra.length || ![directory, database, codex].every(arg => typeof arg === "string" && arg) ||
      !["app", "cli", "desktop", "direct"].includes(mode)) {
    throw new Error(`无法识别 ${file} 中的 codex_bridge 启动参数。`);
  }
  const cwd = resolve(workspace, entry.cwd ?? ".");
  return {
    source, workspace: source === "global" && directory === "." ? workspace : resolve(cwd, directory),
    stateDb: resolve(cwd, database), codex: executable(codex, cwd),
    defaultMode: { desktop: "app", direct: "cli" }[mode] ?? mode,
  };
}

function executable(value, cwd = process.cwd()) {
  return /[\\/]/.test(value) ? resolve(cwd, value) : value;
}

export async function consoleOptions(argv, home = homedir()) {
  const { values } = parseArgs({ args: argv, options: {
    workspace: { type: "string" }, scope: { type: "string" }, port: { type: "string", default: "0" },
    open: { type: "boolean" }, help: { type: "boolean", short: "h" },
    "state-db": { type: "string" }, codex: { type: "string" }, "default-mode": { type: "string" },
  } });
  if (values.help) return null;
  const { workspace: directory, scope, port, open, "state-db": stateDb, codex, "default-mode": defaultMode } = values;
  if (!directory || (scope !== undefined && !["project", "global"].includes(scope)) ||
      (defaultMode !== undefined && !["app", "cli"].includes(defaultMode)) ||
      !/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error(usage);
  const workspace = core.workspacePath(directory);
  let config;
  if (stateDb !== undefined || codex !== undefined || defaultMode !== undefined) {
    if (!stateDb || !codex || scope) throw new Error(usage);
    config = { source: "explicit", workspace, stateDb: resolve(stateDb), codex: executable(codex), defaultMode: defaultMode ?? "app" };
  } else {
    const [project, global] = await Promise.all([
      scope !== "global" && installedConfig(resolve(workspace, ".agents/mcp_config.json"), "project", workspace),
      scope !== "project" && installedConfig(resolve(home, ".gemini/config/mcp_config.json"), "global", workspace),
    ]);
    if (project && global && (project.stateDb !== global.stateDb || project.codex !== global.codex ||
        project.defaultMode !== global.defaultMode || !core.sameWorkspace(project.workspace, global.workspace))) {
      throw new Error("项目和全局配置指向不同的桥接实例。请指定 --scope project 或 --scope global。");
    }
    config = project || global;
    if (!config) throw new Error("找不到 codex_bridge 配置。请检查 --scope，或显式指定 --state-db 和 --codex。");
  }
  const info = await stat(config.stateDb, { throwIfNoEntry: false }).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info?.isFile()) throw new Error(`找不到桥接数据库：${config.stateDb}`);
  return { ...config, workspace: core.workspacePath(config.workspace), port: Number(port), open };
}

function json(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(payload));
}

async function jsonBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 16384) {
      request.resume();
      throw new HttpError(413, "请求内容过长。");
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new HttpError(400, "请求内容不是有效的 JSON。"); }
}

export async function startConsole(config, reader = new core.CodexReader(config.codex, { cwd: config.workspace })) {
  const api = createConsoleApi(config, reader);
  const secret = Buffer.from(randomBytes(32).toString("base64url"));
  const active = new Set();
  let origin;
  let closing;

  async function handle(request, response) {
    const { method, url: target, headers, headersDistinct } = request;
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    try {
      if (headersDistinct.host?.length !== 1 || `http://${headers.host}` !== origin) {
        throw new HttpError(403, "访问地址与本地控制台不匹配。");
      }
      if (!target?.startsWith("/") || target.startsWith("//") || target.includes("\\")) throw new HttpError(400, "请求地址无效。");
      const url = new URL(target, origin);
      if (url.pathname.startsWith("/api/")) {
        const token = Buffer.from(headers["x-bridge-token"] ?? "");
        if (token.length !== secret.length || !timingSafeEqual(token, secret)) {
          throw new HttpError(401, "访问令牌无效，请从终端重新打开链接。");
        }
        if (method === "GET") return json(response, 200, await api.read(url));
        if (!["PUT", "DELETE", "PATCH"].includes(method)) throw new HttpError(405, "此请求方法不可用。");
        if (headers.origin !== origin) throw new HttpError(403, "写入请求必须来自当前控制台。");
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers["content-type"] ?? "")) {
          throw new HttpError(415, "写入请求必须使用 JSON。");
        }
        return json(response, 200, await api.write(method, url.pathname, await jsonBody(request)));
      }
      const asset = assets.get(url.pathname);
      if (method !== "GET" || !asset) throw new HttpError(404, "页面不存在。");
      const [file, contentType] = asset;
      const data = await readFile(new URL(`./web/${file}`, import.meta.url));
      response.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
      response.end(data);
    } catch (error) {
      let status = error.status ?? 500;
      let message = status < 500 ? error.message : "控制台无法完成本次请求。";
      if (error.status === 502) message = error.message;
      if (error.errcode === 5 || error.errcode === 6) {
        status = 409;
        message = "桥接数据库正在处理其他请求，请刷新后重试。";
      }
      if (status === 500) process.stderr.write(`${error.message}\n`);
      json(response, status, { error: message });
    }
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (request, response) => {
    const operation = handle(request, response);
    active.add(operation);
    void operation.finally(() => active.delete(operation)).catch(() => response.destroy());
  });
  async function close() {
    closing ??= (async () => {
      const stopped = new Promise(resolve => server.close(resolve));
      const timer = setTimeout(() => server.closeAllConnections(), 2000);
      try {
        await Promise.allSettled([stopped, api.closeReader()]);
        await Promise.allSettled(active);
      } finally {
        clearTimeout(timer);
        api.closeDatabase();
      }
    })();
    return closing;
  }
  try {
    server.listen(config.port ?? 0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    await close();
    throw error;
  }
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, url: `${origin}/#token=${secret}`, close };
}

function openBrowser(url) {
  const windows = process.platform === "win32";
  const command = windows ? "powershell.exe" : process.platform === "darwin" ? "/usr/bin/open" : "xdg-open";
  const args = windows ? ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:BRIDGE_CONSOLE_URL"] : [url];
  const child = spawn(command, args, {
    env: { ...process.env, ...(windows && { BRIDGE_CONSOLE_URL: url }) },
    windowsHide: true, stdio: "ignore",
  });
  child.on("error", () => process.stderr.write("无法打开默认浏览器，请复制上面的链接。\n"));
  child.on("exit", code => {
    if (code) process.stderr.write("无法打开默认浏览器，请复制上面的链接。\n");
  });
  child.unref();
}

async function main() {
  const config = await consoleOptions(process.argv.slice(2));
  if (!config) return process.stdout.write(usage + "\n");
  const server = await startConsole(config);
  const stop = () => void server.close().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdout.write(`本地控制台已启动。按 Ctrl+C 关闭。\n${server.url}\n`);
  if (config.open) openBrowser(server.url);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(dirname(fileURLToPath(import.meta.url)), "console.mjs")) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
