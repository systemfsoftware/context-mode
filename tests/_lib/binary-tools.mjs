// Test helper: call native binary tools through JSON-RPC, using the same project/store a test's ctx names.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const REPO = resolve(import.meta.dirname, "../..");
export const HOOK_BIN = join(REPO, "release-out", "hook");

function realDir(dir) {
  let d = resolve(dir);
  for (;;) {
    try { return realpathSync.native(d); } catch {
      const up = dirname(d);
      if (up === d) return d;
      d = up;
    }
  }
}
function gitDirsOf(dir) {
  let cur = realDir(dir);
  const start = cur;
  for (;;) {
    const dotGit = join(cur, ".git");
    try {
      let gitDir = null;
      if (statSync(dotGit).isDirectory()) gitDir = dotGit;
      else {
        const text = readFileSync(dotGit, "utf8").split("\n")[0].trim();
        if (text.startsWith("gitdir: ")) gitDir = resolve(dirname(dotGit), text.slice(8));
      }
      if (gitDir !== null && existsSync(join(gitDir, "HEAD"))) {
        const common = join(gitDir, "commondir");
        const commonDir = existsSync(common) ? realpathSync.native(resolve(gitDir, readFileSync(common, "utf8").split("\n")[0].trim())) : realpathSync.native(gitDir);
        return { commonDir, worktree: cur };
      }
    } catch {}
    const up = dirname(cur);
    if (up === cur) return { commonDir: null, worktree: start };
    cur = up;
  }
}
export function binaryProject(root, { agent = "claude-code", worktree = root, configDir = root } = {}) {
  const repo = gitDirsOf(worktree);
  const commonDir = repo.commonDir ?? repo.worktree;
  const projectKey = createHash("sha256").update(commonDir).digest("hex").slice(0, 16);
  const projectDir = join(configDir, "projects", projectKey);
  return { projectKey, projectDir, dbPath: join(projectDir, "context.db"), worktree: repo.worktree, agent, source: "env:CLAUDE_PROJECT_DIR" };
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

export async function openBinaryToolClient(agent, { env = process.env, cwd, timeoutMs = 60000 } = {}) {
  if (!existsSync(HOOK_BIN)) throw new Error("release-out/hook is missing: run `nix develop -c node build/build.mjs --out release-out`");
  const child = spawn(HOOK_BIN, ["server", "--agent", agent], { cwd: cwd ?? process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  let err = "";
  let id = 0;
  let closed = false;
  const waiters = new Map();
  const fail = (message) => {
    if (closed) return;
    closed = true;
    for (const w of waiters.values()) w.reject(new Error(message));
    waiters.clear();
  };
  child.stderr.on("data", (c) => { err += c.toString("utf8"); });
  child.on("error", (e) => fail(e.message));
  child.on("close", (code) => {
    if (!closed) fail(`binary exited ${code} before replying; stderr: ${err.slice(0, 500)}`);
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
        if (w !== undefined) { waiters.delete(msg.id); w.resolve(msg); }
      }
      nl = buf.indexOf("\n");
    }
  });
  const rpc = (method, params, ms = timeoutMs) => new Promise((resolve, reject) => {
    if (closed) {
      reject(new Error(`binary closed; stderr: ${err.slice(0, 500)}`));
      return;
    }
    const rid = ++id;
    const timer = setTimeout(() => {
      waiters.delete(rid);
      reject(new Error(`binary timeout after ${ms} ms; stderr: ${err.slice(0, 500)}`));
    }, ms);
    waiters.set(rid, {
      resolve: (msg) => { clearTimeout(timer); resolve(msg); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }) + "\n");
  });
  const close = () => {
    if (closed) return;
    closed = true;
    for (const w of waiters.values()) w.reject(new Error("binary client closed"));
    waiters.clear();
    try { child.stdin.end(); } catch {}
    try { child.kill("SIGTERM"); } catch {}
  };
  try {
    const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    if (init.error) throw new Error("initialize: " + JSON.stringify(init.error));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
  } catch (e) {
    close();
    try { child.kill("SIGKILL"); } catch {}
    throw e;
  }
  return {
    async call(toolName, args = {}, { meta = {}, timeoutMs: callTimeoutMs = timeoutMs } = {}) {
      const call = await rpc("tools/call", { name: toolName, arguments: args, _meta: meta }, callTimeoutMs);
      if (call.error) throw new Error("tools/call: " + JSON.stringify(call.error));
      const result = call.result ?? {};
      const text = Array.isArray(result.content)
        ? result.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
        : "";
      return { text, isError: result.isError === true };
    },
    close,
  };
}

export async function callBinaryTool(agent, toolName, args, { meta = {}, env = process.env, cwd, timeoutMs = 60000 } = {}) {
  const client = await openBinaryToolClient(agent, { env, cwd, timeoutMs });
  try {
    return await client.call(toolName, args, { meta, timeoutMs });
  } finally {
    client.close();
  }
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

function ctxToolTarget(ctx, opts = {}) {
  const agent = ctx.project.agent ?? "claude-code";
  const worktree = ctx.project.worktree;
  const { configDir } = ensureProjectDir(ctx, worktree, agent);
  const env = { ...process.env, ...(opts.env ?? {}), CONTEXT_MODE_DATA_DIR: configDir, CLAUDE_PROJECT_DIR: worktree };
  const meta = {
    sessionId: ctx.sessionId,
    turn: ctx.turn ?? 1,
    "codex/sandbox-state-meta": { sandboxCwd: worktree },
  };
  return { agent, env, meta, cwd: existingDir(worktree) };
}

export async function openCtxToolSession(ctx, opts = {}) {
  const { agent, env, meta, cwd } = ctxToolTarget(ctx, opts);
  const client = await openBinaryToolClient(agent, { env, cwd, timeoutMs: opts.timeoutMs });
  return {
    call(toolName, args, callOpts = {}) {
      return client.call(toolName, args, { meta: { ...meta, ...(callOpts.meta ?? {}) }, timeoutMs: callOpts.timeoutMs });
    },
    close: () => client.close(),
  };
}

export async function callCtxTool(toolName, args, ctx, opts = {}) {
  const { agent, env, meta, cwd } = ctxToolTarget(ctx, opts);
  const res = await callBinaryTool(agent, toolName, args, { meta, env, cwd, timeoutMs: opts.timeoutMs });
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

export const ctxResume = {
  name: "ctx_resume",
  readOnly: true,
  alwaysLoad: false,
  handler(input, ctx, opts) {
    return callCtxTool("ctx_resume", input, ctx, opts);
  },
};
