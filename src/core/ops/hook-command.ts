// Hook command parsing shared by setup (old and new own entries) and ctx_doctor (new entries only).
// Setup writes: "<pkg>/hook" --agent <id> --node "<node>"; generated manifests write: hook --agent <id>
// (or a host's plugin-root variable + /hook). Node hook.mjs commands are legacy and only setup repairs them.
import {
  AGENT_ARG, HOST_NODE_COMMAND, HOOK_BINARY_FILE, HOOK_ENTRY_FILE, HOOK_NODE_ARG, HOOK_SCRIPT_SEPS, SHELL_QUOTE,
} from "../contracts/constants.ts";

function lastSegment(p: string): string {
  let start = 0;
  for (const sep of HOOK_SCRIPT_SEPS) {
    const at = p.lastIndexOf(sep);
    if (at >= 0) start = Math.max(start, at + sep.length);
  }
  return p.slice(start);
}

/** Split a hook command into quoted/bare tokens. Setup and manifests quote whole paths only. */
export function splitHookCommand(command: string): string[] | null {
  let text = command.trim();
  if (text.startsWith("& ")) text = text.slice(2).trim();
  const out: string[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && (text[i] === " " || text[i] === "\t")) i++;
    if (i >= n) break;
    if (text[i] === SHELL_QUOTE) {
      const close = text.indexOf(SHELL_QUOTE, i + 1);
      if (close < 0) return null;
      out.push(text.slice(i + 1, close));
      i = close + 1;
      if (i < n && text[i] !== " " && text[i] !== "\t") return null;
      continue;
    }
    const start = i;
    while (i < n && text[i] !== " " && text[i] !== "\t" && text[i] !== SHELL_QUOTE) i++;
    if (i === start) return null;
    out.push(text.slice(start, i));
    if (i < n && text[i] === SHELL_QUOTE) return null;
  }
  return out.length > 0 ? out : null;
}

/** Old setup form: "<node>" "<dir>/hook.mjs" --agent <id>. */
export function isLegacyOwnHookCommand(command: unknown, agent: string): boolean {
  if (typeof command !== "string") return false;
  const tokens = splitHookCommand(command);
  if (tokens === null || tokens.length !== 4) return false;
  const node = lastSegment(tokens[0]).toLowerCase();
  if (node !== HOST_NODE_COMMAND && node !== HOST_NODE_COMMAND + ".exe") return false;
  if (lastSegment(tokens[1]) !== HOOK_ENTRY_FILE) return false;
  return tokens[2] === AGENT_ARG && tokens[3] === agent;
}

export interface BinaryHookCommand {
  binary: string;
  agent: string;
  node?: string;
}

/** New form: <dir>/hook --agent <id> [--node <node>]. */
export function parseBinaryHookCommand(command: unknown): BinaryHookCommand | null {
  if (typeof command !== "string") return null;
  const tokens = splitHookCommand(command);
  if (tokens === null || tokens[0] === undefined) return null;
  if (lastSegment(tokens[0]) !== HOOK_BINARY_FILE) return null;
  let agent: string | undefined;
  let node: string | undefined;
  for (let i = 1; i < tokens.length; i++) {
    const flag = tokens[i];
    if (flag === AGENT_ARG) {
      if (agent !== undefined || i + 1 >= tokens.length) return null;
      agent = tokens[++i];
    } else if (flag === HOOK_NODE_ARG) {
      if (node !== undefined || i + 1 >= tokens.length) return null;
      node = tokens[++i];
    } else {
      return null;
    }
  }
  if (agent === undefined || agent === "") return null;
  return node === undefined ? { binary: tokens[0], agent } : { binary: tokens[0], agent, node };
}

/** Doctor and setup accept this as a current own command for `agent`; old node hook.mjs is not current. */
export function isBinaryOwnHookCommand(command: unknown, agent: string): boolean {
  const parsed = parseBinaryHookCommand(command);
  return parsed !== null && parsed.agent === agent;
}

/** Setup recognizes both current and old own commands, so a node hook.mjs entry is repaired in place. */
export function isAnyOwnHookCommand(command: unknown, agent: string): boolean {
  return isLegacyOwnHookCommand(command, agent) || isBinaryOwnHookCommand(command, agent);
}

/** The binary or hook.mjs path an own command names (for missing-file checks). */
export function hookProgramPath(command: unknown): string | null {
  const binary = parseBinaryHookCommand(command);
  if (binary !== null) return binary.binary;
  if (typeof command !== "string") return null;
  const tokens = splitHookCommand(command);
  if (tokens !== null && tokens.length >= 2 && lastSegment(tokens[1]) === HOOK_ENTRY_FILE) return tokens[1];
  return null;
}
