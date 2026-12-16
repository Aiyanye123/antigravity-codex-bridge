const openCodePrefix = "opencode:";

export function isOpenCodeOwner(owner) {
  return owner?.startsWith(openCodePrefix) ?? false;
}

// A short code is also a case-sensitive --owner prefix, so keep the namespace.
export function ownerCodes(rows) {
  const owners = [...new Set(rows.map((row) => row.owner))].sort();
  const codes = new Map();
  for (const [index, owner] of owners.entries()) {
    // The longest shared prefix must occur with a neighbor in sorted order.
    const neighbors = [owners[index - 1], owners[index + 1]];
    let length = (isOpenCodeOwner(owner) ? openCodePrefix.length : 0) + 8;
    while (length < owner.length && neighbors.some((other) => other?.startsWith(owner.slice(0, length)))) length++;
    codes.set(owner, owner.slice(0, length));
  }
  return codes;
}

export function ownerLabel(code) {
  return isOpenCodeOwner(code) ? `OpenCode · ${code.slice(openCodePrefix.length)}` : `Antigravity · ${code}`;
}

export function assertConversationClosed(owner, status) {
  if (isOpenCodeOwner(owner)) throw new Error("无法确认 OpenCode 对话已关闭，无法归档。");
  if (status === "active") throw new Error("Antigravity 对话仍打开，无法归档。");
  if (status !== "idle") throw new Error("无法确认 Antigravity 对话已关闭，无法归档。");
}
