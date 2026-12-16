import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Resolve only the official npm layout. Never execute or parse a shell shim.
export function openCodeExecutable(file) {
  if (process.platform !== "win32" || !/^opencode(?:\.(?:cmd|bat|ps1))?$/i.test(path.basename(file))) return file;
  if (!path.isAbsolute(file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) return;
  const native = path.join(path.dirname(file), "node_modules/@opencode/cli/bin/opencode.exe");
  if (statSync(native, { throwIfNoEntry: false })?.isFile()) return native;
}

function checkAgentFiles(root, readText) {
  function scan(directory, nested) {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (nested) scan(file, true);
        continue;
      }
      if (!/\.md$/i.test(entry.name) || file === path.join(root, "agents/agydex.md")) continue;
      const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(readText(file))?.[1];
      if (
        (path.dirname(directory) === root && /^agydex\.md$/i.test(entry.name)) ||
        /^name[ \t]*:[ \t]*(?:agydex|"agydex"|'agydex')[ \t]*(?:#.*)?$/m.test(header ?? "")
      )
        throw new Error("Custom agydex agent preserved in " + file);
    }
  }
  for (const name of ["agent", "agents", "mode", "modes"]) scan(path.join(root, name), name.startsWith("agent"));
}

// ZIP installs run without node_modules. Let JSON.parse validate the data; index
// the source ranges so comments, spacing and unrelated plugin options survive.
function document(file, text) {
  const clean = text
    .replace(/^\uFEFF/, " ")
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (token) =>
      token.startsWith("/") ? " ".repeat(token.length) : token,
    );
  const json = clean.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[\]}])/g, (token) => (token === "," ? " " : token));
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("Invalid JSONC in " + file);
  }
  if (!object(value)) throw new Error("Expected a JSON object in " + file);
  const tokens = [...json.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{}]|[^\s,[\]{}:"]+/g)];
  let i = 0;
  function index() {
    const token = tokens[i++];
    const fields = new Map();
    let end = token.index + token[0].length;
    if (token[0] === "{" || token[0] === "[") {
      const isObject = token[0] === "{";
      while (tokens[i][0] !== (isObject ? "}" : "]")) {
        const key = isObject ? JSON.parse(tokens[i++][0]) : fields.size;
        if (fields.has(key)) throw new Error("Duplicate JSONC key " + key + " in " + file);
        fields.set(key, index());
      }
      end = tokens[i++].index + 1;
    }
    return { start: token.index, end, fields };
  }
  return { file, text, clean, value, tree: index() };
}

function append({ text, clean, tree }, plugin) {
  const list = tree.fields.get("plugins");
  const parent = list ?? tree;
  const last = [...parent.fields.values()].at(-1);
  const close = parent.end - 1;
  const trailing = last && clean.slice(last.end, close).includes(",");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = text
    .slice(0, parent.start)
    .split("\n")
    .at(-1)
    .match(/^[ \t]*/)[0];
  const content = list ? JSON.stringify(plugin, null, 2) : '"plugins": ' + JSON.stringify([plugin], null, 2);
  const prefix = last && !trailing ? text.slice(0, last.end) + "," + text.slice(last.end, close) : text.slice(0, close);
  const pad = eol + indent + "  ";
  return (
    prefix.trimEnd() + pad + content.replaceAll("\n", pad) + (trailing ? "," : "") + eol + indent + text.slice(close)
  );
}

function update({ text, tree, value }, index, options) {
  const fields = tree.fields.get("plugins").fields.get(index).fields.get("options").fields;
  // Only installer-owned string values in a verified entry may change.
  const edits = Object.entries(options)
    .filter(([key, item]) => value.plugins[index].options[key] !== item)
    .map(([key, item]) => ({ ...fields.get(key), value: item }));
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, start) + JSON.stringify(value) + text.slice(end);
  }
  return text;
}

function localPlugin(name, file) {
  if (name.startsWith("file:")) return fileURLToPath(name);
  if (path.isAbsolute(name) || /^\.{1,2}[/\\]/.test(name)) return path.resolve(path.dirname(file), name);
}

function configPaths(project) {
  const xdg = process.env.XDG_CONFIG_HOME;
  const configRoot = project
    ? path.join(project, ".opencode")
    : path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(homedir(), ".config"), "opencode");
  // V2 merges both file extensions and both project locations. Never register twice.
  const locations = project ? [configRoot, project] : [configRoot];
  const files = locations.flatMap((dir) => ["opencode.jsonc", "opencode.json"].map((name) => path.join(dir, name)));
  return { configRoot, files };
}

function managedOptions(options, { root, project, samePath }) {
  return (
    object(options) &&
    ["node", "bridge", "stateDb", "codex"].every(
      (key) => typeof options[key] === "string" && path.isAbsolute(options[key]),
    ) &&
    samePath(options.bridge, path.join(root, "mcp.cjs")) &&
    path.basename(options.stateDb) === "bridge.sqlite" &&
    ["app", "cli"].includes(options.defaultMode) &&
    options.workspace === project
  );
}

export function hasOpenCode(context) {
  const { root, project, readText, samePath } = context;
  const plugin = path.join(root, "src/opencode-plugin");
  let found = false;
  for (const file of configPaths(project).files) {
    const text = readText(file);
    if (text === undefined) continue;
    try {
      const { plugins } = document(file, text).value;
      if (
        Array.isArray(plugins) &&
        plugins.some((entry) => {
          const local = typeof entry?.package === "string" && localPlugin(entry.package, file);
          return local && samePath(local, plugin) && managedOptions(entry.options, context);
        })
      )
        found = true;
    } catch {
      // Only a selected host should report configuration errors.
    }
  }
  return found;
}

export function readOpenCode(context) {
  const { root, project, readText, samePath } = context;
  const plugin = path.join(root, "src/opencode-plugin");
  if (readText(path.join(plugin, "server.ts")) === undefined)
    throw new Error("Bridge file missing: src/opencode-plugin/server.ts");
  const { configRoot, files } = configPaths(project);
  checkAgentFiles(configRoot, readText);
  const snapshot = files.map((file) => ({ file, text: readText(file) }));
  const docs = snapshot.filter(({ text }) => text !== undefined).map(({ file, text }) => document(file, text));
  let target = docs[0],
    index,
    previous;
  for (const doc of docs) {
    const { value, file } = doc;
    if (value.agents && Object.hasOwn(value.agents, "agydex"))
      throw new Error("Custom agydex agent preserved in " + file);
    if (Object.hasOwn(value, "plugins") && !Array.isArray(value.plugins))
      throw new Error("Expected a plugins array in " + file);
    for (const [i, entry] of (value.plugins ?? []).entries()) {
      const name = typeof entry === "string" ? entry : entry?.package;
      const conflict = () => {
        throw new Error("Conflicting agydex plugin preserved in " + file);
      };
      if (name === "-agydex" || name === "agydex") conflict();
      if (typeof name !== "string") throw new Error("Invalid plugins entry in " + file);
      const local = localPlugin(name, file);
      if (!local) continue;
      if (!samePath(local, plugin)) {
        if (local.endsWith(path.join(path.sep, "src/opencode-plugin"))) conflict();
        continue;
      }
      const options = entry.options;
      if (previous || !managedOptions(options, context)) conflict();
      target = doc;
      index = i;
      previous = options;
    }
  }

  return {
    configRoot,
    previousStateRoot: previous && path.dirname(previous.stateDb),
    defaultMode: previous?.defaultMode,
    changed() {
      checkAgentFiles(configRoot, readText);
      return snapshot.some(({ file, text }) => readText(file) !== text);
    },
    plan(launch) {
      const options = { ...launch, ...(project && { workspace: project }) };
      const entry = { package: plugin, options };
      if (!target) {
        const config = { $schema: "https://opencode.ai/config.json", plugins: [entry] };
        return [{ file: files[0], text: JSON.stringify(config, null, 2) + "\n" }];
      }
      const text = previous ? update(target, index, options) : append(target, entry);
      if (text === target.text) return [];
      document(target.file, text);
      return [{ file: target.file, text, previous: target.text }];
    },
  };
}
