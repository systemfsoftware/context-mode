// src/entries/pi.ts — Pi extension shim over one long-lived Blood server connection (impl/12 §1-§3,
// impl/10 §10; DEVIATIONS D-M5-arch-1, D-M5-A1-1, D-M5-P1-1). Pi loads `export default function (pi)`
// and wires handlers with `pi.on(<event>, handler)`. Tools and hooks go over the connection as
// tools/call and hooks/event with the D-M5-A1-1 raw shape (`type` = call-site name); the host-specific
// answer shapes stay here. One instance per session: all state lives in this closure, none at module
// level, so a reload leaves nothing behind (#983). No console writes: Pi owns the terminal (#868).
import { z } from "zod/v4";
import { INSTRUCTIONS, TOOL_SURFACE } from "../prompt/_generated.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const INTERNAL_ERROR_LINE = "Internal error. Fix: run ctx_doctor.";
const CANCELLED_LINE = "Cancelled.";
export interface HookOutput { stdout: string; exitCode: 0 | 2 }
interface ToolReply { text: string; isError: boolean; sandboxBytes: number }

export interface ToolSurface { name: string; description: string; schema: Record<string, unknown> }

function strictErrorFor(toolName: string) {
  if (toolName === "ctx_doctor") return undefined;
  if (toolName === "ctx_resume") {
    return (issue: z.core.$ZodRawIssue): string | undefined =>
      issue.code === "unrecognized_keys" ? "ctx_resume: unknown field — only session and seq are accepted." : undefined;
  }
  if (toolName === "ctx_stats") {
    return (issue: z.core.$ZodRawIssue): string | undefined =>
      issue.code === "unrecognized_keys" ? "ctx_stats: unknown field — this tool takes no arguments." : undefined;
  }
  return (issue: z.core.$ZodRawIssue): string | undefined =>
    issue.code === "unrecognized_keys" ? `Unknown field "${issue.keys[0]}". Fix: use "queries".` : undefined;
}

function schemaToZod(schema: Record<string, unknown>): z.ZodType {
  const anyOf = schema.anyOf;
  if (Array.isArray(anyOf) && anyOf.length > 0) {
    const options = anyOf.map((s) => schemaToZod((s ?? {}) as Record<string, unknown>));
    return options.length === 1 ? options[0] : z.union(options as [z.ZodType, z.ZodType, ...z.ZodType[]]);
  }
  if (Array.isArray(schema.enum)) {
    const values = schema.enum.filter((v): v is string => typeof v === "string");
    if (values.length > 0) return z.enum(values as [string, ...string[]]);
  }
  const type = schema.type;
  if (type === "string") {
    let out = z.string();
    if (typeof schema.minLength === "number") out = out.min(schema.minLength);
    if (typeof schema.maxLength === "number") out = out.max(schema.maxLength);
    return out;
  }
  if (type === "integer" || type === "number") {
    let out = z.number();
    if (type === "integer") out = out.int();
    if (typeof schema.minimum === "number") out = out.gte(schema.minimum);
    if (typeof schema.exclusiveMinimum === "number") out = out.gt(schema.exclusiveMinimum);
    if (typeof schema.maximum === "number") out = out.lte(schema.maximum);
    if (typeof schema.exclusiveMaximum === "number") out = out.lt(schema.exclusiveMaximum);
    return out;
  }
  if (type === "boolean") return z.boolean();
  if (type === "array") {
    let out = z.array(schemaToZod((schema.items ?? {}) as Record<string, unknown>));
    if (typeof schema.minItems === "number") out = out.min(schema.minItems);
    if (typeof schema.maxItems === "number") out = out.max(schema.maxItems);
    return out;
  }
  return z.unknown();
}

const ZOD_BY_TOOL = new Map<string, z.ZodObject<Record<string, z.ZodType>>>();

export function toolZodSchema(tool: ToolSurface): z.ZodObject<Record<string, z.ZodType>> {
  const cached = ZOD_BY_TOOL.get(tool.name);
  if (cached !== undefined) return cached;
  const props = (tool.schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(tool.schema.required) ? tool.schema.required.filter((k): k is string => typeof k === "string") : []);
  const shape: Record<string, z.ZodType> = {};
  for (const [key, value] of Object.entries(props)) {
    const field = schemaToZod(value);
    shape[key] = required.has(key) ? field : field.optional();
  }
  let out = z.object(shape, { ...(strictErrorFor(tool.name) === undefined ? {} : { error: strictErrorFor(tool.name) }) });
  if (tool.schema.additionalProperties === false) out = out.strict();
  ZOD_BY_TOOL.set(tool.name, out);
  return out;
}

function callExample(tool: ToolSurface): string {
  const a = tool.description.indexOf("`");
  const b = tool.description.indexOf("`", a + 1);
  return a < 0 || b < 0 ? tool.name + "({})" : tool.description.slice(a + 1, b);
}

const EXAMPLE_ARGS = new Map<string, Record<string, unknown>>();
function exampleArgs(tool: ToolSurface): Record<string, unknown> {
  const cached = EXAMPLE_ARGS.get(tool.name);
  if (cached !== undefined) return cached;
  const call = callExample(tool);
  const src = call.slice(tool.name.length + 1, -1);
  let json = "";
  let inString = false;
  let keyStart = -1;
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (inString) {
      json += c;
      if (c === "\\") json += src[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (keyStart >= 0) {
      if (c === ":") { json += '"' + src.slice(keyStart, i) + '":'; keyStart = -1; }
    } else {
      json += c;
      if (c === '"') inString = true;
      else if ((c === "{" || c === ",") && src[i + 1] !== undefined && src[i + 1] !== '"' && src[i + 1] !== "}" && src[i + 1] !== "{" && src[i + 1] !== "[") keyStart = i + 1;
    }
  }
  let args: Record<string, unknown> = {};
  try {
    const v = JSON.parse(json === "" ? "{}" : json) as unknown;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) args = v as Record<string, unknown>;
  } catch {
    // a description without an object example falls back to the example text
  }
  EXAMPLE_ARGS.set(tool.name, args);
  return args;
}

const CORRECTED_CALL_CAP = 300;

function correctedCall(tool: ToolSurface, schema: z.ZodType, input: unknown): string {
  const example = callExample(tool);
  if (input === null || typeof input !== "object" || Array.isArray(input)) return example;
  let args: Record<string, unknown> = { ...exampleArgs(tool) };
  if (!schema.safeParse(args).success) return example;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const next = { ...args, [key]: value };
    if (schema.safeParse(next).success) args = next;
  }
  const call = tool.name + "({" + Object.entries(args).map(([k, v]) => k + ":" + JSON.stringify(v)).join(",") + "})";
  return call.length <= CORRECTED_CALL_CAP ? call : example;
}

export function checkToolCall(tool: ToolSurface, input: unknown): { ok: true; data: unknown } | { ok: false; line: string } {
  const schema = toolZodSchema(tool);
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, data: parsed.data };
  const issues = parsed.error.issues;
  const given = input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<PropertyKey, unknown>) : undefined;
  const parts: string[] = [];
  let onlyMissing = given !== undefined && issues.length > 0;
  for (const issue of issues) {
    if (issue.path.length !== 1 || (issue.path[0] as PropertyKey) in (given ?? {})) onlyMissing = false;
  }
  for (const issue of issues.slice(0, 3)) {
    const where = issue.path.length === 0 ? "" : issue.path.map(String).join(".") + ": ";
    let one = (where + (onlyMissing ? "missing" : issue.message)).split("\n").join(" ").trim();
    while (one.endsWith(".")) one = one.slice(0, -1);
    parts.push(one);
  }
  const detail = parts.length === 0 ? "Invalid arguments" : parts.join("; ");
  const line = tool.name + ": " + detail + ". Correct call: " + (onlyMissing ? correctedCall(tool, schema, given) : callExample(tool));
  return { ok: false, line };
}

export function toolTextOf(result: unknown): string {
  const r = (typeof result === "object" && result !== null ? result : {}) as { content?: unknown };
  if (!Array.isArray(r.content)) return "";
  return r.content
    .filter((b): b is { type?: unknown; text?: unknown } => typeof b === "object" && b !== null)
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}

export function hookBinaryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const packaged = resolve(here, "..", "hook");
  if (existsSync(packaged)) return packaged;
  const dev = resolve(here, "..", "..", "release-out", "hook");
  return existsSync(dev) ? dev : packaged;
}

const START_TIMEOUT_MS = 5000;
export const HOOK_TIMEOUT_MS = 5000;

interface PendingEntry {
  resolve: (msg: { result?: unknown; error?: { message?: string } }) => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

type RefHandle = { ref?: () => void; unref?: () => void } | null | undefined;

const LIVE_SERVERS = new Set<HookServer>();
let exitWaitInstalled = false;

export class HookServer {
  private readonly agent: string;
  private child: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private nextId = 0;
  private pending = new Map<number, PendingEntry>();
  private instructionsVar = "";
  private closed = false;
  private activeCalls = 0;
  private held = false;
  private hooksDirty = false;

  constructor(agent: string) {
    this.agent = agent;
    LIVE_SERVERS.add(this);
    if (!exitWaitInstalled) {
      exitWaitInstalled = true;
      process.on("beforeExit", () => {
        const active = [...LIVE_SERVERS];
        if (active.length === 0) return;
        for (const server of active) void server.shutdownForExit();
      });
    }
  }

  private shutdownForExit(): Promise<void> {
    const child = this.child;
    LIVE_SERVERS.delete(this);
    this.closed = true;
    if (child === undefined) return Promise.resolve();
    this.markDead(child, new Error("host exiting"));
    try { child.stdin?.end(); } catch {}
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise<void>((resolveP) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(term);
        clearTimeout(kill);
        resolveP();
      };
      const term = setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, 400);
      const kill = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} finish(); }, 1200);
      child.once("exit", finish);
      child.once("close", finish);
      const handles: RefHandle[] = [child, child.stdin as RefHandle, child.stdout as RefHandle, child.stderr as RefHandle];
      for (const handle of handles) {
        try { handle?.ref?.(); } catch {}
      }
    });
  }

  instructions(): string {
    return this.instructionsVar;
  }

  private setRef(child: ChildProcess, on: boolean): void {
    const fn = on ? "ref" : "unref";
    const handles: RefHandle[] = [child, child.stdin as RefHandle, child.stdout as RefHandle, child.stderr as RefHandle];
    for (const handle of handles) {
      try { handle?.[fn]?.(); } catch {}
    }
  }

  private holdChild(): void {
    if (this.held || this.child === undefined) return;
    this.setRef(this.child, true);
    this.held = true;
  }

  private releaseChild(): void {
    if (!this.held) return;
    if (this.child !== undefined) this.setRef(this.child, false);
    this.held = false;
  }

  private beginCall(): void {
    this.activeCalls += 1;
    this.holdChild();
  }

  private endCall(): void {
    if (this.activeCalls > 0) this.activeCalls -= 1;
    if (this.activeCalls === 0) this.releaseChild();
  }

  private markDead(child: ChildProcess, err: Error = new Error("hook server unavailable")): void {
    if (this.child !== child) return;
    this.setRef(child, false);
    this.child = undefined;
    this.ready = undefined;
    this.held = false;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup?.();
      entry.reject(err);
    }
  }

  private dropStuck(): void {
    const child = this.child;
    if (child === undefined) return;
    this.markDead(child);
    try { child.kill("SIGKILL"); } catch {}
  }

  private async ensureStarted(deadline: number): Promise<boolean> {
    if (this.closed || Date.now() >= deadline) return false;
    const ready = this.start(deadline);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolveP) => {
      timer = setTimeout(() => resolveP("timeout"), Math.max(1, deadline - Date.now()));
      timer.unref();
    });
    try {
      const result = await Promise.race([ready.then(() => "ok" as const, () => "fail" as const), timeout]);
      if (result === "timeout" && this.child !== undefined) this.dropStuck();
      return result === "ok";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  start(deadline?: number): Promise<void> {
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
    this.held = false;
    this.setRef(child, false);
    if (this.activeCalls > 0) this.holdChild();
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
    const dead = (): void => { this.markDead(child); };
    child.once("error", dead);
    child.once("exit", dead);
    child.once("close", dead);
    const ready = new Promise<void>((resolveP, rejectP) => {
      const id = ++this.nextId;
      const budget = deadline === undefined ? START_TIMEOUT_MS : Math.max(1, Math.min(START_TIMEOUT_MS, deadline - Date.now()));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.markDead(child, new Error("hook server startup timed out"));
        try { child.kill("SIGKILL"); } catch {}
        rejectP(new Error("hook server startup timed out"));
      }, budget);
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
        this.markDead(child, err instanceof Error ? err : new Error("hook server unavailable"));
        try { child.kill("SIGKILL"); } catch {}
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
    const aborted = (): boolean => signal?.aborted === true;
    if (this.closed || aborted()) return { text: aborted() ? CANCELLED_LINE : INTERNAL_ERROR_LINE, isError: true };
    this.beginCall();
    try {
      if (aborted()) return { text: CANCELLED_LINE, isError: true };
      try {
        await this.start();
      } catch {
        return { text: aborted() ? CANCELLED_LINE : INTERNAL_ERROR_LINE, isError: true };
      }
      if (aborted()) return { text: CANCELLED_LINE, isError: true };
      if (this.hooksDirty) {
        this.hooksDirty = false;
        await this.request("hooks/settle", {}, 30_000);
      }
      if (aborted()) return { text: CANCELLED_LINE, isError: true };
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
    } finally {
      this.endCall();
    }
  }

  async request(method: string, params: unknown, timeoutMs = START_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return undefined;
    this.beginCall();
    try {
      const deadline = Date.now() + timeoutMs;
      if (!(await this.ensureStarted(deadline))) return undefined;
      if (Date.now() >= deadline) {
        this.dropStuck();
        return undefined;
      }
      const child = this.child;
      if (child === undefined) return undefined;
      const id = ++this.nextId;
      return await new Promise<unknown>((resolveP) => {
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (value: unknown): void => {
          if (done) return;
          done = true;
          if (timer !== undefined) clearTimeout(timer);
          this.pending.delete(id);
          resolveP(value);
        };
        timer = setTimeout(() => {
          this.dropStuck();
          finish(undefined);
        }, Math.max(1, deadline - Date.now()));
        timer.unref();
        this.pending.set(id, {
          resolve: (msg) => finish(msg.result),
          reject: () => finish(undefined),
        });
        if (!this.writeTo(child, { jsonrpc: "2.0", id, method, params })) finish(undefined);
      });
    } finally {
      this.endCall();
    }
  }

  async callHook(raw: unknown, deadline = Date.now() + HOOK_TIMEOUT_MS): Promise<HookOutput> {
    const allow: HookOutput = { stdout: "", exitCode: 0 };
    if (this.closed || Date.now() >= deadline) return allow;
    this.beginCall();
    try {
      if (!(await this.ensureStarted(deadline))) return allow;
      if (Date.now() >= deadline) {
        this.dropStuck();
        return allow;
      }
      const child = this.child;
      if (child === undefined) return allow;
      const id = ++this.nextId;
      return await new Promise<HookOutput>((resolveP) => {
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (out: HookOutput): void => {
          if (done) return;
          done = true;
          if (timer !== undefined) clearTimeout(timer);
          this.pending.delete(id);
          resolveP(out);
        };
        timer = setTimeout(() => {
          this.dropStuck();
          finish(allow);
        }, Math.max(1, deadline - Date.now()));
        timer.unref();
        this.pending.set(id, {
          resolve: (msg) => {
            const r = (typeof msg.result === "object" && msg.result !== null ? msg.result : {}) as { stdout?: unknown; exitCode?: unknown };
            this.hooksDirty = true;
            finish({ stdout: typeof r.stdout === "string" ? r.stdout : "", exitCode: r.exitCode === 2 ? 2 : 0 });
          },
          reject: () => finish(allow),
        });
        if (!this.writeTo(child, { jsonrpc: "2.0", id, method: "hooks/event", params: raw })) finish(allow);
      });
    } finally {
      this.endCall();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    LIVE_SERVERS.delete(this);
    const child = this.child;
    if (child !== undefined) {
      this.markDead(child, new Error("connection closed"));
      try { child.stdin?.end(); } catch {}
      const timer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch {}
      }, 500);
      timer.unref();
    }
  }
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
const RESUME_TEXT = "This session may have run before. Call ctx_resume for a summary of what happened.";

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
  const agent = host;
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
    return client.callHook({ ...raw, sessionId, cwd, turn: atTurn });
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
        const checked = checkToolCall(tool, args);
        if (!checked.ok) throw new Error(checked.line);
        return args;
      },
      execute: async (_toolCallId, params, signal) => {
        const checked = checkToolCall(tool, params);
        if (!checked.ok) return toPi({ text: checked.line, isError: true, sandboxBytes: 0 });
        const reply = await client.callTool(
          tool.name,
          checked.data,
          { sessionId, turn, "codex/sandbox-state-meta": { sandboxCwd: cwd } },
          signal,
        );
        return toPi({ text: reply.text, isError: reply.isError, sandboxBytes: 0 });
      },
    };
  }

  function registerTools(): void {
    if (toolsRegistered) return;
    try {
      for (const tool of TOOL_SURFACE) pi.registerTool(piTool(tool));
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
    return out.exitCode === 2 ? { block: true, reason: out.stdout } : undefined;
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

  // Pi sends session_shutdown when the session ends: close the connection and let the binary exit on EOF.
  pi.on("session_shutdown", () => {
    client.close();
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
