// GP6 — journal, compaction state, resume (ADR-0009 §§0-8, impl/00 §5.4, impl/09 §4.3-4.4).
//
// Black box only (ADR-0003, impl/14, GS4): every case drives the built release bundle —
// release-out/server.mjs over MCP stdio and release-out/hook.mjs with host-shaped payloads — and reads
// the result from tool output or the project DB file. Journal fixtures are rows written into that DB
// file (the store's events table), the same way a host session would leave them. No src/ import: every
// expected value below is a literal from the doc line cited next to it (D-M0-4, D-M4-GS4-1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { spawnBundle } from "../harness/mcp-client.mjs";
import { runHook } from "../harness/hook-runner.mjs";
import { dumpDb } from "../harness/db-dump.mjs";
import { normalize } from "../harness/normalize.mjs";
import { checkGolden } from "../harness/golden.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const RELEASE_OUT = path.join(REPO_ROOT, "release-out");
const SERVER_BUNDLE = path.join(RELEASE_OUT, "server.mjs");
const HOOK_BUNDLE = path.join(RELEASE_OUT, "hook");

const INIT = { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e", version: "0" } };
const STATE_BUDGET = 2048; // ADR-0009 §4 "Budget B = 2,048 UTF-8 bytes"
const RESUME_CAP = 2048; // ADR-0009 Golden cases: ctx_resume() returns the same <= 2,048 B block
const POINTER_MIN = 640; // ADR-0009 §4 "An item over 640 B is never cut. It becomes a pointer line"
const POINTER_LINE = // DECISIONS-r6 D6 item 1 (pointer line of compactSummary "host"; no row is "host" after D-M7-CL-1)
  'context-mode: earlier work of this session is in ctx_resume (state block) and ctx_search(scope:"session", sort:"timeline").';
const CLOSE_TAG = "</context_mode_state>"; // ADR-0009 §5 block
const EMPTY_MORE = 'more: ctx_search(queries:[], scope:"session")'; // ADR-0009 §5 block, DECISIONS-r9 M11
const openTag = (sid, upto) => `<context_mode_state session="${sid}" upto="${upto}">`; // ADR-0009 §5
// DECISIONS-r9 M10: the pointer string is exactly `#<seq> (<bytes> B) ctx_resume(seq:<seq>)`.
const POINTER_RE = /^#(\d+) \((\d+) B\) ctx_resume\(seq:(\d+)\)$/;
// DECISIONS-r9 M4 line formats; M10 pointer; ADR-0009 §5 tags and the more: line. Nothing else is rendered.
// DECISIONS-r11 (A): "decided #" is the decisions section line.
const LINE_PREFIXES = ["<context_mode_state ", "now: ", "error #", "edited ", "decided #", "asked #", "indexed ", "more: ", CLOSE_TAG];

const B = (s) => Buffer.byteLength(s, "utf8");

// One isolated HOME (the store root, resolveConfigDir) and one git repo (the project) per case, as GP10 does.
function fixture(t) {
  const repo = mkdtempSync(path.join(tmpdir(), "cm-gp6-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const home = mkdtempSync(path.join(tmpdir(), "cm-gp6-home-"));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: repo };
  const clients = [];
  t.after(() => {
    for (const c of clients) c.kill();
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  const server = async (more = {}) => {
    const c = spawnBundle(SERVER_BUNDLE, { ...env, ...more });
    clients.push(c);
    await c.request("initialize", INIT);
    return c;
  };
  // A host hook call: one hook.mjs process per event, payload shaped like the recorded fixtures
  // (e2e/fixtures/claude-code/2.1.283/*.json). Returns additionalContext, or null for allow.
  const hook = async (agent, sessionId, fields, more = {}) => {
    const payload = { session_id: sessionId, cwd: repo, ...fields };
    const r = await runHook(HOOK_BUNDLE, { agent, event: fields.hook_event_name, payload, env: { ...env, ...more } });
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout === "" ? null : JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  };
  const projectsDir = path.join(home, ".context-mode", "projects");
  const dbPath = () => path.join(projectsDir, readdirSync(projectsDir)[0], "context.db");
  return { repo, home, env, server, hook, dbPath };
}

const call = (c, name, args, meta) => c.request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
const textOf = (r) => r.content[0].text;
const linesOf = (block) => block.split("\n");

// Creates the project DB through a real tool call, then writes journal rows into its events table.
async function seedRows(f, c, rows) {
  await call(c, "ctx_index", { content: "seed", source: "gp6-seed" }, { sessionId: "gp6-seed" });
  const db = new DatabaseSync(f.dbPath());
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const worktree = db.prepare("SELECT worktree FROM events LIMIT 1").get().worktree;
    const ins = db.prepare(
      "INSERT INTO events(seq, session_id, worktree, agent, kind, tool, key, path, ok, exit_code, bytes, body, turn," +
        " sandbox_bytes, returned_bytes, created_at, accessed_at) VALUES (?, ?, ?, 'claude-code', ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, 0, 1, 1)",
    );
    db.exec("BEGIN");
    for (const r of rows) {
      const body = r.body ?? r.key ?? r.path ?? "";
      ins.run(r.seq, r.session, worktree, r.kind, r.tool ?? null, r.key ?? null, r.path ?? null, r.ok ?? 1, B(body), body, r.turn ?? 1);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

const eventsOf = (f, sid) => dumpDb(f.dbPath(), ["events"]).events.filter((e) => e.session_id === sid).sort((a, b) => a.seq - b.seq);

function assertStateBlock(text, sid) {
  assert.ok(text.startsWith(`<context_mode_state session="${sid}" upto="`), text);
  assert.ok(text.endsWith("\n" + CLOSE_TAG), text);
  assert.ok(B(text) <= STATE_BUDGET, `block is ${B(text)} B`);
}

// ADR-0009 "Golden cases": <= 2,048 B for a journal of 10,000 rows (#1022); no foreign session rows (#1274);
// an error fixed later is not listed; the same rows give identical bytes; the one measured open-error miss
// is a budget skip (DECISIONS-r6 D1): it is reported on the more: line, never a silent drop.
test("[M4] GP6/D1-open-error-budget-skip golden", async (t) => {
  const f = fixture(t);
  const c = await f.server();
  const sid = "gp6-d1";
  const rows = [];
  const special = new Set([10_995, 10_998, 10_999, 11_000]); // written below instead of a generated row
  for (let i = 0; i < 10_000; i++) {
    const seq = 1001 + i;
    if (special.has(seq)) continue;
    const turn = Math.floor(i / 10);
    switch (i % 5) {
      case 0:
        rows.push({ seq, session: sid, kind: "prompt", body: "step " + i + ": run the suite\nsecond line", turn });
        break;
      case 1: // failing runs; 400 keys, each fails 5 times
        rows.push({ seq, session: sid, kind: "cmd", tool: "ctx_execute", key: "ctx_execute:run test-" + (i % 400), ok: 0, turn });
        break;
      case 2: // a later success closes keys whose index is a multiple of 3 (impl/06 §1 step 3)
        if ((i % 400) % 3 === 0) rows.push({ seq, session: sid, kind: "cmd", tool: "ctx_execute", key: "ctx_execute:run test-" + ((i - 1) % 400), ok: 1, turn });
        else rows.push({ seq, session: sid, kind: "edit", tool: "Edit", path: "src/mod-" + (i % 300) + ".ts", turn });
        break;
      case 3:
        rows.push({ seq, session: sid, kind: "edit", tool: "Edit", path: "src/mod-" + (i % 300) + ".ts", turn });
        break;
      default:
        rows.push({ seq, session: sid, kind: "index", key: "doc-" + i, path: "doc-" + i, turn });
    }
  }
  // fixed later: fails at 10,995 and succeeds at 10,998, so it is no candidate.
  rows.push({ seq: 10_995, session: sid, kind: "toolerr", tool: "Bash", key: "Bash:fixed-later", ok: 0, turn: 999 });
  rows.push({ seq: 10_998, session: sid, kind: "toolerr", tool: "Bash", key: "Bash:fixed-later", ok: 1, turn: 999 });
  // one open error that failed once: the 5x-repeated keys outrank it (repeat bonus, ADR-0009 §3).
  rows.push({ seq: 10_999, session: sid, kind: "toolerr", tool: "Bash", key: "Bash:newest-open", ok: 0, turn: 999 });
  rows.push({ seq: 11_000, session: sid, kind: "prompt", body: "ship the release", turn: 999 });
  rows.push({ seq: 20_000, session: "gp6-foreign", kind: "toolerr", tool: "Bash", key: "Bash:foreign-row", ok: 0, turn: 999 });
  await seedRows(f, c, rows);
  assert.equal(eventsOf(f, sid).length, 10_000);

  const first = await call(c, "ctx_resume", { session: sid });
  const second = await call(c, "ctx_resume", { session: sid });
  assert.equal(first.isError, false);
  const text = textOf(first);
  assert.equal(textOf(second), text, "same rows give identical bytes");
  assertStateBlock(text, sid);
  assert.ok(text.startsWith(openTag(sid, 11_000) + "\nnow: ship the release\n"), text); // newest own seq, pinned request
  assert.ok(!text.includes("foreign-row") && !text.includes("20000"), "no foreign session rows");
  assert.ok(!text.includes("fixed-later"), "an error fixed later is not listed");
  const lines = linesOf(text);
  const errorLines = lines.filter((l) => l.startsWith("error #"));
  const more = lines.at(-2);
  assert.ok(more.startsWith("more: ctx_search(queries:["), more);
  // Budget skip (ADR-0009 §4 "An item that does not fit is skipped"; Golden cases D1): the open errors
  // are the latest failing row per key with no later success (impl/06 §1 step 3, DECISIONS-r9 M2). Each one
  // is rendered, or its line did not fit: used bytes only grow, so a skipped line is still larger than the
  // bytes left after the item lines (the more: line takes its queries from that same room, M12).
  const lastFail = new Map();
  const lastOk = new Map();
  for (const r of rows) {
    if (r.session !== sid || (r.kind !== "cmd" && r.kind !== "toolerr")) continue;
    if (r.ok === 0) lastFail.set(r.key, r);
    else lastOk.set(r.key, r.seq);
  }
  const open = [...lastFail.values()].filter((r) => (lastOk.get(r.key) ?? 0) < r.seq);
  const room = STATE_BUDGET - B(text) + (B(more) - B(EMPTY_MORE));
  let skipped = 0;
  for (const r of open) {
    const line = "error #" + r.seq + " " + r.tool + ": " + r.key; // DECISIONS-r9 M4
    if (lines.includes(line)) continue;
    skipped++;
    assert.ok(B(line) + 1 > room, line + " was dropped with " + room + " B free: a scoring bug, not a budget skip");
  }
  assert.ok(skipped > 0 && errorLines.length > 0, "the fixture must render some open errors and skip others");
  assert.equal(errorLines.length + skipped, open.length);
  checkGolden("GP6", "D1-open-error-budget-skip", normalize(first, { home: f.home, proj: f.repo }));
});

// Claude Code compactSummary:"none" (DECISIONS-r9 V9: T-CMP arm (a) failed live, D-M7-CL-1; impl/10 §1.3 note):
// SessionStart(compact) injects the full <= STATE_BUDGET block once, never the pointer line; a second
// SessionStart(compact) in the same session is throttled (impl/09 A23). ctx_resume() returns the same block.
test("[M4] GP6/compact-summary-claude-code-none", async (t) => {
  const f = fixture(t);
  const sid = "gp6-cc-none";
  assert.equal(await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "rename the config loader" }), null);
  const text = await f.hook("claude-code", sid, { hook_event_name: "SessionStart", source: "compact" });
  assert.ok(text !== null, "SessionStart(compact) delivers the block");
  assertStateBlock(text, sid);
  assert.notEqual(text, POINTER_LINE);
  assert.ok(!text.includes(POINTER_LINE), text);
  assert.ok(linesOf(text).includes("now: rename the config loader"), text);
  assert.equal(await f.hook("claude-code", sid, { hook_event_name: "SessionStart", source: "compact" }), null, "delivered once");

  const c = await f.server();
  const resumed = textOf(await call(c, "ctx_resume", {}, { sessionId: sid }));
  assertStateBlock(resumed, sid);
  assert.ok(B(resumed) <= RESUME_CAP);
  assert.ok(linesOf(resumed).includes("now: rename the config loader"), resumed);
});

// compactSummary:"none" (gemini, pending-flag delivery, ADR-0009 §6): PreCompress sets the meta
// "pending_compact:<sid>" flag; the next BeforeAgent delivers the full block once, never the pointer line.
test("[M4] GP6/compact-summary-none", async (t) => {
  const f = fixture(t);
  const sid = "gp6-none";
  assert.equal(await f.hook("gemini", sid, { hook_event_name: "BeforeAgent", prompt: "rename the config loader" }), null);
  assert.equal(await f.hook("gemini", sid, { hook_event_name: "PreCompress" }), null);
  const text = await f.hook("gemini", sid, { hook_event_name: "BeforeAgent", prompt: "go on" });
  assert.ok(text !== null, "the pending flag delivers the block");
  assertStateBlock(text, sid);
  assert.notEqual(text, POINTER_LINE);
  assert.ok(text.includes("rename the config loader"), text);
  assert.equal(await f.hook("gemini", sid, { hook_event_name: "BeforeAgent", prompt: "and again" }), null, "delivered once");
});

// ADR-0009 §4 + Golden cases: an item over 640 B becomes a pointer, and ctx_resume(seq) returns it whole.
test("[M4] GP6/resume-seq-pointer", async (t) => {
  const f = fixture(t);
  const sid = "gp6-pointer";
  const big = "p".repeat(POINTER_MIN + 60);
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: big });
  const c = await f.server();
  const state = textOf(await call(c, "ctx_resume", {}, { sessionId: sid }));
  assertStateBlock(state, sid);
  assert.ok(!state.includes(big), "an item over POINTER_MIN is never inlined");
  const pointer = linesOf(state).map((l) => POINTER_RE.exec(l)).find(Boolean);
  assert.ok(pointer, "expected a pointer line for an item over POINTER_MIN bytes: " + state);
  assert.equal(pointer[1], pointer[3]);
  assert.equal(Number(pointer[2]), B("now: " + big)); // the line's own bytes (DECISIONS-r9 M4, M10)
  const prompt = eventsOf(f, sid).find((e) => e.kind === "prompt");
  assert.equal(Number(pointer[1]), prompt.seq);
  const whole = await call(c, "ctx_resume", { seq: Number(pointer[3]) }, { sessionId: sid });
  assert.equal(whole.isError, false);
  assert.equal(textOf(whole), big, "ctx_resume(seq) returns the row whole");
});

// #1353 (D-1353-RESUME-BLANK-1): a JSON-schema client sends session:"" for the optional field;
// the built server answers with the caller's state block, the same as {}.
test("[M4] GP6/resume-blank-session-falls-back", async (t) => {
  const f = fixture(t);
  const sid = "gp6-blank";
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "blank session check" });
  const c = await f.server();
  const bare = await call(c, "ctx_resume", {}, { sessionId: sid });
  const blank = await call(c, "ctx_resume", { session: "" }, { sessionId: sid });
  assert.equal(blank.isError, false, textOf(blank));
  assertStateBlock(textOf(blank), sid);
  // Each call adds its own journal row, so only upto differs between the two replies.
  const body = (r) => textOf(r).replace(/ upto="\d+">/, ">");
  assert.equal(body(blank), body(bare));
  assert.ok(textOf(blank).includes("now: blank session check"), textOf(blank));
});

// Golden cases: not the user role (#1263), bare tool names (#1028), no "directive" text (#911, #1259).
test("[M4] GP6/code-echo-default", async (t) => {
  const f = fixture(t);
  const sid = "gp6-echo";
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "fix the login test" });
  const post = (tool_name, tool_input, tool_response) => f.hook("claude-code", sid, { hook_event_name: "PostToolUse", tool_name, tool_input, tool_response });
  await post("Bash", { command: "npm test -- login" }, { is_error: true, stdout: "", stderr: "1 failing" });
  await post("Edit", { file_path: "src/login.ts", old_string: "a", new_string: "b" }, { filePath: "src/login.ts" });
  await post("Write", { file_path: "src/session.ts", content: "x" }, { filePath: "src/session.ts" });
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "now run it again" });
  const c = await f.server();
  const state = textOf(await call(c, "ctx_resume", {}, { sessionId: sid }));
  assertStateBlock(state, sid);
  assert.ok(!/^\s*(Write|Edit|Bash)\s*$/m.test(state), state);
  for (const l of linesOf(state)) {
    assert.ok(LINE_PREFIXES.some((p) => l.startsWith(p)) || POINTER_RE.test(l), "undocumented line: " + l);
  }
  assert.ok(linesOf(state).includes("edited src/login.ts x1") && linesOf(state).includes("edited src/session.ts x1"), state);
});

// D-WRAPPED-PROMPT-1: a runtime that sends its rules in front of the message must not become what the person asked.
test("[M4] GP6/wrapped-prompt: the state names the person's words, not the runtime's text", async (t) => {
  const f = fixture(t);
  const sid = "gp6-wrapped";
  const rules = "[CURRENT DATE] today\n[RULES]\n" + "Never call the zebra tool first.\n".repeat(200);
  const prompt = rules + "[CURRENT USER REQUEST -- respond to this]\n[from: desk]\nfix the login test";
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt });
  const c = await f.server();
  const state = textOf(await call(c, "ctx_resume", {}, { sessionId: sid }));
  assert.ok(linesOf(state).includes("now: fix the login test"), state);
  assert.ok(!state.includes("zebra") && !state.includes("CURRENT"), state);
});

// D-SAVE-SHOWN-WHOLE-1: what the agent got whole must still be found after the conversation is summarized.
test("[M4] GP6/shown-whole-is-saved: a 6 KB result is not shortened and is found again after compaction", async (t) => {
  const f = fixture(t);
  const sid = "gp6-shown-whole";
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "run the tests" });
  const stdout = "ok a suite that passes\n".repeat(250) + "quokka suite: 4 failed\n" + "ok one more suite\n".repeat(20);
  assert.ok(B(stdout) > 4096 && B(stdout) < 8192, String(B(stdout)));
  const shown = await f.hook("claude-code", sid, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout, stderr: "", interrupted: false } });
  assert.equal(shown, null, "the agent gets the whole result");
  await f.hook("claude-code", sid, { hook_event_name: "SessionStart", source: "compact" });
  const recall = await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "what did the quokka suite say" });
  assert.ok(recall.includes("quokka suite: 4 failed"), recall);
  const c = await f.server();
  const hit = textOf(await call(c, "ctx_search", { queries: ["quokka"] }, { sessionId: sid }));
  assert.ok(hit.includes("quokka suite: 4 failed"), hit);
});

test("[M4] GP6/save-and-shorten-sizes: a result is saved once over 4,096 bytes and shortened over 8,192", async (t) => {
  for (const [size, saved, shortened] of [[4096, 0, false], [4097, 1, false], [8192, 1, false], [8193, 1, true]]) {
    const f = fixture(t);
    const line = "a line of the build log\n";
    const stdout = (line.repeat(400) + "x".repeat(size)).slice(-size);
    const payload = { session_id: "gp6-size", cwd: f.repo, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "make" }, tool_response: { stdout, stderr: "", interrupted: false } };
    const r = await runHook(HOOK_BUNDLE, { agent: "claude-code", event: "PostToolUse", payload, env: f.env });
    assert.equal(r.stdout !== "", shortened, `${size} bytes: shortened`);
    const db = new DatabaseSync(f.dbPath(), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM sources").get().n, saved, `${size} bytes: saved`);
      assert.deepEqual({ ...db.prepare("SELECT kind, bytes FROM events").get() }, { kind: "cmd", bytes: size });
    } finally {
      db.close();
    }
  }
});

// One-slot scenario: the pinned line plus exactly one of the two candidate lines fit; both together miss by
// 1 byte. The session id pads the open tag to that size (budget = STATE_BUDGET minus the open tag, the close
// tag, the empty more: line and their newlines; DECISIONS-r9 M12).
function oneSlotSid(prefix, upto, pinnedLine, lineA, lineB) {
  const fixed = 1 + B(EMPTY_MORE) + 1 + B(CLOSE_TAG);
  const tagBytes = STATE_BUDGET - fixed - (B(pinnedLine) + 1) - (B(lineA) + 1 + B(lineB) + 1 - 1);
  const pad = tagBytes - B(openTag(prefix, upto));
  assert.ok(pad >= 0, "scenario does not fit");
  return prefix + "s".repeat(pad);
}

const keyOfBytes = (prefix, bytes, lead) => lead + "k".repeat(bytes - B(prefix) - B(lead));

// WEIGHT polarity (ADR-0009 §3: open error 900 · prompt 500 · edit 400 · index 200; impl/06 §3 ratio =
// score / bytes, ties to the higher seq, DECISIONS-r9 M25). Read through what render selects:
//  (a) equal bytes, the index row newer: the open error still takes the one slot (900 > 200);
//  (b)/(c) error 450 B vs earlier request 250 B is an exact ratio tie only if toolerr:prompt = 900:500,
//      so the newer one must win both ways round (a weight of 899 or 901 flips one of them).
test("[M4] GP6/priority-polarity", async (t) => {
  const f = fixture(t);
  const c = await f.server();
  const pinned = "now: go";
  const scenarios = [];
  const errLine = (seq, len) => {
    const head = "error #" + seq + " ctx_execute: ";
    const key = keyOfBytes(head, len, "ctx_execute:e" + seq + "-");
    return { line: head + key, key };
  };
  { // (a) open error (seq 10) vs indexed source (seq 11), 300 B each
    const e = errLine(10, 300);
    const idxKey = keyOfBytes("indexed ", 300, "doc-11-");
    const sid = oneSlotSid("gp6-pa-", 12, pinned, e.line, "indexed " + idxKey);
    scenarios.push({ sid, win: e.line, lose: "indexed " + idxKey, rows: [
      { seq: 10, session: sid, kind: "cmd", tool: "ctx_execute", key: e.key, ok: 0 },
      { seq: 11, session: sid, kind: "index", key: idxKey, path: idxKey },
      { seq: 12, session: sid, kind: "prompt", body: "go" },
    ] });
  }
  { // (b) open error (seq 20, 450 B) vs earlier request (seq 21, 250 B): tie, the newer request wins
    const e = errLine(20, 450);
    const asked = "asked #21: " + "q".repeat(250 - B("asked #21: "));
    const sid = oneSlotSid("gp6-pb-", 22, pinned, e.line, asked);
    scenarios.push({ sid, win: asked, lose: e.line, rows: [
      { seq: 20, session: sid, kind: "cmd", tool: "ctx_execute", key: e.key, ok: 0 },
      { seq: 21, session: sid, kind: "prompt", body: asked.slice(B("asked #21: ")) },
      { seq: 22, session: sid, kind: "prompt", body: "go" },
    ] });
  }
  { // (c) earlier request (seq 30, 250 B) vs open error (seq 31, 450 B): tie, the newer error wins
    const e = errLine(31, 450);
    const asked = "asked #30: " + "q".repeat(250 - B("asked #30: "));
    const sid = oneSlotSid("gp6-pc-", 32, pinned, e.line, asked);
    scenarios.push({ sid, win: e.line, lose: asked, rows: [
      { seq: 30, session: sid, kind: "prompt", body: asked.slice(B("asked #30: ")) },
      { seq: 31, session: sid, kind: "cmd", tool: "ctx_execute", key: e.key, ok: 0 },
      { seq: 32, session: sid, kind: "prompt", body: "go" },
    ] });
  }
  await seedRows(f, c, scenarios.flatMap((s) => s.rows));
  for (const s of scenarios) {
    const text = textOf(await call(c, "ctx_resume", { session: s.sid }));
    assertStateBlock(text, s.sid);
    assert.equal(B(text) <= STATE_BUDGET, true);
    const lines = linesOf(text);
    assert.ok(lines.includes(pinned), text);
    assert.ok(lines.includes(s.win), s.sid.slice(0, 7) + ": expected the winning line");
    assert.ok(!lines.includes(s.lose), s.sid.slice(0, 7) + ": the losing line must be skipped");
  }
});

// A multi-byte code point at a line or budget edge is never split (no lone surrogate, no U+FFFD).
test("[M4] GP6/sessionstart-surrogate-safe-truncation", async (t) => {
  const f = fixture(t);
  const sid = "gp6-surrogate";
  const emoji = "\u{1F600}".repeat(400); // 4 bytes/char UTF-8
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "\u{1F600}".repeat(170) }); // 680 B: pointer
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "\u{1F600}".repeat(158) }); // 632 B: inline
  const c = await f.server();
  await call(c, "ctx_index", { content: emoji, source: "gp6-surrogate" }, { sessionId: sid });
  const state = textOf(await call(c, "ctx_resume", {}, { sessionId: sid }));
  assertStateBlock(state, sid);
  assert.ok(state.isWellFormed(), "no lone surrogate");
  assert.equal(Buffer.from(state, "utf8").toString("utf8"), state);
  assert.ok(!/�/.test(state), "no replacement char from a split surrogate pair");
  assert.ok(linesOf(state).includes("now: " + "\u{1F600}".repeat(158)), "a line under POINTER_MIN is whole");
});

// impl/09 §4.4: mid-session (no compact signal at all), no compaction hint is injected.
test("[M4] GP6/no-resume-hint-mid-session", async (t) => {
  const f = fixture(t);
  assert.equal(await f.hook("claude-code", "gp6-mid", { hook_event_name: "UserPromptSubmit", prompt: "hi" }), null);
  assert.equal(await f.hook("gemini", "gp6-mid-g", { hook_event_name: "BeforeAgent", prompt: "hi" }), null);
});

// D-FU-GCH-2: Gemini has no SessionStart hook (D-FU-GCH-1), so the resume hint rides the first BeforeAgent of a
// session, once, keyed by the payload session id, and only when this worktree already holds a Gemini journal row.
test("[M4] GP6/gemini-resume-hint-first-turn-only", async (t) => {
  const f = fixture(t);
  const HINT = "This session may have run before. Call mcp_context-mode_ctx_resume for a summary of what happened.";
  const turn = (sid, prompt) => f.hook("gemini", sid, { hook_event_name: "BeforeAgent", prompt });
  assert.equal(await turn("gp6-g-seed", "first ever prompt"), null, "nothing to resume: no hint");
  assert.equal(await turn("gp6-g-seed", "second prompt"), null, "mid-session: no hint");
  assert.equal(await turn("gp6-g-one", "pick up the work"), HINT, "new session, rows to resume: first turn gets the hint");
  assert.equal(await turn("gp6-g-one", "go on"), null, "second turn of the same session: no hint");
  assert.equal(await turn("gp6-g-one", "and on"), null, "third turn of the same session: no hint");
  assert.equal(await turn("gp6-g-two", "again"), HINT, "another new session: first turn gets the hint");
  assert.equal(await turn("gp6-g-two", "more"), null, "its second turn: no hint");
});

// ADR-0009 §8.2 decision tag, rule 1: an answered AskUserQuestion writes "Q: <question> → A: <label>".
test("[M4] GP6/decision-askuserquestion-answer", async (t) => {
  const f = fixture(t);
  const sid = "gp6-ask";
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "deploy?" });
  await f.hook("claude-code", sid, {
    hook_event_name: "PostToolUse",
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "Deploy now?", options: [{ label: "Yes" }, { label: "No" }] }] },
    tool_response: { answers: [{ question: "Deploy now?", label: "Yes" }] },
  });
  const decisions = eventsOf(f, sid).filter((e) => e.kind === "decision");
  assert.deepEqual(decisions.map((e) => [e.key, e.body]), [["Deploy now?", "Q: Deploy now? → A: Yes"]]);
  const c = await f.server();
  const hits = textOf(await call(c, "ctx_search", { queries: [], source: "decision" }, { sessionId: sid }));
  assert.ok(hits.includes("Q: Deploy now? → A: Yes"), hits);
});

// ADR-0009 §8.2 rule 2: the next prompt equals one offered option label -> "A: <label>\nref: #<seq>", where
// <seq> is the journal seq of the turn that offered the options.
test("[M4] GP6/decision-option-echo-ref-seq", async (t) => {
  const f = fixture(t);
  const sid = "gp6-echo-ref";
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "what next?" });
  await f.hook("claude-code", sid, {
    hook_event_name: "PostToolUse",
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "Next step?", options: [{ label: "Ship it" }, { label: "Wait" }] }] },
    tool_response: "The user has not answered yet.",
  });
  const offeredAt = eventsOf(f, sid).find((e) => e.kind === "prompt").seq;
  assert.equal(eventsOf(f, sid).filter((e) => e.kind === "decision").length, 0, "an unanswered call writes no row");
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "  ship IT " });
  const decisions = eventsOf(f, sid).filter((e) => e.kind === "decision");
  assert.deepEqual(decisions.map((e) => [e.key, e.body]), [["option", "A: Ship it\nref: #" + offeredAt]]);
});

// ADR-0009 §8.2: prose that sounds like a decision writes no row (fail-safe, #856).
test("[M4] GP6/decision-prose-no-row", async (t) => {
  const f = fixture(t);
  const sid = "gp6-prose";
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "let's go with the blue button, decision made" });
  assert.equal(eventsOf(f, sid).filter((e) => e.kind === "decision").length, 0);
  const c = await f.server();
  const hits = textOf(await call(c, "ctx_search", { queries: [], source: "decision" }, { sessionId: sid }));
  assert.ok(!hits.includes("blue button"), hits);
});

// ADR-0009 §3 (DECISIONS-r9 F2/F8) as amended by DECISIONS-r11 (A), D-FU-CMP-PUSH-1: a decision row is the
// decisions section of the state block (it was never a candidate before).
test("[M7] GP6/decision-in-decisions-section", async (t) => {
  const f = fixture(t);
  const sid = "gp6-never";
  await f.hook("claude-code", sid, { hook_event_name: "UserPromptSubmit", prompt: "deploy?" });
  await f.hook("claude-code", sid, {
    hook_event_name: "PostToolUse",
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "Deploy now?", options: [{ label: "Yes" }] }] },
    tool_response: { answers: [{ question: "Deploy now?", label: "Yes" }] },
  });
  const decision = eventsOf(f, sid).find((e) => e.kind === "decision");
  assert.ok(decision, "the decision row exists");
  const c = await f.server();
  const state = textOf(await call(c, "ctx_resume", { session: sid }));
  assert.ok(state.startsWith(openTag(sid, decision.seq) + "\n"), state); // the row is read (newest seq) ...
  // ... and rendered as the decisions line (DECISIONS-r11 A supersedes DECISIONS-r6 D3, D-FU-CMP-PUSH-1)
  assert.ok(linesOf(state).includes("decided #" + decision.seq + ": Q: Deploy now? → A: Yes"), state);
  assert.ok(linesOf(state).includes("now: deploy?"), state);
});

// D-SF-LINE-TABLES-1: fork builds 2.2.2-sf kept each session's lines in a table of its own, which recall does not read.
test("[M5] GP6/old-line-tables: lines an older build kept in per-session tables are moved once and recalled", async (t) => {
  const f = fixture(t);
  const sid = "gp6-old-lines";
  const first = await f.server();
  const big = (word) => Array.from({ length: 300 }, (_, i) => `${word} line ${i}`).join("\n");
  await call(first, "ctx_index", { content: big("plain"), source: "gp6-one" }, { sessionId: sid });
  await call(first, "ctx_index", { content: big("other"), source: "gp6-two" }, { sessionId: "gp6-old-lines-2" });
  first.kill();

  const marker = "The zanzibar quokka deploy failed because the marmalade certificate expired on the turnstile host.";
  const tables = ["lu_0123456789abcdef01234567", "lu_fedcba9876543210fedcba98"];
  let db = new DatabaseSync(f.dbPath());
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("DELETE FROM line_units; UPDATE sources SET unit_lo = NULL, unit_hi = NULL");
  const source = (label) => db.prepare("SELECT id FROM sources WHERE label = ?").get(label).id;
  const old = [[tables[0], source("gp6-one"), sid, [...Array.from({ length: 400 }, (_, i) => `filler row ${i} about nothing`), marker, "omega last line"]], [tables[1], source("gp6-two"), "gp6-old-lines-2", ["beta one", "beta two"]]];
  for (const [table, id, , bodies] of old) {
    db.exec(`CREATE VIRTUAL TABLE "${table}" USING fts5(body, source_id UNINDEXED, ord UNINDEXED, tokenize = 'porter unicode61 remove_diacritics 2')`);
    bodies.forEach((body, ord) => db.prepare(`INSERT INTO "${table}"(body, source_id, ord) VALUES (?, ?, ?)`).run(body, id, ord));
  }
  db.exec("CREATE TABLE lu_notes(x)"); // not ours: the name is not 24 hex digits
  db.close();

  const prompt = { hook_event_name: "UserPromptSubmit", prompt: "why did the zanzibar quokka deploy fail with the marmalade certificate on the turnstile host" };
  // Recall answers only after a compaction, because until then the host still has the text itself.
  await f.hook("claude-code", sid, { hook_event_name: "SessionStart", source: "compact" });
  assert.equal((await f.hook("claude-code", sid, prompt) ?? "").includes(marker), false, "the line is not reachable before the move");

  const expected = old.flatMap(([, id, session, bodies]) => bodies.map((body, ord) => [id, session, ord, body]));
  const moved = () => {
    const h = new DatabaseSync(f.dbPath(), { readOnly: true });
    try {
      const ids = old.map(([, id]) => id).join(", ");
      return {
        rows: h.prepare(`SELECT source_id, session_id, ord, body FROM line_units WHERE source_id IN (${ids}) ORDER BY source_id, ord`).all().map((r) => [r.source_id, r.session_id, r.ord, r.body]),
        ranges: h.prepare(`SELECT id, unit_hi - unit_lo + 1 AS n FROM sources WHERE id IN (${ids}) ORDER BY id`).all().map((r) => [r.id, r.n]),
        left: h.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'lu_*' ORDER BY name").all().map((r) => r.name),
      };
    } finally {
      h.close();
    }
  };
  for (const label of ["gp6-three", "gp6-four"]) { // the second server must find nothing left to move
    const c = await f.server();
    await call(c, "ctx_index", { content: "after", source: label }, { sessionId: "gp6-later" });
    c.kill();
    assert.deepEqual(moved(), { rows: expected, ranges: old.map(([, id, , bodies]) => [id, bodies.length]), left: ["lu_notes"] }, label);
  }
  assert.ok((await f.hook("claude-code", sid, prompt) ?? "").includes(marker), "the prompt hook recalls the old line");
});

// A host that restarts Claude Code gives the same chat a new session id, and names the chat in CONTEXT_MODE_CHAT_ID.
const chat = (name) => ({ CONTEXT_MODE_CHAT_ID: name });
const START = (source) => ({ hook_event_name: "SessionStart", source });
const ASK = (prompt) => ({ hook_event_name: "UserPromptSubmit", prompt });
const earlier = (text) => linesOf(text).filter((l) => l.startsWith("asked #")).map((l) => l.replace(/^asked #\d+: /, ""));

test("[M5] GP6/chat-name-through-restart: words from before a restart come back under the new session id", async (t) => {
  const f = fixture(t);
  await f.hook("claude-code", "first-id", ASK("keep the release folder untouched"), chat("chat-a"));
  await f.hook("claude-code", "second-id", START("resume"), chat("chat-a"));
  await f.hook("claude-code", "second-id", ASK("fix the login test"), chat("chat-a"));
  const text = await f.hook("claude-code", "second-id", START("compact"), chat("chat-a"));
  assertStateBlock(text, "chat-a");
  assert.ok(linesOf(text).includes("now: fix the login test"), text);
  assert.deepEqual(earlier(text), ["keep the release folder untouched"], text);

  // The server belongs to the same chat, whatever session id Claude Code gives it.
  const c = await f.server({ ...chat("chat-a"), CLAUDE_CODE_SESSION_ID: "second-id" });
  const resumed = textOf(await call(c, "ctx_resume", {}));
  assertStateBlock(resumed, "chat-a");
  assert.deepEqual(earlier(resumed), ["keep the release folder untouched"], resumed);
});

test("[M5] GP6/chat-name-keeps-chats-apart: no name, or another name, shares nothing", async (t) => {
  const f = fixture(t);
  await f.hook("claude-code", "id-1", ASK("words of no name"));
  await f.hook("claude-code", "id-1", ASK("words of chat a"), chat("chat-a"));
  await f.hook("claude-code", "id-2", ASK("words of chat b"), chat("chat-b"));
  await f.hook("claude-code", "id-3", ASK("words of another session"));
  const block = async (id, more) => linesOf(await f.hook("claude-code", id, START("compact"), more)).filter((l) => /^(now|asked)/.test(l));
  assert.deepEqual(await block("id-1", {}), ["now: words of no name"]);
  assert.deepEqual(await block("id-1", chat("chat-a")), ["now: words of chat a"]);
  assert.deepEqual(await block("id-1", chat("chat-b")), ["now: words of chat b"]);
  assert.deepEqual(await block("id-3", {}), ["now: words of another session"]);
});

test("[M5] GP6/chat-name-not-usable: the session id is used and the fault is logged", async (t) => {
  for (const name of ["two words", "line\nbreak", "a".repeat(201)]) {
    const f = fixture(t);
    await f.hook("claude-code", "real-id", ASK("fix the login test"), chat(name));
    assert.deepEqual(eventsOf(f, "real-id").map((e) => e.body), ["fix the login test"], name);
    const log = readFileSync(path.join(f.home, ".context-mode", "hook-errors.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => l.label), ["BAD_CHAT_ID"], name);
  }
});

test("[M5] GP6/chat-name-fresh-start: an empty conversation of a known chat gets its hint and its earlier rows", async (t) => {
  const f = fixture(t);
  const ask = ASK("the marmalade certificate broke the turnstile deploy on the zanzibar host");
  const hint = await f.hook("claude-code", "first-id", START("startup"), chat("chat-a"));
  assert.match(hint, /ctx_resume/);
  await f.hook("claude-code", "first-id", ask, chat("chat-a"));
  const c = await f.server();
  const other = (i) => ({ seq: 100 + i, session: "chat-a", kind: "prompt", body: `tidy module number ${i} and rename its helper` });
  await seedRows(f, c, Array.from({ length: 40 }, (_, i) => other(i)));
  // The same conversation goes on: what was said is still in front of the model, so nothing is recalled.
  await f.hook("claude-code", "second-id", START("resume"), chat("chat-a"));
  assert.equal(await f.hook("claude-code", "second-id", ask, chat("chat-a")), null);
  assert.match(await f.hook("claude-code", "third-id", START("startup"), chat("chat-a")), /ctx_resume/);
  const recalled = await f.hook("claude-code", "third-id", ASK("why did the turnstile deploy with the marmalade certificate fail on zanzibar"), chat("chat-a"));
  assert.match(recalled ?? "", /marmalade certificate broke/);
});

test("[M5] GP6/chat-name-not-inherited: a program started from the chat does not get the chat's name", async (t) => {
  const f = fixture(t);
  const envFile = path.join(f.home, "shell-env.sh");
  writeFileSync(envFile, "export KEPT=yes\n");
  await f.hook("claude-code", "first-id", START("startup"), { ...chat("chat-a"), CLAUDE_ENV_FILE: envFile });
  const shell = execFileSync("sh", ["-c", `. "${envFile}"; echo "$KEPT:\${CONTEXT_MODE_CHAT_ID-none}"`], { env: { ...process.env, ...chat("chat-a") }, encoding: "utf8" });
  assert.equal(shell.trim(), "yes:none");
  const c = await f.server(chat("chat-a"));
  const run = textOf(await call(c, "ctx_execute", { language: "shell", code: 'echo "${CONTEXT_MODE_CHAT_ID-none}"' }));
  assert.equal(run.trim(), "none");
});

test("[M5] GP6/chat-name-host-result-file: a result Claude Code saved under its own session id is still read", async (t) => {
  const f = fixture(t);
  const dir = path.join(f.home, ".claude", "projects", "p", "real-id", "tool-results");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "out.txt");
  const whole = Array.from({ length: 900 }, (_, i) => `line ${i} of the saved output`).join("\n") + "\nthe-last-line-marker";
  writeFileSync(file, whole);
  await f.hook("claude-code", "real-id", {
    hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "make report" },
    tool_response: { stdout: whole.slice(0, 2000), stderr: "", interrupted: false, persistedOutputPath: file, persistedOutputSize: whole.length },
  }, { ...chat("chat-a"), CLAUDE_CONFIG_DIR: path.join(f.home, ".claude") });
  const db = new DatabaseSync(f.dbPath(), { readOnly: true });
  try {
    const found = db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE chunks MATCH '\"last line marker\"'").get().n;
    assert.ok(found > 0, "the end of the saved file is searchable");
  } finally {
    db.close();
  }
});

// Claude Code sends a background task's notice as a prompt. Nobody typed it.
test("[M5] GP6/task-notice-not-a-request: a notice is no request, and a person's quote of one is", async (t) => {
  const f = fixture(t);
  const notice = "<task-notification>\n<task-id>b1</task-id>\n<summary>Background command \"wait\" completed (exit code 0)</summary>\n</task-notification>";
  await f.hook("claude-code", "s1", ASK("fix the login test"));
  assert.equal(await f.hook("claude-code", "s1", ASK(notice)), null);
  assert.deepEqual(eventsOf(f, "s1").map((e) => e.body), ["fix the login test"]);
  await f.hook("claude-code", "s1", ASK(`why did I get ${notice}`));
  assert.deepEqual(eventsOf(f, "s1").map((e) => e.body), ["fix the login test", `why did I get ${notice}`]);
});

// A host that wraps and sends messages tells who wrote each one in the file it names in CONTEXT_MODE_TURNS.
function turnsOf(f, name) {
  const file = path.join(f.home, `${name}.turns.jsonl`);
  writeFileSync(file, "");
  const add = (line) => appendFileSync(file, JSON.stringify({ v: 1, chat: name, ...line }) + "\n");
  let n = 0;
  return {
    file,
    env: { ...chat(name), CONTEXT_MODE_TURNS: file },
    became: (of, state) => add({ of, state }),
    // The words of `writer` stand between the host's own text.
    record(writer, words, { before = "[RULES] be brief ☃\n", after = "\n(a note)", ...more } = {}) {
      const prompt = before + words + after;
      const id = `m${++n}`;
      add({ id, sha256: createHash("sha256").update(prompt).digest("hex"), writer, ranges: [{ start: B(before), end: B(before + words) }], ...more });
      return { id, prompt };
    },
  };
}
const faults = (f) => {
  const file = path.join(f.home, ".context-mode", "hook-errors.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).label) : [];
};
const requests = async (f, t, sid = "s1") => linesOf(await f.hook("claude-code", sid, START("compact"), t.env)).filter((l) => /^(now|asked|writer)/.test(l)).map((l) => l.replace(/ #\d+/, ""));
const send = async (f, t, writer, words, more) => {
  const m = t.record(writer, words, more);
  const reply = await f.hook("claude-code", "s1", ASK(m.prompt), t.env);
  return { ...m, reply };
};

test("[M5] GP6/writer-person-and-host: only the person's own words are a request", async (t) => {
  const f = fixture(t);
  const turns = turnsOf(f, "chat-a");
  await send(f, turns, "person", "fix the lögin test 🙂");
  await send(f, turns, "host", "a helper finished its work");
  // Sent during work: no text of the host around it.
  await send(f, turns, "person", "keep the release folder", { before: "", after: "" });
  await send(f, turns, "host", "go on, the last turn was cut off");
  assert.deepEqual(eventsOf(f, "chat-a").map((e) => [e.tool, e.body]), [
    ["person", "fix the lögin test 🙂"], ["host", "a helper finished its work"],
    ["person", "keep the release folder"], ["host", "go on, the last turn was cut off"],
  ]);
  assert.deepEqual(await requests(f, turns), ["now: keep the release folder", "asked: fix the lögin test 🙂"]);
  assert.deepEqual(faults(f), []);
  const c = await f.server(turns.env);
  const timeline = textOf(await call(c, "ctx_search", { queries: [""], sort: "timeline", scope: "session" }));
  assert.match(timeline, /prompt by host/);
});

test("[M5] GP6/writer-host-starts-no-search: a notice brings no old lines back, and is not one", async (t) => {
  const f = fixture(t);
  const c = await f.server();
  const words = "the marmalade certificate broke the turnstile deploy on the zanzibar host";
  await seedRows(f, c, [
    { seq: 100, session: "older", kind: "cmd", body: words },
    ...Array.from({ length: 40 }, (_, i) => ({ seq: 101 + i, session: "older", kind: "cmd", body: `tidy module number ${i} and rename its helper` })),
  ]);
  const turns = turnsOf(f, "chat-a");
  // Recall answers only after a summary, because until then the host still has the text itself.
  await send(f, turns, "person", "begin");
  await requests(f, turns);
  assert.equal((await send(f, turns, "host", words)).reply, null);
  const { reply } = await send(f, turns, "person", "why did the marmalade certificate break the turnstile deploy on zanzibar");
  assert.match(reply ?? "", /#100 cmd/);
  assert.doesNotMatch(reply, /prompt/);
});

test("[M5] GP6/writer-unknown: a message without a line sets no task, is still listed, and the fault is logged", async (t) => {
  const f = fixture(t);
  const turns = turnsOf(f, "chat-a");
  await send(f, turns, "person", "fix the login test");
  await f.hook("claude-code", "s1", ASK("words the host did not mark"), turns.env);
  await send(f, turns, "robot", "words of a new kind of writer");
  await send(f, turns, "person", "cut in a letter ☃", { ranges: [{ start: 0, end: 18 }] });
  assert.deepEqual(await requests(f, turns), [
    "now: fix the login test", "writer not known: words the host did not mark", "writer not known: words of a new kind of writer",
    "writer not known: [RULES] be brief ☃",
  ]);
  assert.deepEqual(faults(f), ["NO_TURN_RECORD", "UNKNOWN_WRITER", "NO_TURN_RECORD"]);
});

test("[M5] GP6/writer-withdrawn-and-stopped: a request taken back is gone, one stopped later is not", async (t) => {
  const f = fixture(t);
  const turns = turnsOf(f, "chat-a");
  const first = await send(f, turns, "person", "delete the old branches");
  turns.became(first.id, "stopped");
  const second = await send(f, turns, "person", "carry out the plan");
  turns.became(second.id, "withdrawn");
  assert.deepEqual(await requests(f, turns), ["now: (stopped) delete the old branches"]);
  await send(f, turns, "person", "show me the plan");
  turns.became(second.id, "withdrawn");
  turns.became("m999", "withdrawn");
  assert.deepEqual(await requests(f, turns), ["now: show me the plan", "asked: (stopped) delete the old branches"]);
  assert.equal(eventsOf(f, "chat-a").length, 3, "the words taken back are still saved");
  const c = await f.server(turns.env);
  const resumed = textOf(await call(c, "ctx_resume", {}));
  assert.match(resumed, /now: show me the plan/);
  assert.doesNotMatch(resumed, /carry out the plan/);
});

test("[M5] GP6/writer-same-words-twice: each message keeps its own line, also when both wait", async (t) => {
  const f = fixture(t);
  const turns = turnsOf(f, "chat-a");
  const lines = ["host", "person"].map((writer) => turns.record(writer, "go on"));
  for (const m of lines) await f.hook("claude-code", "s1", ASK(m.prompt), turns.env);
  assert.deepEqual(eventsOf(f, "chat-a").map((e) => [e.tool, e.call_id]), [["host", "m1"], ["person", "m2"]]);
  assert.deepEqual(await requests(f, turns), ["now: go on"]);
});

test("[M5] GP6/writer-sent-again: words taken back before they arrived do not take the next ones with them", async (t) => {
  const f = fixture(t);
  const turns = turnsOf(f, "chat-a");
  // Neither of the first two reached Claude Code: one was taken back, one was never delivered.
  turns.became(turns.record("person", "deploy it").id, "withdrawn");
  turns.record("host", "deploy it now");
  await send(f, turns, "person", "deploy it");
  await send(f, turns, "person", "wait for the tests");
  await send(f, turns, "person", "deploy it now");
  assert.deepEqual(eventsOf(f, "chat-a").map((e) => [e.tool, e.ok, e.call_id]), [["person", 1, "m3"], ["person", 1, "m4"], ["person", 1, "m5"]]);
  assert.deepEqual(await requests(f, turns), ["now: deploy it now", "asked: deploy it", "asked: wait for the tests"]);
  // Taken back while it was on its way, and it arrives all the same.
  const late = turns.record("person", "drop the table");
  turns.became(late.id, "withdrawn");
  await f.hook("claude-code", "s1", ASK(late.prompt), turns.env);
  assert.equal((await requests(f, turns))[0], "now: deploy it now");
});

test("[M5] GP6/writer-busy-store: a message is kept while another program holds the store", async (t) => {
  const f = fixture(t);
  const turns = turnsOf(f, "chat-a");
  const first = await send(f, turns, "person", "go on");
  turns.became(first.id, "stopped");
  const db = new DatabaseSync(f.dbPath());
  db.exec("BEGIN IMMEDIATE");
  await send(f, turns, "person", "delete nothing please");
  await send(f, turns, "person", "go on");
  db.exec("ROLLBACK");
  db.close();
  await send(f, turns, "person", "go on");
  assert.deepEqual(eventsOf(f, "chat-a").map((e) => [e.body, e.call_id, e.exit_code]), [
    ["go on", "m1", 130], ["delete nothing please", "m2", null], ["go on", "m3", null], ["go on", "m4", null],
  ]);
});

test("[M5] GP6/writer-many-unknown: messages of unknown writers do not empty the person's task", async (t) => {
  const f = fixture(t);
  const c = await f.server();
  const turns = turnsOf(f, "chat-a");
  await send(f, turns, "person", "fix the parser");
  await seedRows(f, c, Array.from({ length: 90 }, (_, i) => ({ seq: 100 + i, session: "chat-a", kind: "prompt", tool: "unknown", body: `unmarked ${i}` })));
  const text = await f.hook("claude-code", "s1", START("compact"), turns.env);
  assert.ok(linesOf(text).includes("now: fix the parser"), text);
  assert.match(text, /writer not known #189: unmarked 89/);
});

test("[M5] GP6/writer-lines-of-others: another chat's line, a broken line or no chat name count for nothing", async (t) => {
  const f = fixture(t);
  const turns = turnsOf(f, "chat-a");
  const { prompt } = turns.record("host", "fix the login test", { chat: "chat-b" });
  await f.hook("claude-code", "s1", ASK(prompt), turns.env);
  const good = turns.record("person", "show the plan");
  appendFileSync(turns.file, '{"v":1,"chat":"chat-a","id":"cut off');
  await f.hook("claude-code", "s1", ASK(good.prompt), turns.env);
  assert.deepEqual(eventsOf(f, "chat-a").map((e) => e.tool), ["unknown", "person"]);
  await f.hook("claude-code", "s9", ASK("plain words"), { CONTEXT_MODE_TURNS: turns.file });
  assert.deepEqual(eventsOf(f, "s9").map((e) => [e.tool, e.body]), [[null, "plain words"]]);
  await f.hook("claude-code", "s1", ASK("words in a lost file"), { ...turns.env, CONTEXT_MODE_TURNS: path.join(f.home, "missing") });
  assert.deepEqual(faults(f), ["NO_TURN_RECORD", "NO_TURN_RECORD"]);
});
