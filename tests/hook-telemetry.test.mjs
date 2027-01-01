// The native binary writes one start line and one end line for every prompt hook and every tool call (D-HOOK-TELEMETRY-1).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const MAX_BYTES = 16777216;
const SECRET = "words-only-the-person-typed";

describe("hook telemetry", { skip: process.platform === "win32" }, () => {
  let root;
  let hook;
  let n = 0;

  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cm-hook-telemetry-")));
    const out = join(root, "bundle");
    const r = spawnSync(process.execPath, [join(REPO, "build", "build.mjs"), "--out", out], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    hook = join(out, "hook");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  function world(extra = {}) {
    const dir = join(root, `w${n++}`);
    const project = join(dir, "project");
    for (const d of [project, join(dir, "home"), join(dir, "run")]) mkdirSync(d, { recursive: true });
    spawnSync("git", ["init", "-q", project]);
    const env = { PATH: process.env.PATH, HOME: join(dir, "home"), XDG_RUNTIME_DIR: join(dir, "run"), ...extra };
    const file = join(dir, "run", "context-mode-telemetry.ndjson");
    const text = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
    return { project, env, file, text, lines: () => text().split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
  }

  function prompt(w) {
    const input = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: w.project, prompt: SECRET });
    const r = spawnSync(hook, ["--agent", "claude-code"], { input, env: w.env, cwd: w.project, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r;
  }

  it("records a prompt hook's start, end, time, outcome and build path, and no prompt text", () => {
    const w = world();
    prompt(w);
    const [s, e, ...rest] = w.lines();
    assert.deepEqual(rest, []);
    assert.deepEqual([s.k, e.k, e.id, e.status, e.error], ["S", "E", s.id, "ok", ""]);
    assert.ok(Number.isInteger(e.total_ms) && e.total_ms >= 0 && e.ts >= s.ts);
    assert.deepEqual([s.exe, e.exe, s.agent], [hook, hook, "claude-code"]);
    assert.ok(!w.text().includes(SECRET));
  });

  it("records a failed prompt hook as an error with its failure class", () => {
    const w = world({ CM_HOOK_FAULT: "policy" });
    prompt(w);
    const e = w.lines().at(-1);
    assert.deepEqual([e.k, e.status, e.error], ["E", "error", "store failed"]);
  });

  it("writes nothing when turned off, without a runtime directory, or past the size limit", () => {
    const off = world({ CONTEXT_MODE_TELEMETRY: "0" });
    prompt(off);
    assert.equal(existsSync(off.file), false);

    const none = world({ XDG_RUNTIME_DIR: "" });
    prompt(none);
    assert.equal(existsSync(none.file), false);

    const full = world();
    writeFileSync(full.file, "");
    truncateSync(full.file, MAX_BYTES);
    prompt(full);
    assert.equal(statSync(full.file).size, MAX_BYTES);
  });

  it("gives the same answer when the file cannot be written", () => {
    const good = prompt(world());
    const w = world();
    mkdirSync(w.file);
    const r = prompt(w);
    assert.deepEqual([r.stdout, r.stderr], [good.stdout, good.stderr]);
  });

  it("records each tool call's start and end, paired by id, with its outcome", async () => {
    const w = world();
    const child = spawn(hook, ["server", "--agent", "claude-code"], { env: w.env, cwd: w.project, stdio: ["pipe", "pipe", "inherit"] });
    const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    const call = (id, name, args) => send({ id, method: "tools/call", params: { name, arguments: args } });
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ method: "notifications/initialized" });
    call(2, "ctx_execute", { language: "shell", code: `echo ${SECRET}` });
    call(3, "ctx_execute", { language: "shell", code: "exit 3" });
    call(4, `no_such_tool_${SECRET}`, {});
    const deadline = Date.now() + 20000;
    while (w.lines().filter((l) => l.k === "TE").length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    child.stdin.end();
    child.kill();
    const ends = Object.fromEntries(w.lines().filter((l) => l.k === "TE").map((l) => [l.id, l]));
    const seen = w.lines().filter((l) => l.k === "TS").map((s) => [s.tool, ends[s.id]?.status, s.exe === hook]);
    assert.deepEqual(seen, [["ctx_execute", "ok", true], ["ctx_execute", "error", true], ["unknown", "rejected", true]]);
    assert.ok(!w.text().includes(SECRET));
  });
});
