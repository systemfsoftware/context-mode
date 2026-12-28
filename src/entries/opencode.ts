// impl/12 §4 (OpenCode 2 plugin), impl/10 §11; DEVIATIONS D-M5-arch-2, D-M5-A1-1, D-M5-P2-1..4.
// In-process: no spawn, no MCP hop (impl/12 §1). Every hook builds the raw call-site object the
// opencode adapter decodes (D-M5-A1-1) and calls handleHook; this file never opens context.db.
import {
  OC_ANY_RESOURCE, OC_LEGACY_SHELL_ACTION, OC_READ_ACTION, OC_SHELL_ACTION, OC_WEBFETCH_ACTION, PLUGIN_ID,
} from "../core/contracts/constants.ts";
import { READ_TOOL_NAME, SHELL_TOOL_NAMES } from "../adapters/opencode.ts";
import type { HookOutput, HostPermission } from "../core/contracts/types.ts";
import { handleHook } from "../core/hooks/dispatch.ts";
import { isShellLanguage } from "../core/policy/decide.ts";
import { parseShell } from "../core/policy/parse.ts";
import { INSTRUCTIONS, TOOL_SURFACE } from "../prompt/_generated.ts";
import { dirname, resolve } from "node:path";
import { z } from "zod/v4";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const AGENT = "opencode";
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
  if (type === "object") {
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : []);
    const shape: Record<string, z.ZodType> = {};
    for (const [key, value] of Object.entries(props)) {
      const field = schemaToZod(value);
      shape[key] = required.has(key) ? field : field.optional();
    }
    let out = z.object(shape);
    if (schema.additionalProperties === false) out = out.strict();
    return out;
  }
  return z.unknown();
}

function schemaObject(schema: Record<string, unknown>): z.ZodObject<Record<string, z.ZodType>> {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : []);
  const shape: Record<string, z.ZodType> = {};
  for (const [key, value] of Object.entries(props)) {
    const field = schemaToZod(value);
    shape[key] = required.has(key) ? field : field.optional();
  }
  let out = z.object(shape);
  if (schema.additionalProperties === false) out = out.strict();
  return out;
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

/** OpenCode's `app` handle at plugin load: `directory` is the spawn cwd (impl/12 §4.3 step 1). */
export interface OpenCodeApp {
  directory?: string;
  tool(name: string, def: OpenCodeToolDef): void;
  /** D-1331-OC-PERM-1: the host permission check; it rejects on deny. Absent = the 1.19 `toolCtx.ask` path. */
  assert?: (req: PermissionRequest, toolCtx: OpenCodeToolCtx) => Promise<void>;
  permission?: HostPermission;
}

/** The tool call context OpenCode passes to a plugin tool (1.19: sessionID, abort, ask; 2.x: agent, messageID, callID). */
export interface OpenCodeToolCtx {
  sessionID?: string;
  abort?: AbortSignal;
  agent?: string;
  messageID?: string;
  callID?: string;
  ask?: (input: { permission: string; patterns: string[]; always: string[]; metadata: Record<string, unknown> }) => Promise<void>;
}

/** D-1331-OC-PERM-1: one OpenCode permission check, the shape the built-in tools assert. */
export interface PermissionRequest { action: string; resources: string[]; save: string[] }

const slash = (p: string): string => p.replaceAll("\\", "/");

function shellRequest(commands: readonly string[]): PermissionRequest {
  const resources: string[] = [];
  for (const cmd of commands) {
    const parsed = parseShell(cmd);
    const raws = parsed.ok ? parsed.commands.map((c) => c.raw.trim()).filter((r) => r !== "") : [];
    resources.push(...(raws.length > 0 ? raws : [cmd.trim()]));
  }
  return { action: OC_SHELL_ACTION, resources, save: resources };
}

/** D-1331-OC-PERM-1 (#1331): the OpenCode permission checks a ctx_* call needs, in order. The first names the tool
 *  itself (a per-tool rule, or the catch-all "*"); then the built-in action the call matches: shell for shell code
 *  and ctx_batch commands, read for a file, webfetch for a URL (the actions OpenCode 2.2.5's own tools assert). */
export function permissionRequests(tool: string, input: unknown, base: string): PermissionRequest[] {
  const i = (input ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
  const out: PermissionRequest[] = [];
  const read = (p: string): PermissionRequest => {
    const abs = slash(resolve(base, p));
    return { action: OC_READ_ACTION, resources: [abs], save: [abs] };
  };
  if (tool === "ctx_execute") {
    const language = str(i.language) ?? OC_ANY_RESOURCE;
    out.push({ action: tool, resources: [language], save: [language] });
    if (isShellLanguage(language) && typeof i.code === "string") out.push(shellRequest([i.code]));
    const file = str(i.file);
    if (file !== undefined) out.push(read(file));
    return out;
  }
  if (tool === "ctx_batch") {
    const commands = Array.isArray(i.commands) ? i.commands.filter((c): c is string => typeof c === "string") : [];
    out.push({ action: tool, resources: commands, save: commands });
    if (commands.length > 0) out.push(shellRequest(commands));
    return out;
  }
  if (tool === "ctx_index") {
    const path = str(i.path);
    const url = str(i.url);
    const what = path ?? url ?? OC_ANY_RESOURCE;
    out.push({ action: tool, resources: [what], save: [what] });
    if (path !== undefined) out.push(read(path));
    if (url !== undefined) out.push({ action: OC_WEBFETCH_ACTION, resources: [url], save: [OC_ANY_RESOURCE] });
    return out;
  }
  return [{ action: tool, resources: [OC_ANY_RESOURCE], save: [OC_ANY_RESOURCE] }];
}

/** The OpenCode 1.19 plugin check: `toolCtx.ask` (its shell action is "bash"); it rejects on deny. */
async function legacyAsk(req: PermissionRequest, toolCtx: OpenCodeToolCtx): Promise<void> {
  const permission = req.action === OC_SHELL_ACTION ? OC_LEGACY_SHELL_ACTION : req.action;
  await toolCtx.ask?.({ permission, patterns: req.resources, always: req.save, metadata: {} });
}

/** One ctx_* tool as OpenCode registers it (#1171). */
export interface OpenCodeToolDef {
  description: string;
  args: z.ZodType;
  execute(args: unknown, toolCtx: OpenCodeToolCtx): Promise<string>;
}

/** agentID/agentTools: set by the 2.x bridge for a subagent only (#1348); 1.19 never sends them. */
interface ToolInput { tool?: string; sessionID?: string; callID?: string; args?: unknown; agentID?: string; agentTools?: string[] }
interface TextPart { type?: string; text?: string }
interface BusEvent { type?: string; properties?: { part?: { type?: string; sessionID?: string } } }

/** impl/12 §4.1: OpenCode 2.x plugin API `{id, setup}`; id reuses SERVER_KEY (A28). */
export const id = PLUGIN_ID;

/** impl/12 §4.3, the OpenCode 1.19 / KiloCode shape: registers the ctx_* tools through `app.tool` and returns the
 *  hook object, closed over `cwd`. OpenCode 2 does not call this; it calls `setup(ctx)` below (D-OC2-SETUP-1). */
export async function setupLegacy(app: OpenCodeApp) {
  const cwd = app.directory; // §4.2 step 2: read once per plugin load
  const env = process.env;
  const turns = new Map<string, number>(); // sessionID -> turn, counted by chat.message
  const payloads = new Map<string, Promise<string>>(); // sessionID -> fixed system payload (§4.6 step 4)

  const call = (raw: Record<string, unknown>): Promise<HookOutput> =>
    handleHook(AGENT, { ...raw, directory: cwd }, env);
  const turnOf = (sessionId: string): number => turns.get(sessionId) ?? 0;

  // §4.4 step 2, §4.6: the first hook seen for a session computes the one system payload (the
  // SessionStart lines handleHook returns, then INSTRUCTIONS). It is never recomputed (Q12).
  function payloadFor(sessionId: string): Promise<string> {
    let p = payloads.get(sessionId);
    if (p === undefined) {
      p = call({ type: "context", sessionID: sessionId, turn: turnOf(sessionId) })
        .then((out) => [out.stdout, INSTRUCTIONS].filter((s) => s !== "").join("\n\n"));
      payloads.set(sessionId, p);
    }
    return p;
  }

  const client = new HookServer(AGENT);
  void client.start().catch(() => {});

  // #1171: the ctx_* tools come from the build-generated surface; calls run through the binary's tools/call.
  for (const tool of oneToolSurface()) {
    app.tool(tool.name, {
      description: tool.description,
      args: schemaObject(tool.schema),
      async execute(args, toolCtx) {
        const sessionId = toolCtx.sessionID ?? "";
        // D-1331-OC-PERM-1 (#1331): OpenCode's own permission rules run before the handler; a deny or a reject
        // rejects here and reaches OpenCode unchanged (the built-in tools do the same).
        const permission = app.permission ?? (typeof toolCtx.ask === "function" ? "wired" : undefined);
        if (permission === "wired") {
          const base = cwd ?? "";
          const check = app.assert ?? legacyAsk;
          for (const req of permissionRequests(tool.name, args, base)) await check(req, toolCtx);
        }
        const reply = await client.callTool(
          tool.name,
          args ?? {},
          { sessionId, turn: turnOf(sessionId), cwd: cwd ?? "", "context-mode/cwd": cwd ?? "", "codex/sandbox-state-meta": { sandboxCwd: cwd ?? "" } },
          toolCtx.abort,
        );
        return reply.text;
      },
    });
  }

  return {
    // UserPromptSubmit; also the turn counter step-finish and tool calls read (D-M5-P2-2).
    "chat.message": async (input: { sessionID?: string }, output: { parts?: TextPart[] }) => {
      const sessionId = input.sessionID ?? "";
      turns.set(sessionId, turnOf(sessionId) + 1);
      const message = (output.parts ?? []).filter((p) => p.type === "text").map((p) => p.text ?? "").join("");
      await call({ type: "prompt", sessionID: sessionId, message, turn: turnOf(sessionId) });
    },

    // §4.4. Deny (exit 2) throws with the reason; the reason carries any rewritten command (Q3, D-M5-P2-3).
    "tool.execute.before": async (input: ToolInput, output: { args?: unknown }) => {
      const sessionId = input.sessionID ?? "";
      await payloadFor(sessionId);
      const out = await call({
        type: "execute.before", sessionID: sessionId, tool: input.tool, callID: input.callID, args: output.args,
        agentID: input.agentID, agentTools: input.agentTools, turn: turnOf(sessionId),
      });
      if (out.exitCode === 2) throw new Error(out.stdout);
    },

    // §4.5 step 3, case C: a replace comes back as stdout and is written into output.output in-process. OpenCode 1.19
    // returns this same object to the model after the trigger; the 2.x bridge copies it into result.content (#1347).
    "tool.execute.after": async (input: ToolInput, output: { output?: unknown; isError?: boolean }) => {
      const sessionId = input.sessionID ?? "";
      await payloadFor(sessionId);
      const out = await call({
        type: "execute.after", sessionID: sessionId, tool: input.tool, callID: input.callID, args: input.args,
        output: output.output, isError: output.isError, agentID: input.agentID, agentTools: input.agentTools,
        turn: turnOf(sessionId),
      });
      if (out.stdout !== "") output.output = out.stdout;
    },

    // §4.6: one system entry per session, the same bytes on every request (#1085, Q12). A second
    // transform on the same array finds the entry and adds nothing.
    "experimental.chat.system.transform": async (input: { sessionID?: string }, output: { system: string[] }) => {
      const payload = await payloadFor(input.sessionID ?? "");
      if (!output.system.includes(payload)) output.system.push(payload);
    },

    // PreCompact: handleHook sets the pending-compact marker the next session payload reads (§4.6 step 2).
    "experimental.session.compacting": async (input: { sessionID?: string }) => {
      const sessionId = input.sessionID ?? "";
      await call({ type: "compaction", sessionID: sessionId, turn: turnOf(sessionId) });
    },

    // step-finish is the Usage event (D-M5-arch-2): one cost row per (session, turn), deduped by the store.
    event: async ({ event }: { event: BusEvent }) => {
      const part = event.properties?.part;
      if (event.type !== "message.part.updated" || part?.type !== "step-finish") return;
      const sessionId = part.sessionID ?? "";
      await call({ type: "step-finish", sessionID: sessionId, turn: turnOf(sessionId) });
    },

    dispose: (): void => client.close(),
  };
}

// ---- OpenCode 2 (D-OC2-SETUP-1) ----------------------------------------------------------------------------------
// Shapes read from @opencode/plugin 2.2.5 (dist/promise: plugin.d.ts, session.d.ts, tool.d.ts) and probed live on the 2.2.5
// loader. 1.19 hook -> 2.x hook: tool.execute.before -> ctx.tool.hook("execute.before") (throw = deny, the message reaches
// the model), tool.execute.after -> "execute.after" (status completed | error), chat.message -> ctx.session.hook("prompt"),
// experimental.chat.system.transform -> ctx.session.hook("context") and ctx.session.hook("generate") (push a text part
// to `system`; "generate" is the 2.x session.generate kind with no 1.19 match, D-R54-OC2-GENERATE-1),
// experimental.session.compacting -> ctx.session.hook("compaction"), event step-finish -> ctx.event.subscribe
// ("session.step.ended"), plugin tools -> ctx.tool.transform(editor.add). setup returns a dispose function.

interface Oc2Content { type?: string; text?: string }
interface Oc2BeforeInput { tool?: string; sessionID?: string; agent?: string; id?: string; input?: unknown }
interface Oc2AfterInput extends Oc2BeforeInput {
  status?: string;
  result?: { content?: string | Oc2Content[]; output?: unknown; metadata?: unknown };
  error?: { message?: string };
}
/** @opencode/schema 2.2.6 Agent.Info, the fields this plugin reads. */
interface Oc2AgentInfo { mode?: string; permissions?: { action?: string; resource?: string; effect?: string }[] }
/** @opencode/plugin 2.2.6 promise/agent.d.ts `AgentApi.get`; the result is AgentGetOutput {location, data}. */
interface Oc2AgentApi { get?(input: { agentID: string; location?: { directory?: string } }): Promise<unknown> }
interface Oc2Part { type?: string; text?: string }
interface Oc2Tool {
  name: string;
  description: string;
  input: unknown;
  options: { codemode: boolean };
  execute(input: unknown, context: Oc2CallContext): Promise<{ content: string }>;
}
/** @opencode/schema 2.2.5 dist/tool.d.ts `Context`, plus the abort signal the host passes. */
interface Oc2CallContext { sessionID?: string; agent?: string; messageID?: string; id?: string; signal?: AbortSignal }
/** @opencode/plugin 2.2.5 dist/promise/permission.d.ts `PermissionDomain.assert` (from OpenCode 2.0.29). */
interface Oc2Assert {
  (input: {
    sessionID: string; agent?: string; action: string; resources: string[]; save?: string[];
    source?: { type: "tool"; messageID: string; id: string };
  }): Promise<void>;
}
/** The part of the OpenCode 2 `setup(ctx)` argument this plugin uses. */
export interface OpenCode2Context {
  location: { directory: string };
  tool: {
    hook(name: string, cb: (input: never) => Promise<void> | void): Promise<unknown>;
    transform(cb: (editor: { add(tool: Oc2Tool): void }) => void): Promise<unknown>;
  };
  session: { hook(name: string, cb: (input: never) => Promise<void> | void): Promise<unknown> };
  permission?: { assert?: Oc2Assert };
  agent?: Oc2AgentApi;
  event: { subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<{ data?: { sessionID?: string } }> };
}

function oc2Text(content: string | Oc2Content[] | undefined): string {
  if (typeof content === "string") return content;
  return (content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

/** OpenCode's permission wildcard (core match3): `*` is any run, `?` is one character, whole string. */
function wildcard(pattern: string, text: string): boolean {
  let row = new Uint8Array(text.length + 1);
  row[0] = 1;
  for (const c of pattern) {
    const next = new Uint8Array(text.length + 1);
    for (let j = 0; j <= text.length; j++) {
      if (c === "*") next[j] = row[j] === 1 || (j > 0 && next[j - 1] === 1) ? 1 : 0;
      else if (j > 0 && row[j - 1] === 1 && (c === "?" || c === text[j - 1])) next[j] = 1;
    }
    row = next;
  }
  return row[text.length] === 1;
}

/** Core whollyDisabled: the last rule whose action matches the tool decides; resource "*" with effect deny turns it off. */
function toolOff(name: string, rules: NonNullable<Oc2AgentInfo["permissions"]>): boolean {
  for (let k = rules.length - 1; k >= 0; k--) {
    const r = rules[k];
    if (typeof r.action === "string" && wildcard(r.action, name)) return r.resource === "*" && r.effect === "deny";
  }
  return false;
}

interface SubagentFields { agentID?: string; agentTools?: string[] }

/**
 * D-R54-OC-AGENT-1 (#1348, ADR-0016 l.23): the 2.x event names its agent. ctx.agent.get gives Agent.Info once per agent
 * (cached); a "subagent" mode agent gets agentID and the tools its permissions leave on. Any other agent, or a host
 * without ctx.agent, gets no fields: the call stays a main-agent call.
 */
function agentResolver(ctx: OpenCode2Context, ownTools: string[]): (agent: string | undefined) => Promise<SubagentFields> {
  const cache = new Map<string, Promise<SubagentFields>>();
  const known = [...SHELL_TOOL_NAMES, READ_TOOL_NAME, "webfetch", ...ownTools];
  const resolveOne = async (agent: string): Promise<SubagentFields> => {
    const raw = await ctx.agent?.get?.({ agentID: agent, location: { directory: ctx.location.directory } });
    const box = raw !== null && typeof raw === "object" ? raw as { data?: unknown; mode?: unknown } : {};
    const info = (box.mode !== undefined ? box : box.data) as Oc2AgentInfo | undefined;
    if (info?.mode !== "subagent") return {};
    const rules = info.permissions ?? [];
    return { agentID: agent, agentTools: known.filter((t) => !toolOff(t, rules)) };
  };
  return (agent) => {
    if (agent === undefined || agent === "" || ctx.agent?.get === undefined) return Promise.resolve({});
    let p = cache.get(agent);
    if (p === undefined) {
      p = resolveOne(agent).catch(() => ({})); // a hook never errors (ADR-0001): no Agent.Info = a main-agent call
      cache.set(agent, p);
    }
    return p;
  };
}

/** impl/12 §4.1, OpenCode 2 `{id, setup}`: the same handlers as `setupLegacy`, wired to the 2.x ctx. */
export async function setup(ctx: OpenCode2Context): Promise<() => void> {
  const tools = new Map<string, Oc2Tool>();
  const assert = ctx.permission?.assert;
  const hooks = await setupLegacy({
    directory: ctx.location.directory,
    // D-1331-OC-PERM-1: ctx.permission.assert is the 2.x plugin check (anomalyco/opencode#50652); "missing" feeds D10.
    permission: typeof assert === "function" ? "wired" : "missing",
    assert: async (req, t) => {
      await assert?.({
        sessionID: t.sessionID ?? "", ...(t.agent === undefined ? {} : { agent: t.agent }),
        action: req.action, resources: req.resources, save: req.save,
        ...(t.messageID === undefined || t.callID === undefined ? {} : { source: { type: "tool" as const, messageID: t.messageID, id: t.callID } }),
      });
    },
    tool(name, def) {
      tools.set(name, {
        name, description: def.description,
        input: z.toJSONSchema(def.args as z.ZodType, { target: "draft-2020-12", io: "input" }),
        options: { codemode: false }, // a ctx_* tool is listed to the model by name, not behind the host's code tool
        async execute(input, context) {
          const t: OpenCodeToolCtx = { sessionID: context.sessionID, abort: context.signal, agent: context.agent, messageID: context.messageID, callID: context.id };
          return { content: await def.execute(input, t) };
        },
      });
    },
  });

  await ctx.tool.transform((editor) => { for (const t of tools.values()) editor.add(t); });

  // D-1447-OC2-LOC-1 (#1447): `opencode serve` loads one instance per location on one global event bus. A session
  // belongs to the instance whose location hooks saw it; only that instance writes the session's step rows.
  const own = new Set<string>();
  const mine = (sessionID: string | undefined) => { if (sessionID) own.add(sessionID); };

  const subagentOf = agentResolver(ctx, [...tools.keys()]);
  await ctx.tool.hook("execute.before", async (i: Oc2BeforeInput) => {
    mine(i.sessionID);
    const sub = await subagentOf(i.agent);
    await hooks["tool.execute.before"]({ tool: i.tool, sessionID: i.sessionID, callID: i.id, ...sub }, { args: i.input });
  });
  await ctx.tool.hook("execute.after", async (i: Oc2AfterInput) => {
    mine(i.sessionID);
    const failed = i.status === "error";
    const text = failed ? i.error?.message ?? "" : oc2Text(i.result?.content);
    const out: { output?: unknown; isError?: boolean } = { output: text, isError: failed };
    const sub = await subagentOf(i.agent);
    await hooks["tool.execute.after"]({ tool: i.tool, sessionID: i.sessionID, callID: i.id, args: i.input, ...sub }, out);
    // §4.5 step 3, case C (#1347): the host reads afterEvent.result back after the hook; output and metadata stay.
    if (!failed && typeof out.output === "string" && out.output !== text) {
      i.result = { ...i.result, content: [{ type: "text", text: out.output }] };
    }
  });
  await ctx.session.hook("prompt", async (p: { sessionID?: string; prompt?: { text?: string } }) => {
    mine(p.sessionID);
    await hooks["chat.message"]({ sessionID: p.sessionID }, { parts: [{ type: "text", text: p.prompt?.text ?? "" }] });
  });
  // D-R54-OC2-GENERATE-1 (#1369): core 2.2.6 sends the primary request through "context" and session.generate
  // (cache warming) through "generate"; both get the same memoised payload, so the warmed prefix is the one read.
  const injectSystem = async (c: { sessionID?: string; system: Oc2Part[] }) => {
    mine(c.sessionID);
    const system: string[] = [];
    await hooks["experimental.chat.system.transform"]({ sessionID: c.sessionID }, { system });
    for (const text of system) if (!c.system.some((p) => p.text === text)) c.system.push({ type: "text", text });
  };
  await ctx.session.hook("context", injectSystem);
  await ctx.session.hook("generate", injectSystem);
  await ctx.session.hook("compaction", async (c: { sessionID?: string }) => {
    mine(c.sessionID);
    await hooks["experimental.session.compacting"]({ sessionID: c.sessionID });
  });

  // step-finish is the Usage event: one cost row per (session, turn). The loop ends when dispose aborts it.
  const stop = new AbortController();
  void (async () => {
    for await (const e of ctx.event.subscribe({ types: ["session.step.ended"], signal: stop.signal })) {
      if (!own.has(e.data?.sessionID ?? "")) continue; // a session of another location (#1447)
      await hooks.event({ event: { type: "message.part.updated", properties: { part: { type: "step-finish", sessionID: e.data?.sessionID } } } });
    }
  })().catch(() => { /* a hook never errors (ADR-0001); an ended stream is the dispose path */ });
  return () => { stop.abort(); hooks.dispose?.(); };
}

/** ADR-0020, D-HA-6: the OpenCode 1.19.4 loader takes `export default { id, server }`; `server(input)` returns the
 *  hook object, and plugin tools ride in its `tool` map with `args` as a record of zod fields (the object shape). */
export async function server(input: { directory?: string }, _options?: unknown) {
  const tool: Record<string, Omit<OpenCodeToolDef, "args"> & { args: unknown }> = {};
  const hooks = await setupLegacy({
    directory: input.directory,
    tool(name, def) {
      const shape = (def.args as { shape?: unknown }).shape;
      tool[name] = { ...def, args: shape ?? {} };
    },
  });
  return { ...hooks, tool };
}

// The 1.19.4 loader reads only id, server and tui on the default export; the 2.x loader reads id and setup (or effect).
export default { id: PLUGIN_ID, server, setup };
