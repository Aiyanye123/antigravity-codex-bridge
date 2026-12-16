// OpenCode loads local addons directly, including installations without node_modules.
// Speak only the stdio MCP subset served by our bundled mcp.cjs. No shell, server-
// initiated tools, model sampling, or automatic retries of an unconfirmed operation.
import { spawn } from "node:child_process";

// MCP frames end at LF only. Decode after assembly so split UTF-8 sequences stay intact.
function readFrames(stream, receive) {
  const parts = [];
  stream.on("data", (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      parts.push(chunk.subarray(start, end));
      const frame = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      parts.length = 0;
      receive(frame.toString("utf8")); // JSON.parse accepts a trailing CR.
      start = end + 1;
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  });
}

const protocolVersion = "2025-11-25";
const disconnected = "Bridge disconnected. Check the original task with codex_status before retrying.";

export class BridgeClient {
  #child;
  #next = 1;
  #pending = new Map();
  #ready;
  #closed;
  #closing;
  #failure;

  constructor({ node, bridge, workspace, stateDb, codex, defaultMode }) {
    const args = [bridge, workspace, stateDb, codex, defaultMode, "opencode"];
    const child = spawn(node, args, { cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    this.#child = child;
    this.#closed = new Promise((resolve) => {
      child.once("close", () => {
        this.#fail(new Error(disconnected));
        resolve();
      });
    });
    const fail = (error) => this.#fail(error);
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    readFrames(child.stdout, (line) => {
      try {
        const message = JSON.parse(line);
        if (message.jsonrpc !== "2.0") throw new Error("Unexpected bridge response.");
        if (message.method) {
          if (message.id !== undefined) {
            this.#send({
              id: message.id,
              ...(message.method === "ping" ? { result: {} } : { error: { code: -32601, message: "Not supported" } }),
            });
          }
          return;
        }
        // A cancelled request may have finished before the cancellation arrived.
        const request = this.#pending.get(message.id);
        if (!request) return;
        if (message.error) request.reject(new Error(message.error.message));
        else if (message.result !== undefined) request.resolve(message.result);
        else request.reject(new Error("Invalid bridge response."));
      } catch (error) {
        fail(error);
      }
    });
  }

  get failed() {
    return this.#failure !== undefined;
  }

  #fail(error) {
    this.#failure ??= error;
    for (const request of this.#pending.values()) request.reject(this.#failure);
    if (!this.#child.stdin.destroyed && !this.#child.stdin.writableEnded) this.#child.stdin.end();
  }

  #send(message) {
    if (this.failed) throw this.#failure;
    this.#child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  #request(method, params, signal, timeout = 120_000) {
    signal?.throwIfAborted();
    const id = this.#next++;
    let timer, cancel;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      cancel = () => {
        reject(signal.reason);
        if (!this.failed && method !== "initialize")
          this.#send({ method: "notifications/cancelled", params: { requestId: id } });
      };
      signal?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => {
        const error = new Error(`Bridge ${method} timed out. Check codex_status before retrying.`);
        reject(error);
        if (method !== "tools/call" || this.failed) return;
        this.#send({ method: "notifications/cancelled", params: { requestId: id } });
        // A slow tool need not interrupt other sessions. Probe transport only, never replay the call.
        void this.#request("ping", {}, undefined, 5_000).catch(() => this.close());
      }, timeout);
      this.#send({ id, method, params });
    }).finally(() => {
      this.#pending.delete(id);
      signal?.removeEventListener("abort", cancel);
      clearTimeout(timer);
    });
  }

  async #initialize() {
    const info = await this.#request(
      "initialize",
      { protocolVersion, clientInfo: { name: "agydex-opencode", version: "0.1.0" }, capabilities: {} },
      undefined,
      15_000,
    );
    if (
      info.protocolVersion !== protocolVersion ||
      info.serverInfo?.name !== "opencode-codex-bridge" ||
      !info.capabilities?.tools
    )
      throw new Error("Incompatible bridge. Rebuild mcp.cjs and restart OpenCode.");
    this.#send({ method: "notifications/initialized" });
  }

  connect() {
    return (this.#ready ??= this.#initialize().catch((error) => {
      this.#fail(error);
      throw error;
    }));
  }

  async list() {
    await this.connect();
    // Our server always returns the entire registered catalog in one page.
    const result = await this.#request("tools/list", {}, undefined, 15_000);
    if (result.nextCursor || !Array.isArray(result.tools)) throw new Error("Incomplete bridge catalog.");
    return result.tools;
  }

  async call(name, args, sessionID, signal) {
    await this.connect();
    const result = await this.#request(
      "tools/call",
      { name, arguments: args, _meta: { "opencode.bridge/session_id": sessionID } },
      signal,
      name === "watch" ? 3_720_000 : undefined,
    );
    const text = result.content?.find((part) => part.type === "text")?.text;
    if (result.isError) throw new Error(text || `Bridge ${name} failed.`);
    // The recent_replies tool deliberately returns text only.
    return result.structuredContent ?? JSON.parse(text);
  }

  close() {
    return (this.#closing ??= this.#stop());
  }

  async #stop() {
    // EOF asks the owner to stop its turns and drain the reader before exiting.
    this.#fail(new Error(disconnected));
    const terminate = setTimeout(() => this.#child.kill("SIGTERM"), 8_000);
    const force = setTimeout(() => this.#child.kill("SIGKILL"), 12_000);
    try {
      await this.#closed;
    } finally {
      clearTimeout(terminate);
      clearTimeout(force);
    }
  }
}
