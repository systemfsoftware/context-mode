// Test helper: call native binary tools through JSON-RPC, using the same project/store a test's ctx names.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveProject } from "../../src/core/project/resolve.ts";

const REPO = resolve(import.meta.dirname, "../..");
export const HOOK_BIN = join(REPO, "release-out", "hook");

export function binaryProject(root, { agent = "claude-code", worktree = root, configDir = root } = {}) {
  const env = { ...process.env, CONTEXT_MODE_DATA_DIR: configDir, CLAUDE_PROJECT_DIR: worktree };
  const p = resolveProject(agent, { env, argv: [], cwd: worktree, piCwd: worktree });
  const projectKey = p.projectKey;
  const projectDir = join(configDir, "projects", projectKey);
  return { projectKey, projectDir, dbPath: join(projectDir, "context.db"), worktree: p.worktree, agent, source: p.source };
}

export function callBinaryHook(agent, raw, { env = process.env, cwd, timeoutMs = 10000 } = {}) {
  if (!existsSync(HOOK_BIN)) throw new Error("release-out/hook is missing: run `nix develop -c node build/build.mjs --out release-out`");
  const res = spawnSync(HOOK_BIN, ["--agent", agent], {
    cwd: cwd ?? process.cwd(),
    env: { ...process.env, ...env },
    input: JSON.stringify(raw),
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (res.error !== undefined) throw res.error;
  return { stdout: res.stdout, stderr: res.stderr, exitCode: res.status ?? 0 };
}

export async function callBinaryTool(agent, toolName, args, { meta = {}, env = process.env, cwd, timeoutMs = 60000 } = {}) {
  if (!existsSync(HOOK_BIN)) throw new Error("release-out/hook is missing: run `nix develop -c node build/build.mjs --out release-out`");
  return await new Promise((resolveP, rejectP) => {
    const child = spawn(HOOK_BIN, ["server", "--agent", agent], { cwd: cwd ?? process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    let err = "";
    let id = 0;
    let settled = false;
    const waiters = new Map();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectP(new Error(`${toolName}: binary timeout after ${timeoutMs} ms; stderr: ${err.slice(0, 500)}`));
    }, timeoutMs);
    const finish = (err0, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch {}
      try { child.kill("SIGTERM"); } catch {}
      if (err0) rejectP(err0);
      else resolveP(value);
    };
    child.stderr.on("data", (c) => { err += c.toString("utf8"); });
    child.on("error", (e) => finish(e));
    child.on("close", (code) => {
      if (!settled) finish(new Error(`${toolName}: binary exited ${code} before replying; stderr: ${err.slice(0, 500)}`));
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim() !== "") {
          let msg;
          try { msg = JSON.parse(line); } catch { nl = buf.indexOf("\n"); continue; }
          const w = waiters.get(msg.id);
          if (w !== undefined) { waiters.delete(msg.id); w(msg); }
        }
        nl = buf.indexOf("\n");
      }
    });
    const rpc = (method, params) => {
      const rid = ++id;
      return new Promise((resolveR) => {
        waiters.set(rid, resolveR);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }) + "\n");
      });
    };
    (async () => {
      const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } });
      if (init.error) throw new Error("initialize: " + JSON.stringify(init.error));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
      const call = await rpc("tools/call", { name: toolName, arguments: args ?? {}, _meta: meta });
      if (call.error) throw new Error("tools/call: " + JSON.stringify(call.error));
      const result = call.result ?? {};
      const text = Array.isArray(result.content)
        ? result.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
        : "";
      return { text, isError: result.isError === true };
    })().then((out) => finish(null, out), (e) => finish(e));
  });
}

function existingDir(p) {
  let d = resolve(p);
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
  return d;
}

function ensureProjectDir(ctx, worktree, agent) {
  const target = ctx.project.projectDir;
  const configDir = dirname(dirname(target));
  const p = binaryProject(configDir, { agent, worktree, configDir });
  const binaryDir = join(configDir, "projects", p.projectKey);
  mkdirSync(target, { recursive: true });
  if (binaryDir !== target) {
    mkdirSync(dirname(binaryDir), { recursive: true });
    try {
      const st = lstatSync(binaryDir);
      if (st.isSymbolicLink()) unlinkSync(binaryDir);
      else rmSync(binaryDir, { recursive: true, force: true });
    } catch {}
    symlinkSync(target, binaryDir, "dir");
  }
  return { configDir, projectKey: p.projectKey };
}

export async function callCtxTool(toolName, args, ctx, opts = {}) {
  const agent = ctx.project.agent ?? "claude-code";
  const worktree = ctx.project.worktree;
  const { configDir } = ensureProjectDir(ctx, worktree, agent);
  const env = { ...process.env, ...(opts.env ?? {}), CONTEXT_MODE_DATA_DIR: configDir, CLAUDE_PROJECT_DIR: worktree };
  const meta = {
    sessionId: ctx.sessionId,
    turn: ctx.turn ?? 1,
    "codex/sandbox-state-meta": { sandboxCwd: worktree },
  };
  const res = await callBinaryTool(agent, toolName, args, { meta, env, cwd: existingDir(worktree), timeoutMs: opts.timeoutMs });
  let row;
  if (existsSync(ctx.project.dbPath)) {
    let db;
    try {
      db = new DatabaseSync(ctx.project.dbPath, { readOnly: true });
      row = db.prepare("SELECT key, sandbox_bytes FROM events WHERE session_id = ? AND tool = ? ORDER BY seq DESC LIMIT 1").get(ctx.sessionId, toolName);
    } catch {
      row = undefined;
    } finally {
      try { db?.close(); } catch {}
    }
  }
  return {
    ...res,
    sandboxBytes: row?.sandbox_bytes ?? 0,
    ...(row === undefined ? {} : { journal: { key: row.key } }),
  };
}

export function sourceLabels(ctx) {
  if (!existsSync(ctx.project.dbPath)) return [];
  const db = new DatabaseSync(ctx.project.dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT label FROM sources ORDER BY id").all().map((r) => r.label);
  } finally {
    db.close();
  }
}

export async function folderLabels(root, { agent = "claude-code", path = "." } = {}) {
  const configDir = mkdtempSync(join(tmpdir(), "cm-walk-config-"));
  try {
    const project = binaryProject(root, { agent, configDir });
    const ctx = { project, sessionId: "walk", turn: 1, signal: new AbortController().signal };
    await callCtxTool("ctx_index", { path }, ctx);
    return sourceLabels(ctx);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

export const ctxIndex = {
  name: "ctx_index",
  readOnly: false,
  handler(input, ctx, opts) {
    return callCtxTool("ctx_index", input, ctx, opts);
  },
};

export const ctxSearch = {
  name: "ctx_search",
  readOnly: true,
  handler(input, ctx, opts) {
    return callCtxTool("ctx_search", input, ctx, opts);
  },
};
