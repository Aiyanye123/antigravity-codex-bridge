const executable = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))\s+/u;
const powerShell =
  /^(?:(?:-(?:NoLogo|NoProfile|NonInteractive|NoExit)|-ExecutionPolicy\s+[\w-]+)\s+)*-(?:Command|c)(?:\s+|$)/iu;
const bash = /^(?:(?:--login|--noprofile|--norc|-l)\s+)*-(?:lc|cl|c)(?:\s+|$)/iu;
const cmd = /^(?:\/[dqs]\s+)*\/c(?:\s+|$)/iu;
const shells = new Map([
  ["pwsh", powerShell],
  ["powershell", powerShell],
  ["git-bash", bash],
  ["bash", bash],
  ["cmd", cmd],
]);

function unwrap(script, shell) {
  const quote = script[0];
  if ((quote !== "'" && quote !== '"') || script.at(-1) !== quote || script.length < 2) return script;
  if (shell === "cmd" && script.startsWith('""') && script.endsWith('""') && script.length > 3)
    return script.slice(1, -1);
  const escape =
    shell === "pwsh" || shell === "powershell"
      ? "`"
      : quote === '"' && (shell === "bash" || shell === "git-bash")
        ? "\\"
        : null;
  for (let i = 1; i < script.length - 1; i++) {
    const char = script[i];
    if (char === escape) {
      i++;
    } else if (char === quote) {
      if (script[i + 1] !== quote || i + 1 === script.length - 1) return script;
      i++;
    }
  }
  return script.slice(1, -1);
}

function excerptScript(command) {
  // The live heartbeat can omit the middle of a WindowsApps launch command.
  const [head, tail] = command.split("\n…\n");
  if (!tail || !/^["']?[^"'\r\n]*[\\/]WindowsApps[\\/](?:Microsoft\.)?PowerShell/iu.test(head)) return null;
  const launch = /^(?:[\w.-]+["']?\s+)?(-Command|-lc|-cl|-c|\/c)\s+(.+)$/iu.exec(tail);
  if (!launch) return null;
  const [, flag, script] = launch;
  if (flag.toLowerCase() === "-command") return unwrap(script, "pwsh");
  if (script.startsWith("'") && script.endsWith("'\"")) return unwrap(script.slice(0, -1), "bash");
  return unwrap(script, flag.toLowerCase() === "/c" ? "cmd" : "bash");
}

export function displayCommand(command) {
  if (typeof command !== "string") return "";
  let current = command.trim();
  let stripped = false;
  for (let depth = 0; depth < 8; depth++) {
    const binary = executable.exec(current);
    const path = binary && (binary[1] ?? binary[2] ?? binary[3]);
    const shell =
      path &&
      path
        .split(/[\\/]/u)
        .at(-1)
        .toLowerCase()
        .replace(/\.exe$/u, "");
    const options = binary && shells.get(shell)?.exec(current.slice(binary[0].length));
    if (!options) break;
    const script = unwrap(current.slice(binary[0].length + options[0].length).trim(), shell).trim();
    if (!script) return command;
    current = script;
    stripped = true;
  }
  if (stripped) return current;
  return excerptScript(current)?.trim() || command;
}
