// src/entries/pi.ts — Pi extension, in-process (impl/12 §1-§3, impl/10 §10; DEVIATIONS D-M5-arch-1,
// D-M5-A1-1, D-M5-P1-1). Pi loads `export default function (pi)` and wires handlers with
// `pi.on(<event>, handler)`. No MCP child: TOOLS register through `pi.registerTool` and run in this
// process. Every hook goes through handleHook with the D-M5-A1-1 raw shape (`type` = call-site name).
// One instance per session (impl/12 A22): all state lives in this closure, none at module level, so a
// reload leaves nothing behind (#983). No console writes: Pi owns the terminal (#868).
import { TOOL_NAME_PREFIX, checkPermission } from "../adapters/pi.ts";
import { RESUME_HINT, TOOL_PREFIX_SLOT } from "../core/contracts/constants.ts";
import type { AgentId } from "../core/contracts/agents.ts";
import type { HookOutput, ToolReply } from "../core/contracts/types.ts";
import { handleHook } from "../core/hooks/dispatch.ts";
import { INSTRUCTIONS, TOOL_SURFACE } from "../prompt/_generated.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const INTERNAL_ERROR_LINE = "Internal error. Fix: run ctx_doctor.";
const CANCELLED_LINE = "Cancelled.";

interface ToolSurface { name: string; description: string; schema: Record<string, unknown> }

function toolTextOf(result: unknown): string {
  const r = (typeof result === "object" && result !== null ? result : {}) as { content?: unknown };
  if (!Array.isArray(r.content)) return "";
  return r.content
    .filter((b): b is { type?: unknown; text?: unknown } => typeof b === "object" && b !== null)
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}

function hookBinaryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const packaged = resolve(here, "..", "hook");
  if (existsSync(packaged)) return packaged;
  const dev = resolve(here, "..", "..", "release-out", "hook");
  return existsSync(dev) ? dev : packaged;
}

interface PendingEntry {
  resolve: (msg: { result?: unknown; error?: { message?: string } }) => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

class HookServer {
  private readonly agent: string;
  private child: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private nextId = 0;
  private pending = new Map<number, PendingEntry>();
  private instructionsVar = "";
  private closed = false;

  constructor(agent: string) {
    this.agent = agent;
  }

  instructions(): string {
    return this.instructionsVar;
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("connection closed"));
    if (this.ready !== undefined) return this.ready;
    const binary = hookBinaryPath();
    if (!existsSync(binary)) {
      return Promise.reject(new Error("hook binary missing"));
    }
    let child: ChildProcess;
    const args = ["server", "--agent", this.agent];
    if (process.versions.bun === undefined) args.push("--node", process.execPath);
    try {
      child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env, windowsHide: true });
    } catch {
      return Promise.reject(new Error("hook binary failed to start"));
    }
    this.child = child;
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stderr?.on("data", () => {});
    child.stdout?.setEncoding("utf8");
    let buf = "";
    child.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim() !== "") this.onLine(line);
        nl = buf.indexOf("\n");
      }
    });
    const dead = (): void => {
      if (this.child !== child) return;
      this.child = undefined;
      this.ready = undefined;
      const entries = [...this.pending.values()];
      this.pending.clear();
      for (const entry of entries) {
        entry.cleanup?.();
        entry.reject(new Error("hook server unavailable"));
      }
    };
    child.once("error", dead);
    child.once("exit", dead);
    child.once("close", dead);
    child.unref();
    const ready = new Promise<void>((resolveP, rejectP) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectP(new Error("hook server startup timed out"));
      }, 5000);
      timer.unref();
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          const result = (typeof msg.result === "object" && msg.result !== null ? msg.result : {}) as { instructions?: unknown };
          this.instructionsVar = typeof result.instructions === "string" ? result.instructions : "";
          this.writeTo(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
          resolveP();
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectP(err);
        },
      });
      if (!this.writeTo(child, {
        jsonrpc: "2.0", id, method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "context-mode", version: "0" } },
      })) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectP(new Error("hook server write failed"));
      }
    });
    this.ready = ready.catch((err) => {
      if (this.child === child) {
        dead();
        try { child.kill(); } catch {}
      }
      throw err;
    });
    return this.ready;
  }

  private writeTo(child: ChildProcess, msg: unknown): boolean {
    try {
      if (child.stdin === null || child.stdin.destroyed) return false;
      child.stdin.write(JSON.stringify(msg) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  private onLine(line: string): void {
    let msg: { id?: unknown; result?: unknown; error?: { message?: string }; method?: unknown };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.method === "string") return;
    if (typeof msg.id !== "number") return;
    const entry = this.pending.get(msg.id);
    if (entry === undefined) return;
    this.pending.delete(msg.id);
    entry.cleanup?.();
    if (msg.error !== undefined) entry.reject(new Error(msg.error.message ?? "rpc error"));
    else entry.resolve(msg);
  }

  async callTool(name: string, args: unknown, meta: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; isError: boolean }> {
    if (this.closed || signal?.aborted === true) return { text: signal?.aborted === true ? CANCELLED_LINE : INTERNAL_ERROR_LINE, isError: true };
    try {
      await this.start();
    } catch {
      return { text: INTERNAL_ERROR_LINE, isError: true };
    }
    const child = this.child;
    if (child === undefined) return { text: INTERNAL_ERROR_LINE, isError: true };
    const id = ++this.nextId;
    return await new Promise<{ text: string; isError: boolean }>((resolveP) => {
      let done = false;
      const cleanup = (): void => {
        if (signal !== undefined) signal.removeEventListener("abort", onAbort);
      };
      const finish = (out: { text: string; isError: boolean }): void => {
        if (done) return;
        done = true;
        this.pending.delete(id);
        cleanup();
        resolveP(out);
      };
      const onAbort = (): void => {
        this.writeTo(child, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
        finish({ text: CANCELLED_LINE, isError: true });
      };
      if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (msg) => {
          const result = (typeof msg.result === "object" && msg.result !== null ? msg.result : {}) as { isError?: boolean };
          finish({ text: toolTextOf(result), isError: result.isError === true });
        },
        reject: () => finish({ text: INTERNAL_ERROR_LINE, isError: true }),
      });
      if (!this.writeTo(child, {
        jsonrpc: "2.0", id, method: "tools/call",
        params: { name, arguments: args ?? {}, _meta: meta },
      })) {
        finish({ text: INTERNAL_ERROR_LINE, isError: true });
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup?.();
      entry.reject(new Error("connection closed"));
    }
    if (child !== undefined) {
      try { child.stdin?.end(); } catch {}
      const timer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch {}
      }, 500);
      timer.unref();
    }
  }
}

function oneToolSurface(): readonly ToolSurface[] {
  return TOOL_SURFACE.filter((tool) => tool.name === "ctx_index");
}

/** The Pi handler context fields this file reads (impl/10 §10). */
export interface PiContext {
  cwd?: string;
  sessionManager?: { getSessionId(): string };
}

export interface PiToolResult {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
}

export interface PiTool {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  /** OMP: "essential" lists the tool as a top-level tool (OMP docs/extensions.md:826). Pi ignores the field. */
  loadMode?: "essential" | "discoverable";
  /** Pi >= 1.7 (pi-agent-core agent-loop.js prepareToolCallArguments): runs before Pi's schema check; a throw is the tool result. */
  prepareArguments?(args: unknown): unknown;
  execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<PiToolResult>;
}

/** The Pi extension API surface this file uses. getSettings is Pi >= 1.4 (types.d.ts "Get a copy of the effective settings"). */
export interface PiApi {
  on(event: string, handler: (event: Record<string, unknown>, ctx?: PiContext) => unknown): void;
  registerTool(tool: PiTool): void;
  getSettings?(): unknown;
  /** OMP: the coding-agent module (loader.ts:218-220); its `settings` holds the raw global and project layers. */
  readonly pi?: { settings?: { getGlobalSettings?(): unknown; getProjectSettings?(): unknown } };
}

/** The tool_result patch: Pi keeps a field the patch omits, except structuredContent on a content change. */
interface PiResultPatch {
  content: { type: "text"; text: string }[];
  structuredContent?: unknown;
}

type PiEvent = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

// D-OMP-PROMPT-1 (#1332): our payload goes after the host's system prompt, once, in the host's own shape.
// OMP >= 14.7.0 sends string[] (runner.ts:2682-2686): every block stays, in order, and the payload is the last
// block. A string (Pi, Pi-Bolt, OMP < 14.7.0) keeps the fea7780d bytes. Absent or empty is the payload alone.
// Built from the event on every call, so a re-run with a changed base gets the payload once.
function appendPayload(base: unknown, payload: string): string | unknown[] {
  if (Array.isArray(base)) return [...base, payload];
  const text = str(base);
  return text === "" ? payload : text + "\n\n" + payload;
}

// D-PI-SECTIONS-1 (#1384): Pi >= 1.5 passes systemPromptOptions.sections (runner.js:1129-1171) and turns a returned
// systemPrompt into forceSystemPrompt, which renders no sections (system-prompt.js:125-129), so builtin:mcp's
// <mcp_servers> would be lost. There the payload is our own named section and the return carries no systemPrompt;
// the section bytes repeat each turn, so Pi sends no diff and the prefix stays stable (ADR-0021). A host with no
// sections channel (Pi 0.73.1, Pi-Bolt, OMP), or a prompt another extension already forced, gets base + payload.
const SECTION = "context_mode";

// D-1431-PI-RESTART-1: the SessionStart resume hint as Pi gets it (bare tool names, dispatch withPrefix).
const RESUME_TEXT = RESUME_HINT.split(TOOL_PREFIX_SLOT).join(TOOL_NAME_PREFIX);

function deliver(event: PiEvent, payload: string): { systemPrompt?: string | unknown[] } {
  const options = event.systemPromptOptions;
  const sections = field(options, "sections");
  if (typeof sections === "object" && sections !== null && !Array.isArray(sections) && field(options, "forceSystemPrompt") === undefined) {
    const named = sections as Record<string, unknown>;
    if (payload === "") delete named[SECTION];
    else named[SECTION] = payload;
    return {};
  }
  return payload === "" ? {} : { systemPrompt: appendPayload(event.systemPrompt, payload) };
}

// Pi tool_result content is a list of parts; the text parts are the result text.
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { type?: unknown; text?: unknown }) => (part.type === "text" ? str(part.text) : "")).join("");
}

function field(v: unknown, key: string): unknown {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>)[key] : undefined;
}

// D-R54-PI-META-1 (#1352): contextMode.excludeTools in Pi settings, exact tool names whose result stays whole.
// Read on each call, so a settings change counts at once. A missing or malformed value, a Pi with no getSettings
// (0.73.1) or a throw (runtime not bound yet) is the empty list: the default replace.
// D-OMP-FILTER-1 (O10): OMP has no getSettings; the same key comes from api.pi.settings, the project list over the
// global list (OMP's own layer order). The Pi entry reads getSettings only, so the Pi path is unchanged.
function listOf(settings: unknown): string[] | undefined {
  const list = field(field(settings, "contextMode"), "excludeTools");
  return Array.isArray(list) ? list.filter((n): n is string => typeof n === "string") : undefined;
}

export function excludedTools(pi: PiApi, host: PiHostId = "pi"): readonly string[] {
  try {
    if (host === "pi") return listOf(pi.getSettings?.()) ?? [];
    const settings = pi.pi?.settings;
    return listOf(settings?.getProjectSettings?.()) ?? listOf(settings?.getGlobalSettings?.()) ?? [];
  } catch {
    return [];
  }
}

// Pi marks a failed tool call by a throw from execute (impl/12 A26); the reply text is the message.
// The reply's first line is the handler's own plain-text line, never a fence opener (#1094).
function toPi(reply: ToolReply): PiToolResult {
  if (reply.isError) throw new Error(reply.text);
  return { content: [{ type: "text", text: reply.text }], details: {} };
}

// D-OMP-ENTRY-1: the hosts that load this factory. The entry names its host: the Pi entry (default export) passes
// "pi", omp/index.js passes "omp". Env never picks the id: OMP sets PI_CODING_AGENT_DIR and PI_CONFIG_DIR, and so
// can a Pi user. "omp" joins AGENT_IDS in M4 (D-OMP-ROW-1); until then handleHook names it on its stderr line.
export type PiHostId = "pi" | "omp";

export default function piExtension(pi: PiApi): void {
  hostExtension(pi, "pi");
}

export function hostExtension(pi: PiApi, host: PiHostId = "pi"): void {
  const agent = host as AgentId;
  const env = process.env;
  let sessionId = ""; // impl/10 §10: ctx.sessionManager.getSessionId(), captured once (impl/12 §3.2)
  let cwd = ""; // impl/12 §3.2 step 2: ctx.cwd, captured once
  let turn = 0;
  let compactPending = false; // ADR-0009 §6 Pi row: session_compact flag, then before_agent_start, once
  // D-CACHE-PI-1: the fixed text this session adds after Pi's base prompt. Pi 0.73.1 resets the system
  // prompt to base on a turn that returns no systemPrompt (agent-session.js:791-797), so every turn returns
  // base + payload, byte-identical between compactions. "" until a successful delivery (§3.3 step 8).
  let payload = "";
  const client = new HookServer(agent);
  void client.start().catch(() => {});
  let toolsRegistered = false; // #1098: a failed registration at load retries on the next before_agent_start
  // D-OMP-TURN-1 (O2c): the prompt of the open agent run. OMP re-runs before_agent_start in one prompt when its
  // base changed during the call (agent-session.ts:9413-9432); the same event.prompt with no input, agent_end or
  // session_compact in between is that re-run: no new turn, no second SessionStart. Pi never re-runs, so Pi is unchanged.
  let openPrompt: string | undefined;

  function identify(ctx: PiContext | undefined): void {
    if (sessionId === "") sessionId = str(ctx?.sessionManager?.getSessionId());
    if (cwd === "") cwd = str(ctx?.cwd);
  }

  function hook(raw: PiEvent, atTurn: number): Promise<HookOutput> {
    return handleHook(agent, { ...raw, sessionId, cwd, turn: atTurn }, env);
  }

  function piTool(tool: ToolSurface): PiTool {
    return {
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.schema,
      loadMode: "essential",
      // #1438: Pi checks `parameters` before execute, so a bad call got Pi's multi-line text. This hook runs first
      // and throws our one line with the corrected call; a good call passes through unchanged (same object).
      prepareArguments: (args: unknown): unknown => {
        return args;
      },
      execute: async (_toolCallId, params, signal) => {
        const reply = await client.callTool(
          tool.name,
          params ?? {},
          { sessionId, turn, cwd, "context-mode/cwd": cwd, "codex/sandbox-state-meta": { sandboxCwd: cwd } },
          signal,
        );
        return toPi({ text: reply.text, isError: reply.isError, sandboxBytes: 0 });
      },
    };
  }

  function registerTools(): void {
    if (toolsRegistered) return;
    try {
      for (const tool of oneToolSurface()) pi.registerTool(piTool(tool));
      toolsRegistered = true;
    } catch {
      // #1098: left unregistered; the next before_agent_start registers again.
    }
  }

  // impl/12 §3.3: SessionStart (startup, or compact after a session_compact), then the system prompt.
  pi.on("before_agent_start", async (event, ctx) => {
    identify(ctx);
    const prompt = typeof event.prompt === "string" ? event.prompt : undefined;
    const rerun = prompt !== undefined && prompt === openPrompt;
    openPrompt = prompt;
    if (!rerun) turn += 1;
    registerTools();
    const withPayload = (): { systemPrompt?: string | unknown[] } => deliver(event, payload);
    if (rerun && payload !== "") return withPayload(); // the new base + the same payload, once
    let out: HookOutput;
    try {
      out = await hook({ type: compactPending ? "session_compact" : "session_start" }, turn);
    } catch {
      // §3.3 step 8: retry next turn. Before a first delivery there is nothing to keep; after it, the same
      // payload keeps the prefix stable (D-CACHE-PI-1), and compactPending stays set for the retry.
      return withPayload();
    }
    const compactTurn = compactPending;
    compactPending = false; // A27: the very next before_agent_start reads and clears the flag
    if (payload === "" || compactTurn) {
      // First delivery, or a compact turn (the history is new, so the prefix is written anyway): the
      // payload is INSTRUCTIONS plus this hook's text, in system role, never user (#1264, #1263).
      // D-1431-PI-RESTART-1: the first start of a session takes the resume marker and gets the hint. A later
      // process of the same session (restart, `pi --session`) finds the marker taken and gets "", so it adds
      // the same hint itself: the payload depends on the session, not on the process, and the system prompt
      // keeps its bytes across restarts (ADR-0021 Decision 2).
      const text = compactTurn || out.stdout !== "" || sessionId === "" ? out.stdout : RESUME_TEXT;
      payload = [INSTRUCTIONS, text].filter((s) => s !== "").join("\n\n");
    } else if (out.stdout !== "") {
      payload += "\n\n" + out.stdout; // appended once, never edits earlier bytes
    }
    return withPayload();
  });

  // impl/10 §10 UserPromptSubmit: the prompt row belongs to the turn it starts.
  pi.on("input", async (event, ctx) => {
    identify(ctx);
    openPrompt = undefined;
    await hook({ type: "input", message: str(event.text) }, turn + 1);
    return undefined;
  });

  // impl/12 §3.4: allow returns nothing; a deny is Pi's {block, reason} (impl/10 §10).
  pi.on("tool_call", async (event, ctx) => {
    identify(ctx);
    const out = await hook({ type: "tool_call", toolName: event.toolName, toolCallId: event.toolCallId, input: event.input }, turn);
    return checkPermission(out);
  });

  // impl/12 §3.5: journal append happens inside handleHook. D-R54-PI-META-1 (#1352): a replace (case C) sets
  // content and the tool's own structuredContent together (ADR-0016:48 Pi row) and leaves details to Pi, so the
  // tool keeps its continuation state. An excludeTools name is sent as keep: journaled, never replaced.
  pi.on("tool_result", async (event, ctx) => {
    identify(ctx);
    const out = await hook({
      type: "tool_result", toolName: event.toolName, toolCallId: event.toolCallId, input: event.input,
      content: textOf(event.content), isError: event.isError === true,
      keep: excludedTools(pi, host).includes(str(event.toolName)),
    }, turn);
    if (out.stdout === "") return undefined;
    const patch: PiResultPatch = { content: [{ type: "text", text: out.stdout }] };
    if (event.structuredContent !== undefined) patch.structuredContent = event.structuredContent;
    return patch;
  });

  // impl/12 §3.6: only the flag; the next before_agent_start delivers (D-M5-P1-1).
  pi.on("session_compact", () => {
    compactPending = true;
    openPrompt = undefined;
    return undefined;
  });

  // D-OMP-TURN-1: the agent run ends, so the next before_agent_start starts a new prompt (print mode has no input).
  pi.on("agent_end", () => {
    openPrompt = undefined;
    return undefined;
  });

  // D-OMP-TURN-1 (O2c probe), D-1435-PI-LOAD-1: both entries register the tools at load, so call 1 of every turn
  // carries them, also on hosts that build call 1 before before_agent_start (#1435). Pi request bytes stay the
  // same (ADR-0021); the before_agent_start call above is the #1098 retry.
  registerTools();
}
