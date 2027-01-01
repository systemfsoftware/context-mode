// ADR-0013 (release automation), ADR-0014 (issue forms), ADR-0015 (README and repo cleanup): repo shape, gates, workflows, docs facts.
// One file per ADR area (docs/architecture/TEST-LAYOUT.md, ADR-0024); a fix adds its red test here.
import { describe, test } from "node:test";
import { CONC } from "./_lib/concurrency.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { HOOK_WORDS, LINE_PREFIX, agentRows, checkAgentLines, renderAgentBlocks, renderAgentLines, writeAgentLines } from "../build/readme-agents.mjs";
import { HOST_WAITS_MS, installWithRetry, missingPackages, registryFault, retryHostInstall, ompAssetName, sha256For, installOmpFromRelease, OMP_RELEASE_BASE, addToGithubPath } from "../scripts/ci-install.mjs";
import { ADAPTERS } from "../src/adapters/table.ts";
import { AGENT_IDS } from "../src/core/contracts/agents.ts";
import { DOCTOR_CHECK_ORDER, REPORT_CAP, REPORT_SOURCE_LABEL } from "../src/core/contracts/constants.ts";

// Sections are independent: own temp dirs or read-only reads of the repo; none changes process.env or the cwd, so they run concurrently.
// One dated DEVIATIONS row per README change, and it quotes the owner.
function datedRow(id, quote) {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs/architecture/modules/DEVIATIONS.md");
  const rows = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("| 2026-") && l.includes(`(${id})`));
  assert.equal(rows.length, 1, `modules/DEVIATIONS.md has one ${id} row`);
  assert.ok(rows[0].includes(quote), `the ${id} row quotes the owner`);
}

// D-TIC-README-2: the README and docs/tools.md show real tool calls the way the agent terminal shows them.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRoot = (rel) => readFileSync(path.join(ROOT, rel), "utf8");
// The terminal form of an MCP tool call as Claude Code shows it: the call line with its parameters, then the result.
// A string parameter keeps its JSON form; its \n breaks the line. A line over `cut` chars keeps its start and its end, with "…" between.
function terminalForm(tool, input, result, { cut = 100, lines = Infinity } = {}) {
  const call = `⏺ context-mode - ${tool} (MCP)(${Object.entries(input).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ")})`.split("\\n");
  const out = result.split("\n");
  const rows = [...call.map((l, i) => (i ? "  " : "") + l), ...out.slice(0, lines).map((l, i) => (i ? "     " : "  ⎿  ") + l)];
  if (out.length > lines) rows.push(`     … +${out.length - lines} lines (ctrl+o to expand)`);
  return rows.map((l) => (l.length > cut ? l.slice(0, cut - 40) + "…" + l.slice(-39) : l)).join("\n");
}
// The text fences of a Markdown part, with the list-item indent taken off.
function textFences(md) {
  const all = [];
  let cur = null;
  let pad = "";
  for (const line of md.split("\n")) {
    if (cur === null && line.trimStart() === "```text") { cur = []; pad = line.slice(0, line.indexOf("```")); continue; }
    if (cur !== null && line === pad + "```") { all.push(cur.join("\n")); cur = null; continue; }
    if (cur !== null) cur.push(line.startsWith(pad) ? line.slice(pad.length) : line);
  }
  return all;
}
// The two real calls: ctx_execute from the Try-it stream (04-api-json) and ctx_batch from its live MCP run.
function realCalls() {
  const ev = JSON.parse(readRoot("bench/evidence/try-it-2026-11-02/04-api-json.json"));
  const use = ev.stream.flatMap((e) => (e.type === "assistant" ? e.message.content : [])).find((c) => c.type === "tool_use");
  const res = ev.stream.flatMap((e) => (e.type === "user" ? e.message.content : [])).find((c) => c.tool_use_id === use.id);
  const text = res.content.map((c) => c.text).join("");
  const agent = readRoot("bench/evidence/try-it-2026-11-02/README.md").match(/Claude Code (\d+\.\d+\.\d+)/)[1];
  const b = JSON.parse(readRoot("bench/evidence/code-mode/2026-11-03-ctx-batch.json"));
  const produced = b.files.reduce((n, f) => n + statSync(path.join(ROOT, f)).size, 0);
  return {
    exec: { tool: use.name.split("__").pop(), form: terminalForm("ctx_execute", use.input, text), read: ev.summary.raw_bytes, returned: Buffer.byteLength(text), agent, version: ev.summary.version },
    batch: { ev: b, form: terminalForm("ctx_batch", b.input, b.result, { lines: b.shown_lines }), produced, returned: Buffer.byteLength(b.result) },
  };
}

describe("ADR-0013 / ADR-0014 / ADR-0015 repo hygiene", { concurrency: CONC }, () => {
describe("ADR-0015 repo: removed-file gate (allow-list)", () => {
  // build/check-removed.mjs — GS5 repo-cleanup gate (impl/15 §2, TECH-SPEC §1 GS5 + §3.10,
  // DEVIATIONS D-M7-arch-4, D-M7-CLN-W3c). Each case runs the real script in a throwaway git repo.

  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const SCRIPT = path.join(REPO, "build", "check-removed.mjs");
  const SOURCE = readFileSync(SCRIPT, "utf8");

  // files: { path: content }. tracked: paths to `git add` (default: all).
  function fixture(files, untracked = []) {
    const dir = mkdtempSync(path.join(tmpdir(), "check-removed-"));
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      writeFileSync(path.join(dir, p), body);
    }
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const add = Object.keys(files).filter((p) => !untracked.includes(p));
    if (add.length) execFileSync("git", ["add", "-f", "--", ...add], { cwd: dir });
    return dir;
  }

  function run(dir) {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
    rmSync(dir, { recursive: true, force: true });
    return { status: r.status, lines: r.stdout.split("\n").filter((l) => l !== "") };
  }

  const ALLOWED = {
    "skills/ctx-stats/SKILL.md": "x",
    "skills/ctx-doctor/SKILL.md": "x",
    "skills/ctx-upgrade/SKILL.md": "x",
    ".claude/skills/release/SKILL.md": "x",
    "src/core/a.ts": "export const a = 1;\n",
    "package.json": JSON.stringify({ name: "context-mode" }),
  };

  test("clean tree: prints 'check-removed: clean', exit 0", () => {
    const r = run(fixture(ALLOWED));
    assert.equal(r.status, 0);
    assert.deepEqual(r.lines, ["check-removed: clean"]);
  });

  test("every kind of hit: one line per path, all reported, exit 1", () => {
    const r = run(fixture({
      ...ALLOWED,
      "web/index.html": "x",
      "bun.lock": "x",
      ".mcp.json.codex.example": "{}",
      "configs/claude-code/hooks.json": "{}",
      "configs/kiro/extra.toml": "x",
      "configs/zed/notes.txt": "x",
      "src/adapters/zed/extra.ts": "x",
      "skills/ctx-search/SKILL.md": "x",
      "configs/kiro/AGENTS.md": "x",
      "CLAUDE.md": "x",
      ".github/copilot-instructions.md": "x",
      "src/other.ts": "const t = 'ctx_batch_execute';\n",
      "build/x.mjs": "// ctx_fetch_and_index\n",
      "openclaw.plugin.json": "{}",
      "package.json": JSON.stringify({ name: "context-mode", openclaw: {} }),
    }));
    assert.equal(r.status, 1);
    const got = r.lines.map((l) => l.slice("check-removed: still present: ".length)).sort();
    assert.ok(r.lines.every((l) => l.startsWith("check-removed: still present: ")));
    assert.deepEqual(got, [
      ".github/copilot-instructions.md",
      ".mcp.json.codex.example",
      "CLAUDE.md",
      "build/x.mjs",
      "bun.lock",
      "configs/claude-code/hooks.json",
      "configs/kiro/extra.toml",
      "configs/kiro/AGENTS.md",
      "configs/zed/notes.txt",
      "openclaw.plugin.json",
      "package.json#openclaw",
      "skills/ctx-search/SKILL.md",
      "src/adapters/zed/extra.ts",
      "src/other.ts",
      "web/index.html",
    ].sort());
  });

  test("retired-name scan: src/, build/ and top-level non-Markdown only (D-M7-arch-4)", () => {
    const r = run(fixture({
      ...ALLOWED,
      "README.md": "ctx_fetch_and_index was renamed\n",
      "docs/architecture/x.md": "ctx_batch_execute\n",
      "e2e/x.mjs": "ctx_batch_execute\n",
      "top.mjs": "ctx_batch_execute\n",
    }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, ["check-removed: still present: top.mjs"]);
  });

  test("reads the tracked tree only: untracked files are not reported (D-M7-arch-4)", () => {
    const r = run(fixture({ ...ALLOWED, "build/cli.js": "ctx_batch_execute\n", "web/a.html": "x" }, ["build/cli.js", "web/a.html"]));
    assert.equal(r.status, 0);
    assert.deepEqual(r.lines, ["check-removed: clean"]);
  });

  const OUT = "check-removed: outside target tree: ";

  // Every file class the allow-list names (cleanup-plan W3-check-removed): the full target tree passes.
  const TARGET_TREE = {
    ...ALLOWED,
    "src/core/contracts/a.ts": "x", "src/prompt/instructions.md": "x", "src/entries/run.ts": "x",
    "src/adapters/table.ts": "x", "src/adapters/claude-code.ts": "x", "src/adapters/codex.ts": "x",
    "src/adapters/gemini.ts": "x", "src/adapters/qwen.ts": "x", "src/adapters/copilot-cli.ts": "x",
    "src/adapters/vscode.ts": "x", "src/adapters/kiro.ts": "x", "src/adapters/zcode.ts": "x",
    "src/adapters/pi.ts": "x", "src/adapters/opencode.ts": "x",
    "tests/0001-a.test.mjs": "x", "tests/_lib/a.mjs": "x", "e2e/cases/a.mjs": "x", "build/build.mjs": "x", "bench/a.mjs": "x",
    "docs/architecture/TECH-SPEC.md": "x", "docs/install/README.md": "x", "docs/tools.md": "x", "docs/UPSTREAM-CREDITS.md": "x",
    "scripts/gate.mjs": "x", "scripts/ci-gs4-lint.mjs": "x", "scripts/record-fixtures.mjs": "x", "scripts/release/plan.mjs": "x",
    ".github/workflows/ci.yml": "x",
    ".claude/settings.json": "{}", ".claude-plugin/plugin.json": "{}", ".codex-plugin/mcp.json": "{}",
    ".agents/plugins/marketplace.json": "{}",
    "README.md": "x", "CONTRIBUTING.md": "x", "LICENSE": "x", "tsconfig.json": "{}", ".gitignore": "x", ".gitattributes": "x",
    "AGENTS.md": "x", "CODING_STANDARDS.md": "x", "REVIEW.md": "x",
    "docs/solutions/best-practices/a.md": "x", ".compound-engineering/config.yaml": "x",
  };

  test("allow-list: the whole target tree passes (every allowed class)", () => {
    const r = run(fixture(TARGET_TREE));
    assert.equal(r.status, 0);
    assert.deepEqual(r.lines, ["check-removed: clean"]);
  });

  test("D-COMPOUND-1: the root AGENTS.md passes; one in a subfolder and a tracked plan fail", () => {
    const r = run(fixture({ ...TARGET_TREE, "src/core/AGENTS.md": "x", "docs/plans/next.md": "x" }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, ["check-removed: still present: src/core/AGENTS.md", OUT + "docs/plans/next.md"]);
  });

  test("allow-list: a stray v1 path outside the target tree fails, one line per path", () => {
    const r = run(fixture({
      ...TARGET_TREE,
      "hooks/pretooluse.mjs": "x",
      "src/store.ts": "x",
      "src/adapters/base.ts": "x",
      "src/adapters/claude-code/index.ts": "x",
      "tests/adapters/a.test.ts": "x",
      "scripts/heal-installed-plugins.mjs": "x",
      "docs/platform-support.md": "x",
      "stray.txt": "x",
    }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines.slice().sort(), [
      "docs/platform-support.md", "hooks/pretooluse.mjs", "scripts/heal-installed-plugins.mjs", "src/adapters/base.ts",
      "src/adapters/claude-code/index.ts", "src/store.ts", "stray.txt", "tests/adapters/a.test.ts",
    ].map((p) => OUT + p));
  });

  test("allow-list: near-miss prefixes are not allowed (src/core-v1/, testsx/, scripts/gate.mjs.bak)", () => {
    const r = run(fixture({ ...ALLOWED, "src/core-v1/a.ts": "x", "testsx/a.mjs": "x", "scripts/gate.mjs.bak": "x" }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines.slice().sort(), ["scripts/gate.mjs.bak", "src/core-v1/a.ts", "testsx/a.mjs"].map((p) => OUT + p));
  });

  test("allow-list: a path on the removed list prints one 'still present' line, not a second 'outside' line", () => {
    const r = run(fixture({ ...ALLOWED, "web/a.html": "x", "src/cli.ts": "x" }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines.slice().sort(), ["check-removed: still present: src/cli.ts", "check-removed: still present: web/a.html"]);
  });

  test("allow-list: untracked stray files are not reported (tracked tree only)", () => {
    const r = run(fixture({ ...ALLOWED, "hooks/a.mjs": "x" }, ["hooks/a.mjs"]));
    assert.equal(r.status, 0);
    assert.deepEqual(r.lines, ["check-removed: clean"]);
  });

  test("HELD_FOR_OWNER: the four open-decision v1 tests are skipped (cleanup-plan §3, D-M7-CLN-2)", () => {
    const held = {
      "tests/hooks/platform-bridge-wire.test.ts": "x",
      "tests/hooks/stdin-idle-timeout.test.ts": "x",
      "tests/integration/commit-message-symmetry.test.ts": "x",
      "tests/integration/seed-parity-coverage.test.ts": "x",
    };
    assert.deepEqual(run(fixture({ ...ALLOWED, ...held })).lines, ["check-removed: clean"]);
    const r = run(fixture({ ...ALLOWED, ...held, "tests/hooks/other.test.ts": "x" }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, [OUT + "tests/hooks/other.test.ts"]);
  });

  test("no KEPT_FOR_KEEP_PASS list remains: the KEEP-PASS layer is gone (D-M7-CLN-5)", () => {
    assert.ok(!SOURCE.includes("KEPT_FOR_KEEP_PASS"));
    const r = run(fixture({ ...ALLOWED, "vitest.config.ts": "x", "src/cli.ts": "ctx_fetch_and_index\n", "configs/codex/hooks.json": "{}" }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines.slice().sort(), ["check-removed: still present: configs/codex/hooks.json", "check-removed: still present: src/cli.ts", "check-removed: still present: vitest.config.ts"]);
  });

  test("no regex in the script: literal compares only (impl/15 §2.3 step 2, 4)", () => {
    for (const s of ["RegExp", ".match(", ".matchAll(", ".test(", ".search(", ".replace("]) {
      assert.ok(!SOURCE.includes(s), `script uses ${s}`);
    }
    assert.ok(SOURCE.includes('"ls-files", "-z"'), "tracked tree via git ls-files -z");
  });

  test("badge data: stats.json is rejected and the stats assets are gone (D-README-STATS-1)", () => {
    const bad = run(fixture({ ...ALLOWED, "stats.json": "{}" }));
    assert.equal(bad.status, 1);
    assert.deepEqual(bad.lines, [OUT + "stats.json"]);
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..") + path.sep;
    for (const f of ["stats.json", ".github/workflows/readme-stats.yml", "build/readme-stats.mjs", "build/npm-downloads.mjs"]) {
      assert.ok(!existsSync(root + f), `${f} is still in the repo`);
    }
  });

  test("allow-list: bench/evidence/ passes, a stray root file still fails (D-FU-RF-BENCH-1)", () => {
    const ok = run(fixture({ ...ALLOWED, "bench/evidence/README.md": "x", "bench/evidence/data/a.json": "{}" }));
    assert.equal(ok.status, 0);
    assert.deepEqual(ok.lines, ["check-removed: clean"]);
    const bad = run(fixture({ ...ALLOWED, "bench/evidence/README.md": "x", "stray.txt": "x" }));
    assert.equal(bad.status, 1);
    assert.deepEqual(bad.lines, [OUT + "stray.txt"]);
    const sibling = run(fixture({ ...ALLOWED, "docs/architecture-old/a.md": "x" }));
    assert.equal(sibling.status, 1);
  });

  test("allow-list: ADR-0019 src/cli/ and src/setup/ pass; src/cli.ts stays removed (D-CR-0019-1)", () => {
    const ok = run(fixture({ ...ALLOWED, "src/cli/args.ts": "x", "src/setup/engine.ts": "x" }));
    assert.equal(ok.status, 0);
    assert.deepEqual(ok.lines, ["check-removed: clean"]);
    const bad = run(fixture({ ...ALLOWED, "src/cli/args.ts": "x", "src/cli.ts": "x", "src/setupx/a.ts": "x" }));
    assert.equal(bad.status, 1);
    assert.deepEqual(bad.lines.slice().sort(), ["check-removed: outside target tree: src/setupx/a.ts", "check-removed: still present: src/cli.ts"]);
  });

  test("bench fixture data holds no file named SKILL.md (GS5, D-CR-0019-1)", () => {
    const r = run(fixture({ ...ALLOWED, "bench/fixtures/data/skills/SKILL.md": "x" }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, ["check-removed: still present: bench/fixtures/data/skills/SKILL.md"]);
  });

  test("allow-list: scripts/ci-install.mjs passes; scripts/v1-cases/ and near-miss names fail (D-CR-SCRIPTS-1, D-REPO-CLEAN-1)", () => {
    const ok = run(fixture({ ...ALLOWED, "scripts/ci-install.mjs": "x" }));
    assert.equal(ok.status, 0);
    assert.deepEqual(ok.lines, ["check-removed: clean"]);
    const bad = run(fixture({ ...ALLOWED, "scripts/ci-install.mjs.bak": "x", "scripts/v1-cases/convert.mjs": "x", "scripts/v1-cases-x/a.mjs": "x", "scripts/v1-case/a.mjs": "x" }));
    assert.equal(bad.status, 1);
    assert.deepEqual(bad.lines.slice().sort(), [
      ...["scripts/ci-install.mjs.bak", "scripts/v1-case/a.mjs", "scripts/v1-cases-x/a.mjs"].map((p) => OUT + p),
      "check-removed: still present: scripts/v1-cases/convert.mjs",
    ].sort());
  });

  // D-CR-SCRIPTS-1 follow-up: the live gate caught scripts/ci-install.mjs because no unit test ran the script on the
  // real tracked tree. A new tracked file outside the target tree now fails here, in `node --test tests/`.
  test("the real tracked tree is clean: a new tracked file outside the target tree fails fast", () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: REPO, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(r.stdout.split("\n").filter((l) => l !== ""), ["check-removed: clean"]);
  });
});

describe("ADR-0015 repo: secrets gate", () => {
  // build/check-secrets.mjs: no gateway tenant id (t_ + 8 hex) in a tracked text file (D-FU-OI-TENANT-1).
  // Each case runs the real script in a throwaway git repo. The ids below are built from parts, so this file holds none.

  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const SCRIPT = path.join(REPO, "build", "check-secrets.mjs");
  const ID = "t" + "_" + "0123abcd";

  function run(files, untracked = []) {
    const dir = mkdtempSync(path.join(tmpdir(), "check-secrets-"));
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      writeFileSync(path.join(dir, p), body);
    }
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const add = Object.keys(files).filter((p) => !untracked.includes(p));
    if (add.length) execFileSync("git", ["add", "-f", "--", ...add], { cwd: dir });
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
    rmSync(dir, { recursive: true, force: true });
    return { status: r.status, lines: r.stdout.split("\n").filter((l) => l !== "") };
  }

  test("clean tree: prints 'check-secrets: clean', exit 0", () => {
    const r = run({ "a.md": "nothing here\n", "b.mjs": "const x = 1;\n" });
    assert.equal(r.status, 0);
    assert.deepEqual(r.lines, ["check-secrets: clean"]);
  });

  test("a tenant id in a tracked file fails with path and line, never the id", () => {
    const r = run({ "docs/x.md": `ok\nowner is ${ID} here\n`, ".github/workflows/w.yml": `rule: "${ID}"\n` });
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines.sort(), [
      "check-secrets: tenant id pattern in .github/workflows/w.yml:1",
      "check-secrets: tenant id pattern in docs/x.md:2",
    ]);
    assert.ok(!r.lines.join("\n").includes(ID));
  });

  test("longer words and other prefixes are not tenant ids", () => {
    const r = run({ "a.txt": ["get_0123abcd", "t_0123abcdef", "t_0123abc", "t_0123abcg", "split_0123abcd"].join("\n") + "\n" });
    assert.equal(r.status, 0);
  });

  test("untracked files and binary files are skipped", () => {
    const r = run({ "n.md": `${ID}\n`, "bin.dat": `\0${ID}\n` }, ["n.md"]);
    assert.equal(r.status, 0);
  });
});

describe("ADR-0015 repo: no TRUNCATE and no lossy cut", () => {
  // Owner main rule (2026-10-28): TRUNCATE is forbidden in shipped code (D-NO-TRUNCATE-1).
  // Covers SQLite `wal_checkpoint(TRUNCATE)` and `TRUNCATE` SQL, and Node file truncation APIs.
  // Plain substring checks, no regex. Tests and e2e diagnostics may name the word; shipped code may not.

  const ROOTS = ["src", "build", "scripts"];
  const EXTS = [".ts", ".mjs", ".js", ".cjs"];
  const BANNED = ["(TRUNCATE)", "TRUNCATE TABLE", "truncateSync", "ftruncate", ".truncate("];

  function walk(dir, out) {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (EXTS.some((e) => name.endsWith(e))) out.push(p);
    }
    return out;
  }

  test("no-truncate: shipped code never uses TRUNCATE (owner main rule, D-NO-TRUNCATE-1)", () => {
    const hits = [];
    for (const root of ROOTS) {
      for (const file of walk(root, [])) {
        const lines = readFileSync(file, "utf8").split("\n");
        lines.forEach((line, i) => {
          for (const b of BANNED) if (line.includes(b)) hits.push(`${file}:${i + 1}: ${b}`);
        });
      }
    }
    assert.deepEqual(hits, [], `TRUNCATE is forbidden:\n${hits.join("\n")}`);
  });

  // D-NO-LOSSY-CUT-1: shipped code may not say "truncat" in a string (comments are free).
  test("no-lossy-cut: no user-facing 'truncat' word in shipped code", () => {
    const hits = [];
    for (const root of ROOTS) {
      for (const file of walk(root, [])) {
        readFileSync(file, "utf8").split("\n").forEach((line, i) => {
          const at = line.toLowerCase().indexOf("truncat");
          if (at < 0) return;
          const comment = line.indexOf("//");
          if (comment >= 0 && comment < at) return;
          if (line.trimStart().startsWith("*")) return;
          hits.push(`${file}:${i + 1}`);
        });
      }
    }
    assert.deepEqual(hits, [], `user-facing text must not say truncat:\n${hits.join("\n")}`);
  });

  // Every capBytes call site is listed as lossless in docs/architecture/NO-LOSSY-CUT.md (same file, same count).
  test("no-lossy-cut: every capBytes call site is a lossless row in NO-LOSSY-CUT.md", () => {
    const table = readFileSync("docs/architecture/NO-LOSSY-CUT.md", "utf8").split("\n").filter((l) => l.startsWith("|"));
    const calls = new Map();
    for (const root of ROOTS) {
      for (const file of walk(root, [])) {
        if (file.endsWith(path.join("sandbox", "cap.ts"))) continue;
        const n = readFileSync(file, "utf8").split("\n").filter((l) => l.includes("capBytes(") && !l.trimStart().startsWith("//")).length;
        if (n > 0) calls.set(file.split(path.sep).join("/"), n);
      }
    }
    for (const [file, n] of calls) {
      const rows = table.filter((l) => l.includes("| " + file + ":") && l.includes("capBytes") && l.includes("| lossless |"));
      assert.equal(rows.length, n, `${file}: ${n} capBytes call(s), ${rows.length} lossless row(s) in NO-LOSSY-CUT.md`);
    }
  });
});

describe("ADR-0015 repo: child processes hide the Windows console", () => {
  // GEM-WIN-8 (D-WIN-HIDE-1): on Windows a child process of a console program opens its own console window unless
  // the spawn options carry windowsHide: true. Setup, doctor and the hook sampler spawn up to HOOK_SAMPLES children,
  // so a missing flag shows as flashing windows. This guard reads every .ts file under src with the TypeScript parser
  // (not text matching) and fails on any child_process call whose options object lacks `windowsHide: true`.
  // It runs on every OS: the property is in the source, not in the platform branch.

  const SRC = fileURLToPath(new URL("../src/", import.meta.url));
  const SPAWNERS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);

  function tsFiles(dir) {
    return readdirSync(dir).flatMap((n) => {
      const f = path.join(dir, n);
      return statSync(f).isDirectory() ? tsFiles(f) : f.endsWith(".ts") ? [f] : [];
    });
  }

  function calleeName(expr) {
    if (ts.isIdentifier(expr)) return expr.text;
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
    return undefined;
  }

  function importsChildProcess(sf) {
    let found = false;
    const visit = (n) => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /^(node:)?child_process$/.test(n.moduleSpecifier.text)) found = true;
      if (ts.isStringLiteral(n) && /^(node:)?child_process$/.test(n.text)) found = true; // getBuiltinModule("node:child_process")
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  }

  function hidesWindow(call) {
    return call.arguments.some((a) => ts.isObjectLiteralExpression(a) && a.properties.some((p) =>
      ts.isPropertyAssignment(p) && p.name.getText() === "windowsHide" && p.initializer.kind === ts.SyntaxKind.TrueKeyword));
  }

  test("[WIN] D-WIN-HIDE-1: every child_process call under src sets windowsHide: true", () => {
    const missing = [];
    let calls = 0;
    for (const file of tsFiles(SRC)) {
      const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      if (!importsChildProcess(sf)) continue;
      const visit = (n) => {
        if (ts.isCallExpression(n) && SPAWNERS.has(calleeName(n.expression) ?? "")) {
          calls++;
          if (!hidesWindow(n)) missing.push(`${path.relative(SRC, file)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    assert.ok(calls >= 10, `the scan must see the known spawn calls, saw ${calls}`);
    assert.deepEqual(missing, [], `child_process calls without windowsHide: true: ${missing.join(", ")}`);
  });

  test("[WIN] D-WIN-HIDE-1: the scan catches a call without the flag (self-check)", () => {
    const sf = ts.createSourceFile("x.ts", 'import { spawnSync } from "node:child_process"; spawnSync("a", [], { env }); spawnSync("b", [], { windowsHide: true });', ts.ScriptTarget.Latest, true);
    const verdicts = [];
    const visit = (n) => { if (ts.isCallExpression(n) && SPAWNERS.has(calleeName(n.expression) ?? "")) verdicts.push(hidesWindow(n)); ts.forEachChild(n, visit); };
    visit(sf);
    assert.deepEqual(verdicts, [false, true]);
  });
});

describe("ADR-0013 repo: CI install retry", () => {
  // D-CI-INSTALL-1: the CI dev install retries a silent npm failure, proves every declared package is on disk,
  // and the repo-check steps do not run (and blame a missing package) after a failed install.

  const root = fileURLToPath(new URL("../", import.meta.url));

  function project(deps, present) {
    const dir = mkdtempSync(path.join(tmpdir(), "cm-ci-install-"));
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ devDependencies: deps }));
    for (const n of present) {
      mkdirSync(path.join(dir, "node_modules", n), { recursive: true });
      writeFileSync(path.join(dir, "node_modules", n, "package.json"), "{}");
    }
    return dir;
  }

  test("missingPackages names every declared package that is not on disk", () => {
    const dir = project({ esbuild: "0.24.0", "toml-eslint-parser": "1.0.3", "@clack/prompts": "^1" }, ["esbuild"]);
    assert.deepEqual(missingPackages(dir), ["@clack/prompts", "toml-eslint-parser"]);
  });

  test("a silent exit 1 is retried and the second try passes", async () => {
    const dir = project({ esbuild: "1" }, []);
    let calls = 0;
    const run = () => {
      calls++;
      if (calls === 2) project2(dir);
      return calls === 1 ? 1 : 0;
    };
    const r = await installWithRetry({ root: dir, run, attempts: 3, sleep: async () => {}, log: () => {} });
    assert.equal(r.ok, true);
    assert.equal(calls, 2);
  });

  function project2(dir) {
    mkdirSync(path.join(dir, "node_modules", "esbuild"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", "esbuild", "package.json"), "{}");
  }

  test("exit 0 with a package missing is a failure, not a pass", async () => {
    const dir = project({ esbuild: "1", "toml-eslint-parser": "1" }, ["esbuild"]);
    const lines = [];
    const r = await installWithRetry({ root: dir, run: () => 0, attempts: 2, sleep: async () => {}, log: (l) => lines.push(l) });
    assert.equal(r.ok, false);
    assert.ok(lines.join("\n").includes("toml-eslint-parser"), lines.join("\n"));
  });

  test("ci.yml: every dev install goes through scripts/ci-install.mjs, none calls npm install directly", () => {
    const y = readFileSync(root + ".github/workflows/ci.yml", "utf8");
    assert.ok(!/- run: npm install/.test(y));
    // 3 dev installs; the host CLI installs use the --npm mode of the same script (D-CI-HOST-INSTALL-1).
    assert.equal(y.split("- run: node scripts/ci-install.mjs").length - 1 - (y.split("- run: node scripts/ci-install.mjs --npm ").length - 1), 3);
  });

  // D-OMP-CI-4: OMP's install script asks build.stencil.so, which answered no_build on 2026-11-25. Both OMP jobs then
  // take the same tag from OMP's GitHub release, SHA-256 checked, and only after OMP's own script ran.
  test("[omp release] both OMP jobs run the release step after OMP's install script and before omp --version (D-OMP-CI-4)", () => {
    const y = readFileSync(root + ".github/workflows/ci.yml", "utf8");
    const step = 'run: node scripts/ci-install.mjs --omp v18.20.0 "${{ runner.temp }}/omp-bin"';
    assert.equal(y.split(step).length - 1, 2);
    for (const id of ["D-OMP-CI-1", "D-OMP-CI-2"]) {
      const ver = y.indexOf("name: omp version (" + id + ")");
      assert.ok(ver > 0, id);
      const rel = y.lastIndexOf(step, ver);
      assert.ok(rel > 0 && y.lastIndexOf("omp.sh/install", rel) > 0, id + ": release step sits after OMP's script, before omp --version");
    }
  });

  test("[omp release] each OMP native install step has a time limit and hands off on failure (D-OMP-CI-5)", () => {
    const y = readFileSync(root + ".github/workflows/ci.yml", "utf8");
    const parts = y.split("      - name: omp 18.20.0 (native install script").slice(1);
    assert.equal(parts.length, 4);
    for (const p of parts) {
      const head = p.split("\n      - ")[0];
      assert.ok(head.includes("\n        timeout-minutes: 6\n"), head.split("\n")[0]);
      assert.ok(head.includes("\n        continue-on-error: true\n"), head.split("\n")[0]);
    }
    assert.ok(y.includes("--omp v18.20.0"), "the D-OMP-CI-4 step still follows");
  });

  test("[omp release] asset names follow OMP's release, and an unknown target gets none", () => {
    assert.equal(ompAssetName("linux", "x64"), "omp-linux-x64");
    assert.equal(ompAssetName("darwin", "arm64"), "omp-darwin-arm64");
    assert.equal(ompAssetName("win32", "x64"), "omp-windows-x64.exe");
    assert.equal(ompAssetName("freebsd", "x64"), null);
    assert.equal(ompAssetName("linux", "ia32"), null);
    assert.equal(OMP_RELEASE_BASE, "https://github.com/can1357/oh-my-pi/releases/download/");
  });

  test("[omp release] sha256For reads the exact name from SHA256SUMS.txt and nothing else", () => {
    const a = "a".repeat(64), b = "B".repeat(64);
    const sums = a + "  omp-linux-x64\n" + b + "  omp-linux-x64.sig\nshort  omp-darwin-arm64\n";
    assert.equal(sha256For(sums, "omp-linux-x64"), a);
    assert.equal(sha256For(sums, "omp-linux-x64.sig"), "b".repeat(64));
    assert.equal(sha256For(sums, "omp-darwin-arm64"), null);
    assert.equal(sha256For(sums, "omp-windows-x64.exe"), null);
  });

  test("[omp release] no target binary and no SHA-256 line both exit 1 and write no file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omp-rel-"));
    const lines = [];
    assert.equal(await installOmpFromRelease("v18.20.0", dir, { platform: "freebsd", arch: "x64", log: (l) => lines.push(l) }), 1);
    assert.deepEqual(lines, ["ci-install: OMP ships no binary for freebsd-x64"]);
    assert.deepEqual(readdirSync(dir), []);
    rmSync(dir, { recursive: true, force: true });
  });

  // D-OMP-CI-6: run 45636245183 installed omp from the release, then "omp: command not found" (the timed-out step never wrote GITHUB_PATH).
  test("[omp release] addToGithubPath appends the omp dir to GITHUB_PATH, and writes nothing without it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omp-path-"));
    const file = path.join(dir, "github_path");
    writeFileSync(file, "/already/there\n");
    assert.equal(addToGithubPath(path.join(dir, "omp-bin"), { GITHUB_PATH: file }), true);
    assert.equal(readFileSync(file, "utf8"), "/already/there\n" + path.join(dir, "omp-bin") + "\n");
    assert.equal(addToGithubPath(path.join(dir, "omp-bin"), {}), false);
    assert.deepEqual(readdirSync(dir), ["github_path"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("[omp release] the --omp CLI adds its dir to GITHUB_PATH only after a good install", () => {
    const src = readFileSync(new URL("../scripts/ci-install.mjs", import.meta.url), "utf8");
    const cli = src.slice(src.indexOf('process.argv[2] === "--omp"'));
    assert.ok(cli.indexOf("if (code === 0) addToGithubPath(process.argv[4]);") > 0, "CLI adds the dir on exit 0");
    assert.ok(cli.indexOf("addToGithubPath") < cli.indexOf("process.exit(code)"), "before exit");
  });

  // D-CI-HOST-INSTALL-1: host CLI installs (npm i -g <agent CLI>) retry with a growing wait and name a registry fault.
  test("[host install] registryFault names the third-party package of a registry 404, 5xx or network fault, in one line", () => {
    const pi404 = "npm error code E404\nnpm error 404 The requested resource '@aws-sdk/middleware-websocket@https://registry.npmjs.org/@aws-sdk/middleware-websocket/-/middleware-websocket-3.972.68.tgz' could not be found or you do not have permission to access it.\nnpm error 404\n";
    assert.equal(registryFault(pi404), "npm registry fault E404 for @aws-sdk/middleware-websocket, not a context-mode package");
    assert.equal(registryFault("npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@aws-sdk%2fmiddleware-websocket - Not found\n"),
      "npm registry fault E404 for @aws-sdk/middleware-websocket, not a context-mode package");
    assert.equal(registryFault("npm ERR! code E503\nnpm ERR! 503 Service Unavailable - GET https://registry.npmjs.org/opencode-ai/-/opencode-ai-1.19.5.tgz\n"),
      "npm registry fault E503 for opencode-ai, not a context-mode package");
    assert.equal(registryFault("npm error code ETIMEDOUT\nnpm error network request to https://registry.npmjs.org/@openai%2fcodex failed, reason: timeout\n"),
      "npm registry fault ETIMEDOUT for @openai/codex, not a context-mode package");
    for (const [why, t] of [["ours", "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/context-mode - Not found\n"],
      ["not a registry fault", "npm error code EACCES\nnpm error syscall mkdir\n"], ["empty", ""], ["no npm text", "copilot: no platform package found"]]) {
      assert.equal(registryFault(t), null, why);
    }
  });

  test("[host install] retryHostInstall: 3 tries, a growing wait, one line per red try with the fault; green on a later try", () => {
    assert.equal(HOST_WAITS_MS.length, 2);
    assert.ok(HOST_WAITS_MS[0] > 0 && HOST_WAITS_MS[1] > HOST_WAITS_MS[0], "the wait grows");
    const fault = "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@aws-sdk%2fx - Not found\n";
    const waits = []; const lines = []; let n = 0;
    const ok = retryHostInstall({ label: "p", attempt: () => (++n < 3 ? { ok: false, text: fault } : { ok: true, text: "" }), sleep: (ms) => waits.push(ms), log: (l) => lines.push(l) });
    assert.deepEqual([ok.ok, ok.tries, n], [true, 3, 3]);
    assert.deepEqual(waits, HOST_WAITS_MS);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], "ci-install: p try 1/3 failed: npm registry fault E404 for @aws-sdk/x, not a context-mode package, next try in " + HOST_WAITS_MS[0] / 1000 + " s");
    assert.equal(ok.fault, "npm registry fault E404 for @aws-sdk/x, not a context-mode package");
    const w2 = [];
    const red = retryHostInstall({ label: "p", attempt: () => ({ ok: false, text: "npm error code EACCES\n" }), sleep: (ms) => w2.push(ms), log: () => {} });
    assert.deepEqual([red.ok, red.tries, red.fault, w2.length], [false, 3, null, 2], "all 3 red still fails, no fault named for a local error");
    const first = retryHostInstall({ label: "p", attempt: () => ({ ok: true, text: "" }), sleep: () => assert.fail("no wait on a green first try"), log: () => assert.fail("no line") });
    assert.equal(first.tries, 1);
  });

  test("[host install] ci.yml host CLI installs and the windows-hosts check go through the retry", () => {
    const y = readFileSync(root + ".github/workflows/ci.yml", "utf8");
    for (const l of ["- run: node scripts/ci-install.mjs --npm i -g @openai/codex@0.166.0", "- run: node scripts/ci-install.mjs --npm i -g opencode-ai@1.19.5",
      '- run: node scripts/ci-install.mjs --npm i --prefix "${{ runner.temp }}/opencode2" @opencode/cli@2.2.5']) assert.ok(y.includes(l + "\n"), l);
    assert.ok(!y.includes("- run: npm i "), "no host CLI install calls npm directly");
    const w = readFileSync(root + "e2e/checks/windows-hosts.mjs", "utf8");
    assert.ok(w.includes('import { retryHostInstall } from "../../scripts/ci-install.mjs";'));
    assert.ok(w.includes("retryHostInstall({") && w.includes("return { ok: r.status === 0 && v?.status === 0"), "install and --version are one try");
  });

  test("[host install] CLI --npm: runs npm with the given args, exit 0 on a green try", (t) => {
    const bin = mkdtempSync(path.join(tmpdir(), "cm-hostinst-"));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    const out = path.join(bin, "args.txt");
    if (process.platform === "win32") writeFileSync(path.join(bin, "npm.cmd"), "@echo %* > \"" + out + "\"\r\n@exit /b 0\r\n");
    else { writeFileSync(path.join(bin, "npm"), "#!/bin/sh\necho \"$@\" > '" + out + "'\n"); chmodSync(path.join(bin, "npm"), 0o755); }
    const r = spawnSync(process.execPath, [root + "scripts/ci-install.mjs", "--npm", "i", "-g", "x@1.0.0"], { encoding: "utf8", env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(out, "utf8").trim(), "i -g x@1.0.0");
    assert.equal(r.stderr, "");
  });

  test("ci.yml: repo checks after a failed install are skipped, so the install error is the only red step", () => {
    const y = readFileSync(root + ".github/workflows/ci.yml", "utf8");
    assert.ok(y.includes("id: install"));
    for (const s of ["check-readme", "check-install-docs", "check-secrets", "check-prompt-static", "check-removed", "ci-gs4-lint"]) {
      const i = y.indexOf("- run: node " + (s === "ci-gs4-lint" ? "scripts/" : "build/") + s + ".mjs");
      assert.ok(i > 0, s);
      const end = y.indexOf("\n      - ", i + 1);
      const block = y.slice(i, end < 0 ? undefined : end);
      assert.ok(block.includes("steps.install.outcome == 'success'"), s);
    }
  });
});

describe("ADR-0013 repo: scheduled workflows", () => {
  // Repo-shape test for the scheduled workflows (impl/13 §14, D-M6-arch-1, D-M6-arch-7).

  const root = fileURLToPath(new URL("../", import.meta.url));
  const read = (p) => readFileSync(root + p, "utf8");
  const lines = (s) => s.split("\n").map((l) => l.trim());

  test("weekly.yml: schedule, dispatch, one job", () => {
    const y = read(".github/workflows/weekly.yml");
    const l = lines(y);
    assert.ok(l.includes("name: weekly"));
    assert.ok(l.includes('schedule: [{ cron: "0 4 * * 1" }]'));
    assert.ok(l.includes("workflow_dispatch: {}"));
    assert.ok(l.includes("weekly:"));
    assert.ok(l.includes("runs-on: ubuntu-latest"));
  });

  test("weekly.yml: smoke on release for both agents, in order", () => {
    const l = lines(read(".github/workflows/weekly.yml"));
    const a = l.indexOf("- run: node scripts/release/smoke.mjs --ref release --agent claude-code");
    const b = l.indexOf("- run: node scripts/release/smoke.mjs --ref release --agent codex");
    assert.ok(a > 0 && b > a);
  });

  test("weekly.yml: branch-protection drift check with GITHUB_TOKEN", () => {
    const l = lines(read(".github/workflows/weekly.yml"));
    // Block form: the impl/13 flow map `{ GH_TOKEN: ${{ ... }} }` is not valid YAML (D-M6-Y2-1).
    const env = l.indexOf("- env:");
    assert.ok(env > 0);
    assert.equal(l[env + 1], "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}");
    assert.ok(l[env + 2].startsWith("run: node scripts/release/check-branch-protection.mjs"));
  });

  test("weekly.yml: npm audit omits dev deps at level high (D-M6-arch-1)", () => {
    const l = lines(read(".github/workflows/weekly.yml"));
    const setup = l.indexOf("- uses: actions/setup-node@v4");
    assert.ok(setup > 0);
    assert.equal(l[setup + 1], 'with: { node-version: "24.15.0" }');
    assert.ok(l.includes("- run: npm install && npm audit --omit=dev --audit-level=high"));
    assert.ok(!l.includes("- run: npm install && npm audit --audit-level=high"));
  });

  test("weekly.yml: no secrets other than GITHUB_TOKEN, no npx, no publish", () => {
    const y = read(".github/workflows/weekly.yml");
    assert.equal(y.split("secrets.").length - 1, 1);
    assert.ok(!y.includes("npx "));
    assert.ok(!y.includes("npm publish"));
  });

  // D-MERGE-QUEUE-1: a job the queue waits for and ci.yml never reports holds every pull request; a Linux job it does not
  // wait for lets a broken change in.
  test("the merge queue runs ci.yml on its draft branch, and both queues wait for exactly its Linux jobs", () => {
    const ci = read(".github/workflows/ci.yml");
    const l = lines(ci);
    assert.deepEqual(l.filter((x) => x.startsWith("branches: [")), ['branches: ["mergify/merge-queue/**"]']);
    assert.ok(!l.some((x) => x.startsWith("pull_request")));
    const linuxJobs = ci.split("\n    name: ").slice(1).flatMap((job) => {
      const name = job.slice(0, job.indexOf("\n"));
      const node = job.split("\n").map((x) => x.trim()).find((x) => x.startsWith("node: ["));
      assert.ok(job.includes("os: [macos-latest, ubuntu-latest]"), name);
      const linux = name.replace("${{ matrix.os }}", "ubuntu-latest");
      return name.includes("matrix.node") ? JSON.parse(node.slice("node: ".length)).map((v) => linux.replace("${{ matrix.node }}", v)) : [linux];
    });
    assert.ok(linuxJobs.length >= 4, String(linuxJobs));
    const queues = read(".mergify.yml").split("\n  - name: ").slice(1);
    assert.deepEqual(queues.map((q) => q.split("\n")[0]), ["subtree", "default"]);
    const after = (q) => q.slice(q.indexOf("\n    merge_conditions:")).trim();
    assert.equal(after(queues[0]), ["merge_conditions: &linux_checks", ...linuxJobs.map((j) => "      - check-success = " + j)].join("\n"));
    assert.equal(after(queues[1]), "merge_conditions: *linux_checks");
  });

  test("ci.yml: windows-only T-F5 step runs the check (DECISIONS-r9 F5)", () => {
    const l = lines(read(".github/workflows/ci.yml"));
    const i = l.indexOf("- run: node e2e/checks/windows-grandchild-kill.mjs");
    assert.ok(i > 0);
    const step = l.slice(Math.max(0, i - 4), i + 4).join("\n");
    assert.ok(step.includes("if: runner.os == 'Windows'"), step);
    assert.ok(step.includes("T-F5"), step);
  });

  test("ci.yml: the OpenCode 2 native install check runs on every OS of the test job (D-OC2-NATIVE-CMD-1)", () => {
    const l = lines(read(".github/workflows/ci.yml"));
    const i = l.indexOf("- run: node e2e/checks/opencode2-native-install.mjs");
    assert.ok(i > 0, "step missing");
    assert.ok(!l.slice(i, i + 3).some((x) => x.startsWith("if:")), "no OS filter");
    assert.ok(l.indexOf("- run: echo \"CM_OPENCODE2_DIR=${{ runner.temp }}/opencode2\" >> \"$GITHUB_ENV\"") < i, "CM_OPENCODE2_DIR is set before the step");
  });

  // ADR-0026 M7 (D-OMP-CI-1): the real OMP 18.20.0 from its own install script on all 3 OS, before the v2 unit tests
  // (the omp fire block in tests/0020-fire-omp) and with a step for the OMP e2e cases.
  test("ci.yml: OMP 18.20.0 installs with its own script on every OS, omp --version gates it, OMP fire and e2e cases run (D-OMP-CI-1)", () => {
    const l = lines(read(".github/workflows/ci.yml"));
    const unix = l.indexOf("- name: omp 18.20.0 (native install script) for the omp fire tests (D-OMP-CI-1)");
    const win = l.indexOf("- name: omp 18.20.0 (native install script, Windows) for the omp fire tests (D-OMP-CI-1)");
    const ver = l.indexOf("- run: omp --version");
    const e2e = l.indexOf("- run: node --test --test-name-pattern \"/omp-\" e2e/cases/GP2-prompt-surface.e2e.mjs e2e/cases/GP3-hooks.e2e.mjs e2e/cases/GP11-doctor-upgrade.e2e.mjs");
    const unit = l.indexOf("- run: node --test \"tests/**/*.test.mjs\"");
    assert.ok(unix > 0 && win > 0, "both install steps");
    assert.ok(l.slice(unix, unix + 3).includes("if: runner.os != 'Windows'"), "unix step skips Windows");
    assert.ok(l.slice(win, win + 3).includes("if: runner.os == 'Windows'"), "Windows step runs on Windows");
    assert.ok(l.some((x) => x.includes("https://omp.sh/install | sh -s -- --binary --ref v18.20.0")), "pinned unix script");
    assert.ok(l.some((x) => x.includes("irm https://omp.sh/install.ps1))) -Binary -Ref v18.20.0")), "pinned Windows script");
    assert.ok(!l.some((x) => x.includes("npm") && x.includes("omp")), "native install only, no npm for omp");
    assert.ok(unix < ver && win < ver, "omp --version after both installs");
    assert.ok(!l.slice(ver, ver + 3).some((x) => x.startsWith("if:") || x.startsWith("continue-on-error")), "omp --version fails the job on every OS");
    assert.ok(ver < e2e && e2e < unit, "OMP e2e cases and the v2 unit tests run after omp --version");
    assert.ok(!l.slice(e2e, e2e + 3).some((x) => x.startsWith("if:")), "OMP e2e cases run on every OS");
  });

  // D-OMP-CI-2: the windows-hosts job runs the omp row (setup, doctor) of e2e/checks/windows-hosts.mjs, so it installs
  // OMP 18.20.0 with OMP's own script too (first main run 120ac299: omp setup + doctor "omp not on PATH" on ubuntu).
  // D-OMP-CI-3: the OMP fire block runs spawnSync (build, plugin link). In the shared process it blocked the 10 s MCP timer of the
  // VS Code setup check (CI run 43592877865). It runs in its own test file, so two processes share the load.
  test("the OMP fire block lives in its own test file, not in the plugin-and-extension fire file (D-OMP-CI-3)", () => {
    const shared = readRoot("tests/0020-fire-plugin-ext.test.mjs");
    const own = readRoot("tests/0020-fire-omp.test.mjs");
    assert.ok(own.includes('describe("ADR-0020 fire, OMP host"'), "own file holds the OMP describe");
    assert.ok(own.includes('"D-OMP-FIRE-1 (T38)'), "own file holds the T38 test");
    assert.ok(!shared.includes("ADR-0020 fire omp"), "shared file has no OMP describe");
    assert.ok(!shared.includes('spawnSync("omp"'), "shared file never spawns omp");
  });

  test("ci.yml: the windows-hosts job installs OMP 18.20.0 with its own script before the 11-agent matrix (D-OMP-CI-2)", () => {
    const l = lines(read(".github/workflows/ci.yml"));
    const job = l.indexOf("windows-hosts:");
    const matrix = l.indexOf("- run: node e2e/checks/windows-hosts.mjs");
    assert.ok(job > 0 && matrix > job, "windows-hosts job and its matrix step");
    const body = l.slice(job, matrix);
    const unix = body.indexOf("- name: omp 18.20.0 (native install script) for the omp host row (D-OMP-CI-2)");
    const win = body.indexOf("- name: omp 18.20.0 (native install script, Windows) for the omp host row (D-OMP-CI-2)");
    const ver = body.indexOf("- run: omp --version");
    assert.ok(unix > 0 && win > 0, "both install steps in the windows-hosts job");
    assert.ok(body.slice(unix, unix + 3).includes("if: runner.os != 'Windows'"), "unix step skips Windows");
    assert.ok(body.slice(win, win + 3).includes("if: runner.os == 'Windows'"), "Windows step runs on Windows");
    assert.ok(body.filter((x) => x.includes("https://omp.sh/install | sh -s -- --binary --ref v18.20.0")).length === 1, "pinned unix script");
    assert.ok(body.filter((x) => x.includes("irm https://omp.sh/install.ps1))) -Binary -Ref v18.20.0")).length === 1, "pinned Windows script");
    assert.ok(unix < ver && win < ver, "omp --version after both installs, before the matrix");
    assert.ok(!body.slice(ver, ver + 3).some((x) => x.startsWith("if:") || x.startsWith("continue-on-error")), "omp --version fails the job on every OS");
  });

  // D-RN-GEM-1: v2.0.0-next.2 smoke hung on the gemini step until the 20-minute job timeout cancelled the job, so
  // continue-on-error never applied. The tier-2 gemini step has its own short timeout.
  test("release.yml: the tier-2 gemini smoke step has its own timeout under the job timeout (D-RN-GEM-1)", () => {
    const l = lines(read(".github/workflows/release.yml"));
    const g = l.indexOf("- run: node scripts/release/smoke.mjs --ref release-staging --agent gemini");
    assert.ok(g > 0);
    const step = [];
    for (let i = g + 1; i < l.length && !l[i].startsWith("- ") && !l[i].endsWith(":"); i++) step.push(l[i]);
    assert.ok(step.includes("timeout-minutes: 5"), step.join(" | "));
    assert.ok(step.some((x) => x.startsWith("continue-on-error: true")), step.join(" | "));
  });
});

describe("ADR-0013 repo: main-only release workflow", () => {
  // MAIN-ONLY (docs/architecture/release/MAIN-ONLY.md, DEVIATIONS D-MO-2): shape of the one-click release in release.yml.
  // A dispatch on `main` takes the main path (jobs main-*); every other start keeps the release-branch path until merge day.
  // Line-based, no regex.

  const root = fileURLToPath(new URL("../", import.meta.url));
  const TEXT = readFileSync(root + ".github/workflows/release.yml", "utf8");
  const LINES = TEXT.split("\n");

  function jobs() {
    const out = {};
    let cur = null;
    for (const x of LINES.slice(LINES.indexOf("jobs:") + 1)) {
      const head = x.startsWith("  ") && !x.startsWith("   ") && x.endsWith(":") && !x.trim().startsWith("#");
      if (head) { cur = x.trim().slice(0, -1); out[cur] = []; } else if (cur !== null) out[cur].push(x);
    }
    return out;
  }
  const J = jobs();
  const body = (name) => { assert.ok(J[name], "job " + name); return J[name].map((l) => l.trim()); };
  const needsOf = (name) => {
    const l = body(name).find((x) => x.startsWith("needs:"));
    return l === undefined ? [] : l.slice(6).split("[").join("").split("]").join("").split(",").map((s) => s.trim()).filter(Boolean);
  };
  const MAIN_JOBS = ["main-plan", "main-build", "main-smoke", "main-npm", "main-commit", "main-github-release", "main-close-issues", "main-rollback"];
  const inputBlock = (name) => {
    const i = LINES.indexOf("      " + name + ":");
    assert.ok(i > 0, "input " + name);
    const out = [];
    for (let k = i + 1; k < LINES.length && LINES[k].startsWith("        "); k++) out.push(LINES[k].trim());
    return out;
  };

  test("[MAIN-ONLY] release.yml dispatch: channel next|latest (default next) and confirm_latest; old inputs stay", () => {
    const c = inputBlock("channel");
    assert.ok(c.includes("type: choice"), c.join("|"));
    assert.ok(c.includes("options: [next, latest]"), c.join("|"));
    assert.ok(c.includes("default: next"), c.join("|"));
    assert.ok(c.includes("required: false"), "a click with no input must work");
    const f = inputBlock("confirm_latest");
    assert.ok(f.includes("type: string") && f.includes("required: false"), f.join("|"));
    for (const k of ["publish", "sha", "mode"]) inputBlock(k);
    assert.ok(LINES.includes("  push:") && LINES.includes('      - "v2.*"'), "tag push path stays until merge day");
  });

  test("[MAIN-ONLY] release.yml route: the main path only for a dispatch on refs/heads/main", () => {
    const b = body("route").join("\n");
    assert.ok(b.includes('[ "$REF" = "refs/heads/main" ]') && b.includes('[ "$EVENT" = "workflow_dispatch" ]'), b);
    assert.ok(b.includes("layout=main") && b.includes("layout=release"), b);
    assert.ok(body("route").includes("REF: ${{ github.ref }}") && body("route").includes("EVENT: ${{ github.event_name }}"));
  });

  test("[MAIN-ONLY] release.yml: the old path starts only on layout release; the main path only on layout main", () => {
    for (const j of ["plan", "rollback"]) {
      assert.ok(needsOf(j).includes("route"), j + " needs route");
      assert.ok(body(j).some((x) => x.startsWith("if:") && x.includes("needs.route.outputs.layout == 'release'")), j);
    }
    for (const j of MAIN_JOBS) {
      assert.ok(needsOf(j).includes("route"), j + " needs route");
      assert.ok(body(j).some((x) => x.startsWith("if:") && x.includes("needs.route.outputs.layout == 'main'")), j + " is gated on layout main");
    }
  });

  test("[MAIN-ONLY] release.yml main path: job order ci/route -> plan -> build -> smoke -> npm -> commit on main -> github release", () => {
    assert.deepEqual(MAIN_JOBS.filter((j) => J[j]), MAIN_JOBS);
    assert.ok(Object.keys(J).indexOf("main-plan") < Object.keys(J).indexOf("main-build"));
    const chain = { "main-plan": "ci", "main-build": "main-plan", "main-smoke": "main-build", "main-npm": "main-smoke", "main-commit": "main-npm", "main-github-release": "main-commit", "main-close-issues": "main-github-release" };
    for (const [j, dep] of Object.entries(chain)) assert.ok(needsOf(j).includes(dep), j + " needs " + dep + ": " + needsOf(j));
    assert.ok(needsOf("main-rollback").includes("ci"));
  });

  test("[MAIN-ONLY] release.yml reuses the green main CI of the same sha; ci runs when there is none (D-REL-CI-REUSE-1)", () => {
    const v = body("ci-verified");
    assert.ok(v.includes("actions: read") && v.includes("contents: read"), v.join("|"));
    assert.deepEqual(v.filter((x) => x.endsWith(": write")), [], "ci-verified writes nothing");
    for (const l of ["GH_TOKEN: ${{ github.token }}", "SHA: ${{ github.sha }}", "REPO: ${{ github.repository }}",
      "green: ${{ steps.check.outputs.green }}", 'run: node scripts/release/ci-verified.mjs >> "$GITHUB_OUTPUT"']) assert.ok(v.includes(l), l);
    // ci tests github.sha (workflow_call checks out the dispatched ref), the same sha ci-verified checks.
    assert.deepEqual(needsOf("ci"), ["route", "ci-verified"]);
    assert.ok(body("ci").includes("uses: ./.github/workflows/ci.yml"));
    assert.ok(body("ci").includes("if: ${{ !cancelled() && !(needs.route.outputs.layout == 'main' && needs.ci-verified.outputs.green == 'true') }}"),
      "ci skips only on the main path with a verified green run; the tag path always runs it");
    const ok = "(needs.ci.result == 'success' || (needs.ci.result == 'skipped' && needs.ci-verified.outputs.green == 'true'))";
    for (const j of ["main-plan", "main-rollback"]) {
      assert.deepEqual(needsOf(j), ["ci-verified", "ci", "route"], j);
      const c = body(j).find((x) => x.startsWith("if:"));
      assert.ok(c.startsWith("if: ${{ !cancelled() && ") && c.endsWith(" && " + ok + " }}"), j + ": " + c);
    }
    // A skipped ci is an ancestor of every main job, so each one names !cancelled() and the success of the job before it.
    const prev = { "main-build": "main-plan", "main-smoke": "main-build", "main-npm": "main-smoke", "main-commit": "main-npm", "main-github-release": "main-commit", "main-close-issues": "main-github-release" };
    for (const [j, p] of Object.entries(prev)) {
      const c = body(j).find((x) => x.startsWith("if:"));
      assert.ok(c.startsWith("if: ${{ !cancelled() && needs." + p + ".result == 'success' && "), j + ": " + c);
    }
  });

  test("[MAIN-ONLY] release.yml main path names no branch but main (no release, no release-staging, no reset)", () => {
    for (const j of MAIN_JOBS) {
      const b = body(j).join("\n");
      for (const bad of ["release-staging", "heads/release", "--ref release", "publish.mjs --stage", "publish.mjs --promote", "scripts/release/rollback.mjs", "--force", "reset --hard"]) {
        assert.ok(!b.includes(bad), j + " must not contain " + bad);
      }
    }
  });

  // Every ${{ }} value a shell reads goes through env: in a main job a line with ${{ is "key: ${{ ... }}" only.
  test("[MAIN-ONLY] release.yml main path: no ${{ }} inside a shell command", () => {
    for (const j of MAIN_JOBS) {
      for (const x of body(j)) {
        if (!x.includes("${{")) continue;
        const cut = x.indexOf(": ");
        assert.ok(cut > 0 && !x.slice(0, cut).includes(" ") && x.slice(cut + 2).startsWith("${{"), j + ": " + x);
      }
    }
  });

  test("[MAIN-ONLY] release.yml main-plan: the guard for latest is the explicit confirm input, passed through env", () => {
    const b = body("main-plan");
    assert.ok(b.includes("CHANNEL: ${{ inputs.channel }}") && b.includes("CONFIRM: ${{ inputs.confirm_latest }}"), b.join("|"));
    assert.ok(b.some((x) => x.startsWith("node scripts/release/plan.mjs --main --channel \"$CHANNEL\" --confirm \"$CONFIRM\"")), b.join("|"));
    assert.ok(b.some((x) => x.startsWith("ref: ${{ github.sha }}")), "plans on the dispatched main head");
  });

  test("[MAIN-ONLY] release.yml main-smoke: three OS, the exact release commit in a local repo, all four agents, tier 2 with own timeout", () => {
    const b = body("main-smoke");
    assert.ok(b.includes("os: [macos-latest, ubuntu-latest, windows-latest]"));
    const t = b.join("\n");
    assert.ok(t.includes("commit-main.mjs --pkg release-out --version \"$VERSION\" --remote \"$bare\""), t);
    for (const a of ["claude-code", "codex", "gemini", "qwen"]) assert.ok(t.includes("smoke.mjs --ref main --layout main --repo \"$bare\" --agent " + a), a);
    for (const a of ["gemini", "qwen"]) {
      const i = b.indexOf("- run: node scripts/release/smoke.mjs --ref main --layout main --repo \"$bare\" --agent " + a);
      assert.ok(i > 0);
      const step = b.slice(i + 1, i + 4);
      assert.ok(step.includes("timeout-minutes: 5") && step.some((x) => x.startsWith("continue-on-error: true")), a + " " + step.join("|"));
    }
  });

  test("[MAIN-ONLY] release.yml main-npm: npm-publish environment, provenance, dist-tag = channel, skip when the version exists", () => {
    const b = body("main-npm");
    const t = b.join("\n");
    assert.ok(b.includes("environment: npm-publish") && b.includes("id-token: write"));
    assert.ok(b.includes("NPM_TAG: ${{ inputs.channel }}"));
    assert.ok(t.includes('npm publish --provenance --access public --tag "$NPM_TAG"'), t);
    assert.ok(!t.includes("--tag next") && !t.includes("--tag latest"), "the tag is never a literal");
    assert.ok(t.includes("npm view") && t.includes("published=true"), "re-run after a failed later job skips a finished publish");
    assert.ok(t.includes("check-npm-tarball.mjs release-out"));
  });

  test("[MAIN-ONLY] release.yml main-commit and main-github-release: one push of main and tag, GitHub release only after it", () => {
    const c = body("main-commit");
    assert.ok(c.includes("contents: write"));
    assert.ok(c.some((x) => x.startsWith("run: node scripts/release/commit-main.mjs --pkg release-out --version \"$VERSION\"")), c.join("|"));
    assert.ok(c.some((x) => x.startsWith("ref: main")) , "commit job checks out main");
    const g = body("main-github-release");
    assert.ok(g.some((x) => x.startsWith("run: node scripts/release/publish.mjs --github-release --version \"$VERSION\" --notes \"$NOTES\"")), g.join("|"));
    assert.ok(g.includes("GH_TOKEN: ${{ github.token }}") && g.includes("contents: write"));
  });

  test("[MAIN-ONLY] release.yml main-rollback: a forward commit through commit-main, only for mode rollback", () => {
    const b = body("main-rollback");
    assert.ok(b.some((x) => x.startsWith("if:") && x.includes("inputs.mode == 'rollback'")), b.join("|"));
    assert.ok(b.some((x) => x.startsWith("run: node scripts/release/commit-main.mjs --rollback-to \"$SHA\"")), b.join("|"));
    assert.ok(b.includes("SHA: ${{ inputs.sha }}") && b.includes("contents: write"));
    for (const j of MAIN_JOBS.filter((x) => x !== "main-rollback")) assert.ok(body(j).some((x) => x.startsWith("if:") && x.includes("inputs.mode != 'rollback'")), j + " skips on rollback");
  });
});

describe("ADR-0013 repo: /release skill", () => {
  // The /release repo skill (impl/13 §13, A12, ADR-0013, DEVIATIONS D-M6-arch-4): the steps an agent
  // follows, in order, and the live-skip streak file it reads and writes.

  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const SKILL = readFileSync(path.join(REPO, ".claude", "skills", "release", "SKILL.md"), "utf8");
  const LINES = SKILL.split("\n");
  const END = LINES.indexOf("---", 1);
  const BODY = LINES.slice(END + 1).join("\n");
  const CONSTANTS = readFileSync(path.join(REPO, "src", "core", "contracts", "constants.ts"), "utf8");

  test("frontmatter: name release, description, disable-model-invocation true", () => {
    assert.equal(LINES[0], "---");
    assert.ok(END > 0, "frontmatter is closed");
    const keys = LINES.slice(1, END).map((l) => l.slice(0, l.indexOf(":")));
    assert.deepEqual(keys, ["name", "description", "disable-model-invocation"]);
    assert.equal(LINES[1], "name: release");
    assert.equal(LINES[3], "disable-model-invocation: true");
  });

  // §13 steps 1-8 in order: each command appears, and after the one before it.
  const ORDER = [
    "git branch --show-current",
    "git status --porcelain",
    "node e2e/cases/run.mjs",
    "npx vitest run",
    "node e2e/live/run.mjs --all",
    "e2e/live/skip-streak.json",
    "e2e/live/cases/v1-migration-",
    "node scripts/release/plan.mjs --dry-run",
    "gh workflow run release.yml",
    "-f sha=$(git rev-parse HEAD)",
    "gh run watch",
  ];
  test("body runs the §13 steps in order", () => {
    let at = -1;
    for (const s of ORDER) {
      const i = BODY.indexOf(s, at + 1);
      assert.ok(i > at, `"${s}" appears after the step before it`);
      at = i;
    }
  });

  test("step 1 needs branch v2 and a clean tree", () => {
    assert.ok(BODY.includes("`v2`"));
    assert.ok(BODY.includes("stop and report what is dirty"));
  });

  test("live-skip streak: limit names LIVE_SKIP_LIMIT with the constants.ts value", () => {
    const decl = CONSTANTS.split("\n").find((l) => l.startsWith("export const LIVE_SKIP_LIMIT = "));
    assert.ok(decl, "constants.ts declares LIVE_SKIP_LIMIT");
    const value = decl.slice("export const LIVE_SKIP_LIMIT = ".length, decl.indexOf(";"));
    assert.ok(BODY.includes(`\`LIVE_SKIP_LIMIT\` (${value})`), `body names LIVE_SKIP_LIMIT (${value})`);
    assert.ok(BODY.includes("`SKIPPED`"));
    assert.ok(BODY.includes("reset it to 0"));
    assert.ok(BODY.includes("add 1"));
  });

  test("skip-live: skips the live steps and passes --skip-live to plan.mjs", () => {
    assert.ok(BODY.includes("/release skip-live"));
    assert.ok(BODY.includes("node scripts/release/plan.mjs --dry-run --skip-live"));
    assert.ok(BODY.includes("Live E2E skipped for this release."));
  });

  test("starting the skill is the approval; one-time steps are never run", () => {
    assert.ok(BODY.includes("Starting the skill is the approval"));
    for (const s of ['ref: "release"', "adding workflows to `main`", "npm deprecate"]) assert.ok(BODY.includes(s), s);
  });

  test("e2e/live/skip-streak.json starts at streak 0", () => {
    const j = JSON.parse(readFileSync(path.join(REPO, "e2e", "live", "skip-streak.json"), "utf8"));
    assert.deepEqual(j, { streak: 0 });
  });
});

describe("ADR-0013 repo: live run paths", () => {
  // D-LEF-2: e2e/live/run.mjs ran on Windows CI and built "D:\D:\a\..." from new URL(import.meta.url).pathname
  // ("/D:/a/..."). Every e2e/live entry script takes its own directory from fileURLToPath(import.meta.url).

  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const SRC = readFileSync(path.join(REPO, "e2e", "live", "run.mjs"), "utf8");

  test("e2e/live/run.mjs finds its root with fileURLToPath, not URL.pathname (Windows drive paths)", () => {
    assert.equal(SRC.includes("new URL(import.meta.url).pathname"), false, "URL.pathname gives /D:/a/... on Windows");
    assert.ok(SRC.includes("fileURLToPath(import.meta.url)"), "root comes from fileURLToPath(import.meta.url)");
  });
});

describe("ADR-0015 repo: command skills", () => {
  // The 3 user command skills (impl/13 §5, D-M6-arch-6): each skills/<name>/SKILL.md equals the
  // drafts.md block skill_<name> verbatim (frontmatter + body), plus one trailing newline.

  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const DRAFTS = readFileSync(path.join(REPO, "docs", "architecture", "prompt-drafts.md"), "utf8");
  const SKILLS = ["ctx-stats", "ctx-doctor", "ctx-upgrade"];
  const TOOL = { "ctx-stats": "ctx_stats", "ctx-doctor": "ctx_doctor", "ctx-upgrade": "ctx_upgrade" };

  function draft(id) {
    const open = `<!-- id: ${id} -->\n\`\`\`text\n`;
    const at = DRAFTS.indexOf(open);
    assert.notEqual(at, -1, `drafts.md has no block ${id}`);
    const start = at + open.length;
    return DRAFTS.slice(start, DRAFTS.indexOf("\n```", start));
  }

  for (const name of SKILLS) {
    test(`skills/${name}/SKILL.md equals drafts.md skill_${name} verbatim`, () => {
      const file = readFileSync(path.join(REPO, "skills", name, "SKILL.md"), "utf8");
      assert.equal(file, draft(`skill_${name}`) + "\n");
    });

    test(`skills/${name}/SKILL.md frontmatter: name, description, disable-model-invocation`, () => {
      const file = readFileSync(path.join(REPO, "skills", name, "SKILL.md"), "utf8");
      const lines = file.split("\n");
      assert.equal(lines[0], "---");
      const end = lines.indexOf("---", 1);
      assert.ok(end > 0, "frontmatter is closed");
      const keys = lines.slice(1, end).map((l) => l.slice(0, l.indexOf(":")));
      assert.deepEqual(keys, ["name", "description", "disable-model-invocation"]);
      assert.equal(lines[1], `name: ${name}`);
      assert.equal(lines[3], "disable-model-invocation: true");
      assert.ok(lines.slice(end + 1).join("\n").includes(`Call the ${TOOL[name]} tool`), "body names its tool");
    });
  }
});

describe("ADR-0015 repo: doc facts", () => {
  // DOCS-SYNC-2026-10-28: doc facts that can drift are read from the code, the package or the raw benchmark data.
  // No regex: plain string checks only.

  const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
  const json = (p) => JSON.parse(read(p));

  // D-REPLACE-TRIGGER-CONST-1 (amends D-R48-TRIGGER-1): owner rule "ana kural hicbir zaman flag env kullanmiyoruz".
  // The replace trigger is the constant 4096; no doc tells users to set CTX_REPLACE_TRIGGER_BYTES. Only the dated
  // DEVIATIONS history may name it.
  test("[D-REPLACE-TRIGGER-CONST-1] no doc names CTX_REPLACE_TRIGGER_BYTES as a setting (DEVIATIONS history only)", () => {
    // Decision records keep the name: DEVIATIONS (history) and ADR-0027 (the decision that removes the setting).
    const HISTORY = new Set(["docs/architecture/DEVIATIONS.md", "docs/architecture/adr/0027-replace-policy.md"]);
    const docs = execFileSync("git", ["ls-files", "*.md"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => f !== "" && !HISTORY.has(f));
    const naming = docs.filter((f) => existsSync(path.join(ROOT, f)) && readRoot(f).includes("CTX_REPLACE_TRIGGER_BYTES"));
    assert.deepEqual(naming, [], "these docs still name CTX_REPLACE_TRIGGER_BYTES");
  });

  test("docs/tools.md names the doctor check range from DOCTOR_CHECK_ORDER", () => {
    const md = read("docs/tools.md");
    const first = DOCTOR_CHECK_ORDER[0];
    const last = DOCTOR_CHECK_ORDER[DOCTOR_CHECK_ORDER.length - 1];
    assert.ok(md.includes(`(${first}–${last},`), `tools.md must say ${first}–${last}`);
  });

  test("docs/tools.md opens ctx_execute and ctx_batch with Code Mode and the bench bytes of a real run (D-TIC-DOCS-1)", () => {
    // Owner 2026-11-03: "Tum web'de, readme'de docslarda her yerde Code Mode felsefesini ... gormek istiyorum".
    const md = read("docs/tools.md");
    const res = json("bench/results/2026-11-01-darwin-arm64.json").results;
    const row = (id) => res.find((r) => r.id === id);
    const B = (n) => `${n.toLocaleString("en-US")} B`;
    const exec = md.slice(md.indexOf("## ctx_execute"), md.indexOf("## ctx_batch"));
    const batch = md.slice(md.indexOf("## ctx_batch"));
    assert.ok(md.indexOf("## ctx_execute") > 0 && md.indexOf("## ctx_batch") > md.indexOf("## ctx_execute"));
    for (const [part, id] of [[exec, "a-git-log-stat-vite"], [batch, "c-install-log"]]) {
      assert.ok(part.split("\n").slice(0, 4).join("\n").includes("Code Mode"), `${id} section opens with the principle`);
      const m = row(id).metrics;
      assert.ok(part.includes(B(m.raw_bytes.median)) && part.includes(B(m.ctx_bytes.median)), `${id} bytes from the results JSON`);
      assert.ok(part.includes(`../bench/results/2026-11-01-darwin-arm64.json`) && part.includes("```"), `${id} links its row and shows the call`);
    }
    // D-TIC-README-2: each section shows the real call in its terminal form, not a bare script.
    const calls = realCalls();
    assert.deepEqual(textFences(exec), [calls.exec.form], "ctx_execute shows the real call as the terminal shows it");
    assert.deepEqual(textFences(batch), [calls.batch.form], "ctx_batch shows the real call as the terminal shows it");
    assert.ok(!md.includes("```js"), "docs/tools.md shows tool calls, not bare scripts");
    for (const n of [calls.exec.read, calls.exec.returned]) assert.ok(exec.includes(B(n)), `ctx_execute lacks ${B(n)}`);
    for (const n of [calls.batch.produced, calls.batch.returned]) assert.ok(batch.includes(B(n)), `ctx_batch lacks ${B(n)}`);
    assert.ok(exec.includes("https://contextmode.ai/docs/"), "the Gateway line links its own page");
    const how = read("docs/how-it-works.md");
    const during = how.slice(how.indexOf("2. **During the call**"), how.indexOf("3. **After the call**"));
    assert.ok(during.includes("Code Mode") && during.includes("tools.md#ctx_execute"), "docs/how-it-works.md names the sandbox step Code Mode");
  });

  test("docs/tools.md says where a doctor report over REPORT_CAP is stored (D-NO-LOSSY-CUT-1)", () => {
    const md = read("docs/tools.md");
    assert.ok(md.includes(REPORT_SOURCE_LABEL));
    assert.ok(md.includes(`${REPORT_CAP.toLocaleString("en-US")} B`));
  });

  test("the Node minimum in package.json engines is the one the README and install page state", () => {
    const min = json("package.json").engines.node.replace(">=", "");
    for (const f of ["README.md", "docs/install/README.md"]) assert.ok(read(f).includes(`Node ${min} or later`), f);
  });

  test("the install page tells Windows users about Git for Windows (D-VT-WINBASH-1)", () => {
    assert.ok(read("docs/install/README.md").includes("Git for Windows"));
  });

  test("Gemini and Qwen pages say the update asks Y/n", () => {
    for (const f of ["docs/install/gemini.md", "docs/install/qwen.md"]) {
      assert.ok(read(f).includes(" extensions update` asks"), f);
      assert.ok(read(f).includes("[Y/n]"), f);
    }
  });

  test("bench/evidence/README.md try-it numbers equal try-it/ab.json", () => {
    const ab = json("bench/evidence/try-it/ab.json");
    const p = ab.pooled;
    const md = read("bench/evidence/README.md");
    const line = md.split("\n").find((l) => l.startsWith('The six "Try It" prompts'));
    assert.ok(line);
    assert.ok(line.includes(`v1 cost ${p.v1.pct}% more`));
    assert.ok(line.includes(`v2 cost ${p.v2.pct}% more`));
    assert.ok(line.includes(`gateway cost ${Math.abs(p.gateway.pct)}% less`));
    const ok = (s) => s.split("/")[0] + " of " + s.split("/")[1];
    assert.ok(line.includes(`Direct passed the task check in ${ok(p.plain_success)} sessions, v1 ${ok(p.v1.success)}, v2 ${ok(p.v2.success)} and the gateway ${ok(p.gateway.success)}`));
    const checks = ab.readme_claims.checks;
    const holds = checks.filter((c) => c.verdict === "HOLDS").length;
    assert.ok(line.includes(`Of ${checks.length} README numbers checked, ${holds} hold`));
  });

  test("MAIN-ONLY.md does not name a plugins/gemini folder: Gemini and Qwen point into plugins/claude-code (D-MO-1)", () => {
    const rows = read("docs/architecture/release/MAIN-ONLY.md").split("\n").filter((l) => l.startsWith("|"));
    assert.ok(rows.every((l) => !l.includes("plugins/gemini/")));
  });

  test("both DEVIATIONS files say which file holds which rows", () => {
    assert.ok(read("docs/architecture/DEVIATIONS.md").includes("docs/architecture/modules/DEVIATIONS.md"));
    assert.ok(read("docs/architecture/modules/DEVIATIONS.md").includes("docs/architecture/DEVIATIONS.md"));
  });
});

describe("ADR-0015 repo: README agent lines", () => {
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const README = readFileSync(path.join(REPO, "README.md"), "utf8");
  const GUIDE = readFileSync(path.join(REPO, "docs/install/README.md"), "utf8");

  test("readme-agents: one row per adapter, sorted by name", () => {
    const rows = agentRows();
    assert.deepEqual(rows.map((r) => r.id).sort(), ADAPTERS.map((a) => a.id).sort());
    const names = rows.map((r) => r.name);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
  });

  test("readme-agents: every host row says it has hooks, from its hookChannel in table.ts", () => {
    const rows = agentRows();
    assert.equal(rows.length, 11); // omp is the 11th (ADR-0026 M8, D-OMP-DOCS-1)
    for (const r of rows) {
      const a = ADAPTERS.find((x) => x.id === r.id);
      assert.ok(a.hookChannel, `${r.id} has a hookChannel`);
      assert.ok(r.hooks.startsWith("yes"), `${r.id} hooks cell: ${r.hooks}`);
      assert.ok(r.hooks.includes(HOOK_WORDS[a.hookChannel.kind]), `${r.id} hooks cell names the ${a.hookChannel.kind} channel: ${r.hooks}`);
      assert.equal(r.skills, "yes", r.id);
      assert.ok(r.install.length > 0, r.id);
    }
  });

  test("readme-agents: D-README-INPROC-WORDS-1 user text says plugin inside the agent, never in-process", () => {
    const rows = Object.fromEntries(agentRows().map((r) => [r.id, r]));
    for (const id of ["pi", "opencode"]) {
      assert.ok(rows[id].hooks.includes("the plugin's own event handlers"), `${id} hooks cell: ${rows[id].hooks}`);
    }
    assert.equal(rows.pi.mcp, "ctx tools built into the plugin");
    assert.ok(!/in[- ]process/i.test(Object.values(HOOK_WORDS).join(" ")), "HOOK_WORDS has no in-process wording");
    for (const rel of ["README.md", "docs/install/README.md", "docs/how-it-works.md", "docs/install/pi.md", "docs/install/opencode.md"]) {
      const text = readFileSync(path.join(REPO, rel), "utf8");
      assert.ok(!/in[- ]process/i.test(text), `${rel} still says in-process / in process`);
    }
    const guide = readFileSync(path.join(REPO, "docs", "install", "README.md"), "utf8");
    assert.ok(guide.includes("Hooks reach each agent in one of three ways"), "the guide sentence stays");
    assert.ok(guide.includes("plugin inside the agent (OpenCode, Pi, OMP)"), "the guide sentence names the plugin inside the agent");
  });

  test("readme-agents: each install block ends with one generated line: Hooks ✓ · MCP ✓ · Skills ✓ with the host detail in plain words; the agent table is gone (D-README-AGENT-LINES-1, D-README-DWELL-1)", () => {
    // Owner 2026-11-02: "Supported agents bu table e gerek var mi burdaki bilgiler install adiminda da verebilirsin kisaca linkleri vs".
    const lines = renderAgentLines();
    assert.deepEqual(Object.keys(lines).sort(), ADAPTERS.map((a) => a.id).sort());
    for (const r of agentRows()) {
      const l = lines[r.id];
      assert.ok(l.startsWith(LINE_PREFIX + " ("), `${r.id}: ${l}`);
      for (const need of [" · MCP ✓", " · Skills ✓"]) assert.ok(l.includes(need), `${r.id} line lacks ${need}`);
      assert.ok(!l.includes("`"), `${r.id} line holds inline code: ${l}`);
      assert.ok(!l.includes("Guide:") && !l.includes("]("), `${r.id} line holds a link (D-README-LINKS-2): ${l}`);
    }
    assert.deepEqual(checkAgentLines(GUIDE), []);
    for (const bad of ["| Agent | Hooks |", "## Supported agents", "#supported-agents", "agents:install:start"]) {
      assert.ok(!README.includes(bad), `README has ${bad}`);
      assert.ok(!GUIDE.includes(bad), `install guide has ${bad}`);
    }
    for (const text of [README, GUIDE, Object.values(lines).join("\n")]) {
      assert.ok(!text.includes("MCP only"), "the words MCP only are gone");
      assert.ok(!text.includes("| full |"), "no full label");
    }
    assert.ok(!readFileSync(path.join(REPO, "src", "cli", "commands.ts"), "utf8").includes("MCP only"));
    datedRow("D-README-AGENT-LINES-1", "Supported agents bu table e gerek var mi");
  });

  test("readme-agents: install cell is the page's native command, or npm + context-mode setup", () => {
    const by = Object.fromEntries(agentRows().map((r) => [r.id, r.install]));
    assert.ok(by["claude-code"].includes("claude plugin install"), by["claude-code"]);
    assert.ok(by.codex.includes("codex plugin add"), by.codex);
    assert.ok(by.gemini.includes("gemini extensions install"), by.gemini);
    assert.ok(by.pi.includes("pi install"), by.pi);
    for (const id of ["copilot-cli", "kiro", "vscode"]) assert.ok(by[id].includes("context-mode setup"), by[id]);
    assert.ok(by.zcode.includes("zcode plugins install"), by.zcode);
  });

  test("readme-agents: the install cell holds every command of the page's native fence, joined by <br> (D-README-INSTALL-CELL-1)", () => {
    // Owner main rule: "tum agentlerin kendi native install commandleri ne ise onlari kullanalim userler yabancilik cekmesin".
    // A reader who copies the cell runs the whole install: Claude Code and Codex need the marketplace step first.
    const by = Object.fromEntries(agentRows().map((r) => [r.id, r.install]));
    assert.equal(by["claude-code"], "`claude plugin marketplace add mksglu/context-mode`<br>`claude plugin install context-mode@context-mode`");
    assert.equal(by.codex, "`codex plugin marketplace add mksglu/context-mode`<br>`codex plugin add context-mode@context-mode`");
    assert.ok(!by.gemini.includes("<br>") && !by.pi.includes("<br>"), "one-command agents keep one command");
    const rows = readFileSync(path.join(REPO, "docs/architecture/DEVIATIONS.md"), "utf8").split("\n").filter((l) => l.startsWith("| D-README-INSTALL-CELL-1 |"));
    assert.equal(rows.length, 1, "DEVIATIONS has one D-README-INSTALL-CELL-1 row");
    assert.ok(rows[0].includes("tum agentlerin kendi native install commandleri"), "the row quotes the owner");
  });

  test("readme-agents: a hand edit, a missing block or a table back in the install guide fails the check; --write is stable", () => {
    const lines = renderAgentLines();
    const edited = GUIDE.replace(lines.codex, lines.codex.replace("Hooks ✓", "Hooks: no"));
    assert.notEqual(edited, GUIDE, "fixture edit did not apply");
    assert.ok(checkAgentLines(edited).some((p) => p.startsWith("codex:")), checkAgentLines(edited).join("\n"));
    const missing = GUIDE.replace('id="install-codex">', 'id="install-x">');
    assert.ok(checkAgentLines(missing).some((p) => p.startsWith("codex:")), checkAgentLines(missing).join("\n"));
    assert.ok(checkAgentLines(GUIDE + "\n| Agent | Hooks | MCP |\n").some((p) => p.includes("table")));
    assert.equal(writeAgentLines(GUIDE), GUIDE, "--write on a clean install guide changes nothing");
  });

  test("readme-agents: every install block starts closed: the agent's own install fence, then one fence of # update, # check, # remove, each line copied from its page (D-README-DWELL-1)", () => {
    const blocks = renderAgentBlocks();
    for (const r of agentRows()) {
      const b = blocks[r.id];
      assert.ok(b.startsWith(`<details id="install-${r.id}"><summary>`), `${r.id} block starts closed: ${b.split("\n")[0]}`);
      assert.ok(GUIDE.includes(b), `${r.id}: install guide holds the rendered block`);
      const f = b.split("```sh\n").slice(1).map((s) => s.slice(0, s.indexOf("\n```")).split("\n"));
      assert.equal(f.length, 2, `${r.id}: two sh fences`);
      const second = f[1];
      const [u, c, rm] = ["# update", "# check", "# remove"].map((x) => second.indexOf(x));
      assert.ok(u === 0 && c > u + 1 && rm > c + 1 && rm < second.length - 1, `${r.id}: update, check and remove, each with a command: ${second.join(" / ")}`);
      const page = readFileSync(path.join(REPO, "docs", "install", `${r.id}.md`), "utf8");
      for (const cmd of [...f[0], ...second]) if (!cmd.startsWith("# ")) assert.ok(page.split("\n").includes(cmd), `${r.id}: "${cmd}" is not a line of its page`);
      if (!f[0][0].startsWith("npm ")) {
        const checks = second.slice(c + 1, rm);
        assert.ok(checks.every((l) => !l.startsWith("context-mode ")), `${r.id}: the check uses the agent's own command: ${checks.join(" / ")}`);
      }
      assert.ok(!b.includes("Update: `") && !b.includes("Check: `"), `${r.id}: the inline-code paragraph is gone`);
    }
    const codex = blocks.codex.split("```sh\n")[1].split("\n```")[0].split("\n");
    assert.equal(codex[codex.length - 1], "context-mode setup --agents codex", "Codex: the trust step is the last line of the install fence");
    assert.ok(codex[codex.length - 3].startsWith("# "), "Codex: a short comment names the trust step (D-README-DWELL-2: the npm line sits before the setup line)");
    for (const line of GUIDE.split("\n")) assert.ok(!(line.startsWith("<details") && / open[ >]/.test(line)), `a details block starts open: ${line.slice(0, 80)}`);
    const opened = GUIDE.replace('<details id="install-pi">', '<details open id="install-pi">');
    assert.notEqual(opened, GUIDE, "fixture edit did not apply");
    assert.ok(checkAgentLines(opened).some((p) => p.includes("starts open")), checkAgentLines(opened).join("\n"));
  });

  test("readme-agents: a picker line links every block in order; an agent's own install removes with its own command; Codex gets the context-mode command before its trust step (D-README-DWELL-2)", () => {
    const start = GUIDE.indexOf("\n## Per-agent install, update, check and remove\n");
    const head = GUIDE.slice(start, GUIDE.indexOf('<details id="install-', start));
    const pick = head.split("\n").find((l) => l.startsWith("Pick your agent: "));
    assert.ok(pick, "Per-agent section has a picker line");
    const anchors = pick.split("](#").slice(1).map((s) => s.slice(0, s.indexOf(")")));
    const order = GUIDE.split('<details id="').slice(1).map((s) => s.slice(0, s.indexOf('"'))).filter((s) => s.startsWith("install-"));
    assert.equal(order.length, ADAPTERS.length);
    assert.deepEqual(anchors, order, "the picker names each block once, in order");
    for (const r of agentRows()) {
      if (!r.cmds.own) continue;
      const bin = r.cmds.install[0].split(" ")[0];
      for (const l of r.cmds.remove) assert.ok(l.startsWith(bin + " "), `${r.id}: remove uses ${bin}: ${l}`);
    }
    assert.ok(renderAgentBlocks().pi.includes("\n# remove\npi remove npm:context-mode\n"), "Pi removes with pi remove");
    const codex = renderAgentBlocks().codex.split("```sh\n")[1].split("\n```")[0].split("\n");
    assert.deepEqual(codex.slice(-2), ["npm i -g context-mode", "context-mode setup --agents codex"], "Codex installs the context-mode command, then trusts the hooks");
  });

  test("readme-agents: README keeps no per-agent install blocks; the install guide holds the per-agent commands", () => {
    assert.ok(!README.includes('id="install-'), "README no longer has per-agent install blocks");
    assert.ok(README.includes("](docs/install/README.md#per-agent-install-update-check-and-remove)"), "README points at the per-agent guide section");
    assert.ok(GUIDE.includes("## Per-agent install, update, check and remove"), "the guide has the per-agent section");
  });
});

describe("ADR-0014 repo: issue forms", async () => {
  // Unit test for .github issue forms (13-build-release.md §6, ADR-0014 §5).
  // Runs the same line checks as the live case repo-github-files.

  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { check } = await import(pathToFileURL(path.join(REPO, "e2e", "checks", "repo-github-files.mjs")).href);

  test("issue forms, removed files and no pull_request trigger match 13-build-release §6", () => {
    const r = check();
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
  });

  test("e2e check mirror of AGENT_IDS matches src contract", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(path.join(REPO, "e2e", "checks", "repo-github-files.mjs"), "utf8");
    for (const id of AGENT_IDS) assert.ok(src.includes(`"${id}"`), id);
  });
});

// ADR-0024: every test file is listed in docs/architecture/TEST-LAYOUT.md. A fix puts its red test in the file of its area, never in a new file.
describe("ADR-0024 test layout: every test file is in the table", { concurrency: CONC }, () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const TABLE = readFileSync(path.join(ROOT, "docs", "architecture", "TEST-LAYOUT.md"), "utf8");

  function walk(dir, suffix, acc) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "fixtures") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, suffix, acc);
      else if (e.name.endsWith(suffix)) acc.push(path.relative(ROOT, p).split(path.sep).join("/"));
    }
    return acc;
  }

  function unlisted(files) {
    return files.filter((f) => !TABLE.includes("`" + f + "`"));
  }

  const hint = (f) => f.map((x) => x + ": add the test to the file that owns its ADR area (see docs/architecture/TEST-LAYOUT.md); a new area needs a table row and an ADR first").join("\n");

  test("every *.test.mjs under tests is listed in docs/architecture/TEST-LAYOUT.md", () => {
    const files = walk(path.join(ROOT, "tests"), ".test.mjs", []);
    assert.ok(files.length > 0);
    const bad = unlisted(files);
    assert.deepEqual(bad, [], hint(bad));
  });

  test("every case file under e2e/cases is listed in docs/architecture/TEST-LAYOUT.md", () => {
    const files = walk(path.join(ROOT, "e2e", "cases"), ".e2e.mjs", []);
    assert.ok(files.length > 0);
    const bad = unlisted(files);
    assert.deepEqual(bad, [], hint(bad));
  });

  test("the guard finds an unlisted file (self-check on a name that is not in the table)", () => {
    assert.deepEqual(unlisted(["tests/9999-not-an-area.test.mjs"]), ["tests/9999-not-an-area.test.mjs"]);
  });

  test("no tracked text file holds a merge conflict marker line (D-NO-CONFLICT-MARKER-1)", () => {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
    const exts = [".md", ".mjs", ".ts", ".json", ".yml", ".yaml"];
    const hits = [];
    for (const rel of out.split("\0")) {
      if (!exts.some((e) => rel.endsWith(e))) continue;
      let text;
      try { text = readFileSync(path.join(ROOT, rel), "utf8"); } catch { continue; }
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith("<<<<<<< ") || lines[i].startsWith(">>>>>>> ")) hits.push(rel + ":" + (i + 1));
      }
    }
    assert.deepEqual(hits, [], "merge conflict marker left in: " + hits.join(", "));
  });
});
});

describe("ADR-0015 / ADR-0024 repo: no dev folders, no v2 dir names (D-REPO-CLEAN-1)", () => {
  // The release tree holds no dev folders. Design citations to deleted files are permalinks pinned to a commit.
  // Literal string checks only (no regex as mechanism).
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const NAMES = ["tests/v2/", "docs/v2/", "tickets/", ".impl/"];
  // These may name the old paths: history rows, frozen data, the changelog, and the guards themselves.
  const EXEMPT = (f) => f === "docs/architecture/DEVIATIONS.md" || f === "docs/architecture/modules/DEVIATIONS.md" ||
    f.startsWith("bench/fixtures/data/") || f.startsWith("CHANGELOG") ||
    // generated case pages and their stored replies quote those fixture bytes word for word (D-BENCH-PAGES-1)
    /^bench\/[a-g]-[a-z-]+\/README\.md$/.test(f) || /^bench\/results\/[^/]+-replies\.json$/.test(f) ||
    f === "tests/0014-repo-hygiene.test.mjs" || f === "build/check-removed.mjs";
  const HEX = "0123456789abcdef";
  // True when the text just before position i ends with "/blob/<40 hex>/" or "/tree/<40 hex>/".
  function pinned(text, i) {
    const sha = text.slice(Math.max(0, i - 41), i - 1);
    if (text[i - 1] !== "/" || sha.length !== 40 || ![...sha].every((c) => HEX.includes(c))) return false;
    const kind = text.slice(Math.max(0, i - 47), i - 41);
    return kind === "/blob/" || kind === "/tree/";
  }
  function unpinned(text, name) {
    const out = [];
    for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
      // the name must start a path: the char before is not a letter, digit, "_", "-" or "."
      const p = i === 0 ? "" : text[i - 1];
      if (p !== "" && (p === "_" || p === "-" || p === "." || (p >= "a" && p <= "z") || (p >= "A" && p <= "Z") || (p >= "0" && p <= "9"))) continue;
      if (!pinned(text, i)) out.push(i);
    }
    return out;
  }

  test("no directory named v2 under tests/ or docs/", () => {
    const hits = tracked.filter((f) => (f.startsWith("tests/") || f.startsWith("docs/")) && f.split("/").includes("v2"));
    assert.deepEqual(hits, []);
  });

  test("tickets/, .impl/ and scripts/v1-cases/ hold no tracked file", () => {
    const hits = tracked.filter((f) => f.startsWith("tickets/") || f.startsWith(".impl/") || f.startsWith("scripts/v1-cases/"));
    assert.deepEqual(hits, []);
  });

  test("metrics/ does not exist (D-REPO-NO-METRICS-1)", () => {
    assert.deepEqual(tracked.filter((f) => f.startsWith("metrics/")), []);
    assert.equal(existsSync(path.join(ROOT, "metrics")), false);
  });

  test("no tracked file names tests/v2/, docs/v2/, tickets/ or .impl/ outside a SHA-pinned permalink", () => {
    const hits = [];
    for (const f of tracked) {
      if (EXEMPT(f)) continue;
      let text;
      try { text = readFileSync(path.join(ROOT, f), "utf8"); } catch { continue; }
      if (text.includes("\0")) continue;
      for (const n of NAMES) if (unpinned(text, n).length) hits.push(f + " names " + n);
    }
    assert.deepEqual(hits, []);
  });

  test("pinned(): a permalink passes, a bare path and a short sha fail", () => {
    const sha = "274600e2ffab843e89c1dfa09b0d649e650c962f";
    const ok = "https://github.com/mksglu/context-mode/blob/" + sha + "/tickets/x.md";
    assert.equal(pinned(ok, ok.indexOf("tickets/")), true);
    const tree = "https://github.com/mksglu/context-mode/tree/" + sha + "/docs/v2/review";
    assert.equal(pinned(tree, tree.indexOf("docs/v2/")), true);
    assert.equal(pinned("see tickets/x.md", 4), false);
    const short = "https://github.com/mksglu/context-mode/blob/274600e2/tickets/x.md";
    assert.equal(pinned(short, short.indexOf("tickets/")), false);
    assert.deepEqual(unpinned("a tickets/x and my-tickets/y", "tickets/"), [2]);
  });
});

describe("ADR-0015 repo: README thesis, links and figures (D-README-THESIS-1)", () => {
  // Owner 2026-11-01: the README is written as a paper. Every relative link and image must exist, the figures stay
  // under 2 MB and out of the npm tarball, there is no CITATION.cff (D-README-NO-CITE-1), and runs that failed their own
  // pre-registered rule never appear as a number.
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const readRepo = (rel) => readFileSync(path.join(REPO, rel), "utf8");

  test("CONTRIBUTING.md links and the issue bot's AGENT_ISSUE.md exist in the repo (D-AGENT-ISSUE-1)", async () => {
    const { missingTargets } = await import("../build/readme-links.mjs");
    assert.deepEqual(missingTargets(readRepo("CONTRIBUTING.md"), REPO), []);
    assert.ok(readRepo(".github/scripts/issue-intake-act.mjs").includes("/.github/AGENT_ISSUE.md"));
    assert.ok(readRepo(".github/AGENT_ISSUE.md").startsWith("# Filing a context-mode issue (for coding agents)"));
  });

  test("AGENT_ISSUE.md is a repro brief: facts with commands, clean-state repro, next check, redaction, template with the bot's headings (D-AGENT-ISSUE-2)", async () => {
    // Owner 2026-11-02: "repro stepleri onemli"; the brief answers "how would I reproduce and fix this if it came to me".
    const { ISSUE_FORM_HEADINGS: REQUIRED_HEADINGS, ISSUE_AGENT_RULES } = await import("../src/core/contracts/constants.ts");
    const text = readRepo(".github/AGENT_ISSUE.md");
    // D-INTAKE-SCORE-1: the brief, the agent-report form and the constant hold the same numbered rules, word for word.
    const form = readRepo(".github/ISSUE_TEMPLATE/agent-report.yml");
    ISSUE_AGENT_RULES.forEach((r, i) => {
      assert.ok(text.includes(`\n${i + 1}. ${r}\n`), "AGENT_ISSUE.md rule " + (i + 1));
      assert.ok(form.includes(`\n        ${i + 1}. ${r}\n`), "agent-report.yml rule " + (i + 1));
    });
    for (const fact of ["ctx_doctor", "ctx-report", "context-mode", "Node", "fresh project", "exact output", "expected", "source file", "one bug", "same problem", "secret"]) {
      assert.ok(ISSUE_AGENT_RULES.some((r) => r.includes(fact)), "rules must name: " + fact);
    }
    const mustHold = [
      "## 1. Collect these facts", "## 2. Reproduce from a clean state", "## 3. Check the newest next release",
      "## 4. Redact", "## 5. Fill in this template", "## 6. A filled example", "## Rules",
      "node --version", "uname -sm", "context-mode doctor", "ctx_doctor", "hook-errors.log", "sqlite3 -readonly",
      "events", "mktemp -d", "HOME=", "wc -c", "npm view context-mode dist-tags",
      "claude plugin marketplace add", "codex plugin add", "gemini extensions install", "pi install", "opencode plugin add",
      "Expected", "Actual", "Reproduced:", "gh issue create",
    ];
    for (const needle of mustHold) assert.ok(text.includes(needle), "AGENT_ISSUE.md must hold: " + needle);
    // The fill-in template carries every heading the intake check requires, in the check's order.
    const tpl = text.slice(text.indexOf("## 5. Fill in this template"));
    let at = -1;
    for (const h of REQUIRED_HEADINGS) {
      const i = tpl.indexOf("### " + h + "\n", at + 1);
      assert.ok(i > at, "template heading missing or out of order: ### " + h);
      at = i;
    }
    for (const field of ["context-mode version:", "Install route:", "Agent and version:", "OS and arch:", "Node version:", "Reproduced:"]) {
      assert.ok(tpl.includes(field), "template field missing: " + field);
    }
    // Positive wording (owner rule), no "v2" in prose, no banned product word: whole-word scan by character walk.
    const words = [];
    let w = "";
    for (const ch of text.toLowerCase()) {
      if ((ch >= "a" && ch <= "z") || ch === "'") w += ch;
      else { if (w) words.push(w); w = ""; }
    }
    if (w) words.push(w);
    for (const bad of ["not", "no", "never", "without", "cannot", "none", "nothing", "rtk"]) {
      assert.ok(!words.includes(bad), "AGENT_ISSUE.md must use positive wording, found: " + bad);
    }
    assert.ok(!words.some((x) => x.endsWith("n't")), "AGENT_ISSUE.md holds an n't word");
    assert.ok(!text.includes("v2"), 'AGENT_ISSUE.md must not say "v2"');
    assert.ok(!text.includes('{"report"'), "ctx_doctor takes no arguments (ctxDoctorSchema is empty and strict)");
  });

  test("readme-links: finds markdown targets and HTML src/srcset/href targets", async () => {
    const { readmeTargets, localPath, missingTargets } = await import("../build/readme-links.mjs");
    const text = '[a](docs/x.md#y) ![b](https://e.com/p.png)\n<img src="a/b.png" alt="b"> <source srcset="c.png" media="m"> <a href="#top">t</a>';
    assert.deepEqual(readmeTargets(text), ["docs/x.md#y", "https://e.com/p.png", "a/b.png", "c.png", "#top"]);
    assert.equal(localPath("./docs/x.md#y"), "docs/x.md");
    assert.equal(localPath('LICENSE "title"'), "LICENSE");
    const dir = mkdtempSync(path.join(tmpdir(), "readme-links-"));
    try {
      mkdirSync(path.join(dir, "a"));
      writeFileSync(path.join(dir, "a", "b.png"), "x");
      assert.deepEqual(missingTargets(text, dir), ["docs/x.md#y", "c.png"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("README: every relative link and image path exists", async () => {
    const { missingTargets } = await import("../build/readme-links.mjs");
    assert.deepEqual(missingTargets(readRepo("README.md"), REPO), []);
  });

  const devRow = (id, quote) => {
    const rows = readRepo("docs/architecture/DEVIATIONS.md").split("\n").filter((l) => l.startsWith(`| ${id} |`));
    assert.equal(rows.length, 1, `DEVIATIONS has one ${id} row`);
    assert.ok(rows[0].includes(quote), `the ${id} row quotes the owner`);
  };
  test("README figures: one original SVG wordmark, the animated demo with still fallback, and light/dark speed chart", async () => {
    const { README_ASSET_DIR, README_IMAGES_MAX_BYTES, readmeImageBytes } = await import("../build/readme-links.mjs");
    const readme = readRepo("README.md");
    const dir = path.join(REPO, README_ASSET_DIR);
    assert.deepEqual(readdirSync(dir).sort(), ["context-mode.svg", "demo-still.svg", "demo.svg", "speed-dark.svg", "speed-light.svg"]);
    assert.ok(readme.startsWith('<div align="center">'), "the mark block is centered");
    const markTag = readme.slice(readme.indexOf(`<img src="${README_ASSET_DIR}/context-mode.svg"`)).split(">")[0];
    assert.ok(markTag.includes(`src="${README_ASSET_DIR}/context-mode.svg"`), "README uses the drawn mark");
    assert.ok(markTag.includes('width="380"') && /alt="[^"]+"/.test(markTag), "the mark has a fixed width and non-empty alt text");
    const pictures = readme.match(/<picture>[\s\S]*?<\/picture>/g) ?? [];
    assert.equal(pictures.length, 2, "README has two picture blocks");
    assert.equal(readme.split("<picture>").length - 1, readme.split("</picture>").length - 1, "picture tags are balanced");
    const demoPic = pictures.find((p) => p.includes("demo-still.svg"));
    assert.ok(demoPic, "the demo picture holds its still fallback");
    assert.ok(demoPic.includes(`<source media="(prefers-reduced-motion: reduce)" srcset="${README_ASSET_DIR}/demo-still.svg">`), "the demo source couples reduced-motion to the still");
    assert.ok(demoPic.includes(`<img src="${README_ASSET_DIR}/demo.svg"`), "the demo picture holds demo.svg as its img");
    assert.ok(demoPic.indexOf("<source") < demoPic.indexOf("<img"), "the demo source precedes its img");
    const speedPic = pictures.find((p) => p.includes("speed-dark.svg"));
    assert.ok(speedPic, "the chart picture holds its dark source");
    assert.ok(speedPic.includes(`<source media="(prefers-color-scheme: dark)" srcset="${README_ASSET_DIR}/speed-dark.svg">`), "the chart source couples dark mode to the dark SVG");
    assert.ok(speedPic.includes(`<img src="${README_ASSET_DIR}/speed-light.svg"`), "the chart picture holds speed-light.svg as its img");
    assert.ok(speedPic.indexOf("<source") < speedPic.indexOf("<img"), "the chart source precedes its img");
    const svgs = Object.fromEntries(["context-mode.svg", "demo.svg", "demo-still.svg", "speed-dark.svg", "speed-light.svg"].map((f) => [f, readRepo(`${README_ASSET_DIR}/${f}`)]));
    for (const [f, svg] of Object.entries(svgs)) {
      assert.ok(svg.startsWith("<svg ") && svg.trimEnd().endsWith("</svg>"), `${f} is a complete SVG`);
      for (const bad of ["<script", "href=", "<foreignObject", "<animate", "<set "]) assert.ok(!svg.includes(bad), `${f} holds active or external content: ${bad}`);
      assert.ok(!/\son[a-z]+\s*=/i.test(svg), `${f} holds an event-handler attribute`);
      assert.ok(!/url\(\s*['"]?https?:/i.test(svg), `${f} references an outside URL`);
    }
    assert.ok(svgs["context-mode.svg"].includes('viewBox="0 0 384 224"') && !svgs["context-mode.svg"].includes("<text"), "the mark is an SVG with no text");
    assert.ok(svgs["demo.svg"].includes("<style>") && svgs["demo.svg"].includes("@keyframes"), "the demo is CSS-animated");
    for (const f of ["context-mode.svg", "demo-still.svg", "speed-dark.svg", "speed-light.svg"]) assert.ok(!svgs[f].includes("<style>") && !svgs[f].includes("@keyframes"), `${f} has no animation style`);
    const viewBox = (svg) => /viewBox="([^"]+)"/.exec(svg)?.[1];
    assert.equal(viewBox(svgs["demo-still.svg"]), viewBox(svgs["demo.svg"]), "the still matches the demo frame size");
    assert.ok(svgs["demo-still.svg"].includes("2,477 B") && svgs["demo-still.svg"].includes("108,894 B"), "the still shows the demo's last frame");
    for (const f of ["demo.svg", "demo-still.svg", "speed-dark.svg", "speed-light.svg"]) {
      const size = statSync(path.join(dir, f)).size;
      assert.ok(size > 0 && size < 60 * 1024, `${f} is non-empty and under 60 KB`);
    }
    assert.ok(readmeImageBytes(REPO) <= README_IMAGES_MAX_BYTES, `README images ${readmeImageBytes(REPO)} B over 2 MB`);
  });

  test("README figures stay out of the npm tarball", () => {
    const files = JSON.parse(readRepo("package.json")).files ?? [];
    assert.ok(files.every((f) => !f.startsWith("docs")), `package.json files ships docs: ${files.join(", ")}`);
    const manifests = readRepo("build/manifests.ts");
    const out = manifests.slice(manifests.indexOf("export const OUT_FILES"), manifests.indexOf("].slice().sort()"));
    assert.ok(!out.includes('"docs'), "OUT_FILES names a docs path");
  });

  test("README line cap is 700 (D-TIC-README-3, was 650 by D-TIC-README-1, 600 by D-README-DWELL-1, 400 before) and its DEVIATIONS row quotes the owner", async () => {
    const { README_MAX_LINES } = await import("../src/core/contracts/constants.ts");
    assert.equal(README_MAX_LINES, 700);
    const rows = readRepo("docs/architecture/modules/DEVIATIONS.md").split("\n").filter((l) => l.includes("(D-README-THESIS-1)"));
    assert.equal(rows.length, 1);
    assert.ok(rows[0].includes("akademik bir tez"));
  });

  test("README has its parts, the plain runtime note, no citation file and no badge wall (D-README-NO-CITE-1, D-README-OSS-1)", () => {
    const readme = readRepo("README.md");
    const SECTIONS = ["## From source", "## Measured", "## Status", "## Tools", "## How it works", "## Security and privacy", "## Docs", "## Published installs (original TypeScript program)", "## Contributing", "## Credits and license"];
    let at = -1;
    for (const part of SECTIONS) {
      const i = readme.indexOf("\n" + part + "\n");
      assert.ok(i > at, `README lacks ${part} after the section before it`);
      at = i;
    }
    const noteAt = readme.indexOf("**The runtime is Blood; the package around it is mixed.**");
    assert.ok(noteAt > readme.indexOf("</details>") && noteAt < readme.indexOf("\n## From source\n"), "README has the plain runtime note right under the mark and links");
    assert.ok(!readme.includes("img.shields.io"), "README has no badges");
    assert.ok(readme.indexOf("## From source") < readme.indexOf("## Published installs"), "the from-source path comes before the published installs");
    assert.ok(readme.includes("not the Blood binary in this repository"), "the published installs say which program they ship");
    assert.ok(!existsSync(path.join(REPO, "CITATION.cff")), "CITATION.cff is back (owner 2026-11-01: CITATION.cff e gerek yok)");
    for (const bad of ["## Cite", "```bibtex", "CITATION.cff"]) assert.ok(!readme.includes(bad), `README has ${bad}`);
    for (const bad of ["65.5%", "54.9%", "$2.49", "$1.88", "80x", "315 KB becomes", "$7.24", "-59.0%"]) assert.ok(!readme.includes(bad), `README quotes failed-run figure ${bad}`);
    for (const line of readme.split("\n").filter((x) => x.includes("43.8%"))) assert.ok(line.includes("15 of 20"), "-43.8% without its task-check loss");
  });

  test("README holds no GitHub alert block: each note is a plain line (D-README-PLAIN-1)", () => {
    const readme = readRepo("README.md");
    for (const line of readme.split("\n")) assert.ok(!line.startsWith("> [!"), `README has an alert block: ${line}`);
    for (const kind of ["IMPORTANT", "TIP", "NOTE", "WARNING", "CAUTION"]) assert.ok(!readme.includes(`[!${kind}]`), `README has [!${kind}]`);
    const min = JSON.parse(readRepo("package.json")).engines.node.replace(">=", "");
    assert.ok(readme.includes(`Node ${min} or later`), "the Node line stays as a plain line");
    datedRow("D-README-PLAIN-1", "bu mor-yesil renklendirmeler AI-Sloppy gozukuyor");
  });

  test("README Measured, docs/measurements.md and speed SVGs agree; From source commands match the build", () => {
    const readme = readRepo("README.md");
    const doc = readRepo("docs/measurements.md");
    const sec = readme.slice(readme.indexOf("\n## Measured\n"), readme.indexOf("\n## Status\n"));
    const rows = [
      ["`PreToolUse` deny, `release-out/hook --agent claude-code`", "`PreToolUse` deny, `release-out/hook`", "hook"],
      ["MCP `ctx_index` round trip, `release-out/hook server --agent claude-code`", "MCP `ctx_index` over `release-out/hook server`", "index"],
      ["MCP `ctx_search` round trip, `release-out/hook server --agent claude-code`", "MCP `ctx_search` over `release-out/hook server`", "search"],
    ];
    const medians = {};
    for (const [readmeLabel, docLabel, key] of rows) {
      const docLine = doc.split("\n").find((l) => l.startsWith(`| ${docLabel} |`));
      assert.ok(docLine, `docs/measurements.md lacks ${docLabel}`);
      const docCells = docLine.split("|").map((s) => s.trim());
      const median = Number(docCells[2].split(" ")[0]);
      const p90 = Number(docCells[3].split(" ")[0]);
      const readmeLine = sec.split("\n").find((l) => l.startsWith(`| ${readmeLabel} |`));
      assert.ok(readmeLine, `README Measured lacks ${readmeLabel}`);
      const readmeCells = readmeLine.split("|").map((s) => s.trim());
      assert.equal(Number(readmeCells[2].split(" ")[0]), Math.round(median * 10) / 10, `README median for ${key} matches docs/measurements.md`);
      assert.equal(Number(readmeCells[3].split(" ")[0]), Math.round(p90 * 10) / 10, `README slowest tenth for ${key} matches docs/measurements.md`);
      medians[key] = Math.round(median * 10) / 10;
    }
    for (const fact of ["Median of 25 runs each after warmup", "Linux x64, Node 24.22.1, 2026-12-31"]) assert.ok(sec.includes(fact), `README Measured lacks ${fact}`);
    for (const fact of ["25 runs after warmup", "Node 24.22.1", "2026-12-31"]) assert.ok(doc.includes(fact), `docs/measurements.md lacks ${fact}`);
    for (const f of ["speed-dark.svg", "speed-light.svg"]) {
      const svg = readRepo(`docs/assets/readme/${f}`);
      assert.ok(svg.includes(`PreToolUse deny ${medians.hook} milliseconds`), `${f} desc lacks the hook median`);
      assert.ok(svg.includes(`MCP ctx_index ${medians.index} milliseconds`), `${f} desc lacks the ctx_index median`);
      assert.ok(svg.includes(`MCP ctx_search ${medians.search} milliseconds`), `${f} desc lacks the ctx_search median`);
    }
    const from = readme.slice(readme.indexOf("\n## From source\n"), readme.indexOf("\n## Measured\n"));
    const fence = from.slice(from.indexOf("```sh\n") + 6, from.indexOf("\n```", from.indexOf("```sh\n") + 6)).split("\n");
    const pkg = JSON.parse(readRepo("package.json"));
    assert.equal(pkg.scripts["build:release"], "node build/build.mjs --out release-out");
    assert.deepEqual(fence, [
      "git clone https://github.com/systemfsoftware/context-mode",
      "cd context-mode",
      "npm install --no-package-lock",
      `nix develop -c ${pkg.scripts["build:release"]}`,
      "npm i -g ./release-out",
      "context-mode setup",
    ]);
    assert.ok(readRepo("build/build.mjs").includes('argv[i] === "--out"'), "build/build.mjs parses --out");
    assert.ok(existsSync(path.join(REPO, "flake.nix")), "flake.nix exists for nix develop");
  });

  test("README: every relative link and image path exists, no picture comes from another host, and no email address", async () => {
    const { missingTargets, readmeTargets } = await import("../build/readme-links.mjs");
    const readme = readRepo("README.md");
    assert.deepEqual(missingTargets(readme, REPO), []);
    const externalImages = readmeTargets(readme).filter((t) => (t.startsWith("http://") || t.startsWith("https://")) && /\.(png|jpe?g|webp|gif|svg|mp4)(\?|$)/i.test(t));
    assert.deepEqual(externalImages, [], "README loads a picture from another host");
    assert.ok(!/[\w.+-]+@[\w-]+\.[\w.-]*[a-z]/i.test(readme), "README names an email address");
  });

  test("README Tools lists the nine tools from TOOL_ORDER", async () => {
    const { TOOL_ORDER } = await import("../src/core/contracts/constants.ts");
    const readme = readRepo("README.md");
    const sec = readme.slice(readme.indexOf("\n## Tools\n"), readme.indexOf("\n## How it works\n"));
    assert.equal(TOOL_ORDER.length, 9);
    for (const tool of TOOL_ORDER) assert.ok(sec.includes("| `" + tool + "` |"), `README Tools lacks ${tool}`);
    assert.ok(sec.includes("](docs/tools.md)"), "Tools links its reference");
  });

  test("README has the safety facts the privacy guard and install docs rely on (D-PRIVACY-NET-1)", () => {
    const readme = readRepo("README.md");
    for (const need of ["Zero telemetry", "src/core/sandbox/fetch.ts", "git ls-remote", "gh issue create", "npm i -g context-mode", "D-PRIVACY-NET-1"]) {
      assert.ok(readme.includes(need), `README lacks ${need}`);
    }
    const sec = readme.slice(readme.indexOf("\n## Security and privacy\n"), readme.indexOf("\n## Docs\n"));
    assert.ok(sec.includes("\n| Call | When | File |\n"), "network calls are a table");
    for (const f of ["src/core/sandbox/fetch.ts", "src/core/ops/doctor-env.ts", "src/cli/commands.ts"]) assert.ok(sec.includes(`](${f})`), `Security links ${f}`);
    const lic = readme.slice(readme.indexOf("\n## Credits and license\n"));
    assert.ok(lic.includes("[LICENSE](LICENSE)") && lic.includes("Elastic License 2.0") && lic.includes("source-available") && lic.includes("not open source"), "License names ELv2 as source-available");
    assert.ok(lic.includes("mksglu/context-mode") && lic.includes("rewritten in Blood"), "credit names the fork and the rewrite");
    assert.equal(lic.split("\n").filter((l) => l.startsWith("1. ") || l.startsWith("2. ") || l.startsWith("3. ")).length, 3, "License names the three ELv2 limits");
  });

  test("README Published installs is one paragraph pointing to the guide; no per-agent blocks or commands remain", () => {
    const readme = readRepo("README.md");
    assert.ok(!readme.includes('id="install-'), "README has no per-agent install blocks");
    const start = readme.indexOf("\n## Published installs");
    const sec = readme.slice(start, readme.indexOf("\n## ", start + 1));
    assert.ok(sec.includes("not the Blood binary in this repository"), "the paragraph names the program it ships");
    assert.ok(sec.includes("](docs/install/README.md#per-agent-install-update-check-and-remove)"), "the paragraph links the per-agent guide");
    assert.ok(sec.includes("](https://github.com/mksglu/context-mode)"), "the paragraph links the original project");
    assert.ok(!sec.includes("```"), "the paragraph carries no install commands");
    const body = sec.split("\n").filter((l) => l.trim()).slice(1).join("\n");
    assert.ok(body.length > 0 && body.split("\n").length === 1, "Published installs is one paragraph");
    let fence = false;
    for (const line of readme.split("\n")) {
      if (line.startsWith("```")) fence = !fence;
      if (fence) continue;
      const words = [];
      let w = "";
      for (const ch of line.toLowerCase() + " ") {
        if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) w += ch;
        else { if (w) words.push(w); w = ""; }
      }
      assert.ok(!words.includes("v2"), `README prose says v2: ${line.slice(0, 100)}`);
    }
  });

  test("README How it works: four ordered steps with limits from constants.ts, and docs/how-it-works.md engineering details", async () => {
    const C = await import("../src/core/contracts/constants.ts");
    const B = (n) => `${n.toLocaleString("en-US")} B`;
    const readme = readRepo("README.md");
    const sec = readme.slice(readme.indexOf("\n## How it works\n"), readme.indexOf("\n## Security and privacy\n"));
    const steps = sec.split("\n").filter((l) => /^\d+\. /.test(l));
    assert.equal(steps.length, 4, "README How it works has four numbered steps");
    let orderAt = -1;
    for (const stepStart of ["PreToolUse", "ctx_execute", "Output over", "After a compaction"]) {
      const i = sec.indexOf(stepStart);
      assert.ok(i > orderAt, `How it works lacks ${stepStart} after the step before it`);
      orderAt = i;
    }
    for (const name of ["OUTPUT_CAP", "MAX_CHUNK_BYTES", "STATE_BUDGET", "RESUME_CAP"]) assert.ok(readme.includes(B(C[name])), `README lacks ${name}=${B(C[name])}`);
    for (const need of ["ctx_resume(seq)", "Porter", "trigram", "FTS5", "](docs/how-it-works.md)"]) assert.ok(sec.includes(need), `How it works lacks ${need}`);
    const doc = readRepo("docs/how-it-works.md");
    const eng = doc.slice(doc.indexOf("\n## Engineering details\n"));
    assert.ok(doc.includes("\n## Engineering details\n"), "docs/how-it-works.md has Engineering details");
    for (const fact of ["16,384 B", "always exits 0", "5,000 ms", "600,000 ms", "taskkill /F /T", "NODE_OPTIONS", "Porter-stemmed", "1/(60 + rank)", "spelling fix",
      "Chunks are at most 4,096 B", "800 B", "best-matching whole chunks", "ctx_resume(seq)", "prompt match block", "node:sqlite", "PASSIVE checkpoint", "even after a crash"]) {
      assert.ok(eng.includes(fact), `Engineering details lack ${fact}`);
    }
  });

  test("README prose names the product Context Mode; context-mode stays in commands, code, URLs and link targets (D-README-NAME-1)", () => {
    const readme = readRepo("README.md");
    assert.ok(readme.includes("Context Mode"), "README prose names Context Mode");
    const drop = (s, open, close) => {
      let out = "", at = 0;
      for (let i = s.indexOf(open); i >= 0; i = s.indexOf(open, at)) {
        const end = s.indexOf(close, i + open.length);
        if (end < 0) break;
        out += s.slice(at, i) + " ";
        at = end + close.length;
      }
      return out + s.slice(at);
    };
    const prose = (line) => ["https://", "http://"].reduce((s, p) => drop(s, p, " "), drop(drop(drop(line, "`", "`"), "<", ">"), "](", ")") + " ");
    const bad = [];
    let fence = false;
    readme.split("\n").forEach((line, i) => {
      if (line.trimStart().startsWith("```")) fence = !fence;
      else if (!fence && prose(line).includes("context-mode")) bad.push(`${i + 1}: ${line.slice(0, 120)}`);
    });
    assert.deepEqual(bad, [], "README prose writes the product name with a hyphen outside code");
    assert.ok(readme.includes("The npm package `context-mode` and the agent marketplaces ship the original TypeScript program"), "Published installs say which package the commands install");
    devRow("D-README-NAME-1", "ismimiz artik contextmode");
  });
});

describe("ADR-0014 issue intake: score, one comment, issue state stays with maintainers (D-INTAKE-SCORE-1)", () => {
  // Owner 2026-11-05: "bu GitHub Actions bot u cok kati calisiyor ... User 2 kez issue acmis issue ise gayet net kodlarina
  // kadar vermis." #1306 and #1307 held steps, output and the source line; the first check closed them for a heading.
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const readRepo = (rel) => readFileSync(path.join(REPO, rel), "utf8");
  const intake = () => import("../.github/scripts/issue-intake.mjs");
  const act = () => import("../.github/scripts/issue-intake-act.mjs");
  // The body GitHub writes for agent-report.yml when the reporter fills nothing.
  const emptyForm = () => {
    const out = [];
    for (const b of readRepo(".github/ISSUE_TEMPLATE/agent-report.yml").split("\n  - type: ").slice(1)) {
      const at = b.indexOf("label: ");
      if (at === -1) continue;
      const label = b.slice(at + 7, b.indexOf("\n", at)).trim();
      out.push(`### ${label}`, "", b.includes("render: text") ? "```text\n\n```" : "_No response_", "");
    }
    return out.join("\n");
  };

  for (const n of ["1304", "1306", "1307"]) {
    test(`#${n} (real body) scores repro-ready`, async () => {
      const { score } = await intake();
      const r = score(readRepo(`tests/fixtures/issue-intake/${n}.md`));
      assert.equal(r.status, "repro-ready", JSON.stringify(r));
      for (const k of ["version", "agent", "os", "steps", "expected", "observed", "output"]) assert.ok(r.have[k], `#${n} ${k}`);
    });
  }

  test("an empty agent-report form scores needs-info and lists every item", async () => {
    const { score, ITEMS } = await intake();
    const body = emptyForm();
    assert.ok(body.includes("### ctx-report") && body.includes("### Steps"), body);
    const r = score(body);
    assert.equal(r.status, "needs-info");
    assert.deepEqual(r.missing, ITEMS.map((i) => i.key));
    assert.equal(score("").status, "needs-info");
  });

  test("the AGENT_ISSUE.md fill-in template scores needs-info; the filled example scores repro-ready with every item", async () => {
    const { score } = await intake();
    const text = readRepo(".github/AGENT_ISSUE.md");
    const block = (head) => { const a = text.indexOf("````\n", text.indexOf(head)) + 5; return text.slice(a, text.indexOf("\n````", a)); };
    assert.equal(score(block("## 5. Fill in this template")).status, "needs-info");
    const r = score(block("## 6. A filled example"));
    assert.deepEqual([r.status, r.missing], ["repro-ready", []]);
  });

  test("the doctor table counts in a fenced block under any heading, with 3 or 4 columns", async () => {
    const { score } = await intake();
    const table = ["```", "| Check | Status | Detail |", "|---|---|---|", "| D1 version | PASS | 2.0.0 |", "```"].join("\n");
    assert.ok(score("## Doctor output\n\n" + table).have.report);
    assert.ok(score("D1 version | PASS | ok\nD2 node | PASS | ok\nD3 host config | FAIL | x").have.report);
    assert.equal(score("## Notes\n\nall fine").have.report, false);
  });

  // ADR-0026 M8 (D-OMP-DOCS-1): an OMP report gets the agent item on its own, so the label comes without a hand edit.
  test("intake: an OMP version line counts as the agent item; the feature form lists omp (D-OMP-DOCS-1)", async () => {
    const { score, AGENT_IDS } = await intake();
    assert.ok(score("## Steps\n\n1. omp plugin install context-mode\n2. run omp\n\nOMP 18.20.0 on macOS").have.agent, "OMP 18.20.0 is the agent version");
    assert.ok(AGENT_IDS.includes("omp"), "AGENT_IDS has omp");
    assert.ok(readRepo(".github/ISSUE_TEMPLATE/feature.yml").includes("\n        - omp\n"), "feature.yml agent dropdown has omp");
  });

  test("version, agent, Node and steps read from free text by substring and digit walk", async () => {
    const { score, versionAfter, isPlaceholder } = await intake();
    assert.ok(versionAfter("context-mode version: 2.0.0", "context-mode"));
    assert.ok(versionAfter("installed context-mode@2.0.1", "context-mode"));
    assert.equal(versionAfter("context-mode version: <x.y.z>", "context-mode"), false);
    assert.equal(versionAfter("my-context-mode 2", "context-mode"), false);
    assert.ok(versionAfter("opencode version: 2.2.5", "opencode"));
    assert.ok(versionAfter("node v24.21.0", "node"));
    assert.ok(isPlaceholder("Node version: <vXX.Y.Z>") && isPlaceholder("_No response_") && isPlaceholder("1. <fresh project>"));
    assert.equal(isPlaceholder("Node version: v24.21.0"), false);
    const r = score("1. run x\n2. run y\n\ncontext-mode 2.0.2\n\n```\n$ x\nboom\n```");
    assert.deepEqual([r.status, r.have.steps, r.have.version, r.have.output], ["repro-ready", true, true, true]);
    assert.equal(score("1. run x\n\ncontext-mode 2.0.2\n\n```\nboom\n```").status, "needs-info", "one step is too few");
  });

  test("a secret prefix adds a note to the comment and leaves the status as scored", async () => {
    const { score } = await intake();
    const { commentBody } = await act();
    const r = score("1. a\n2. b\ncontext-mode 2.0.2\n```\nGITHUB_TOKEN=github_pat_x\n```");
    assert.equal(r.status, "repro-ready");
    assert.deepEqual(r.warnings, ["github_pat_", "TOKEN="]);
    assert.ok(commentBody(r).includes("`github_pat_` appears in the body"));
  });

  test("plan(): one comment found by its marker and edited in place; a second run with the same score does nothing", async () => {
    const { score } = await intake();
    const { plan, MARKER, commentBody } = await act();
    const result = score(emptyForm());
    const first = plan({ result, author: "NONE", labels: ["bug"], comments: [] });
    assert.deepEqual(first.actions.map((a) => a.op), ["label-create", "label-add", "comment-create"]);
    assert.equal(first.actions[0].name, "needs-info");
    const body = commentBody(result);
    assert.ok(body.startsWith(MARKER) && body.includes("- [ ] **ctx_doctor report**"), body);
    const own = { id: 7, body, bot: true, assoc: "NONE" };
    assert.deepEqual(plan({ result, author: "NONE", labels: ["bug", "needs-info"], comments: [own] }).actions, []);
    const ready = score(readRepo("tests/fixtures/issue-intake/1307.md"));
    const next = plan({ result: ready, author: "NONE", labels: ["bug", "needs-info", "no-report"], comments: [own] });
    assert.deepEqual(next.actions.map((a) => a.op + " " + (a.name ?? a.id)), ["label-remove needs-info", "label-remove no-report", "label-create repro-ready", "label-add repro-ready", "comment-edit 7"]);
  });

  test("plan(): a complete report gets the label alone; issue state stays with maintainers", async () => {
    const { score } = await intake();
    const { plan } = await act();
    const text = readRepo(".github/AGENT_ISSUE.md");
    const a = text.indexOf("````\n", text.indexOf("## 6. A filled example")) + 5;
    const p = plan({ result: score(text.slice(a, text.indexOf("\n````", a))), author: "NONE", labels: [], comments: [] });
    assert.deepEqual(p.actions.map((x) => x.op + " " + x.name), ["label-create repro-ready", "label-add repro-ready", "label-create bug", "label-add bug"]);
    const src = readRepo(".github/scripts/issue-intake-act.mjs") + readRepo(".github/workflows/issue-intake.yml");
    for (const verb of ['"close"', '"reopen"', "issue close", "issue reopen", "state_reason"]) assert.ok(!src.includes(verb), "intake must leave issue state alone: " + verb);
  });

  // D-INTAKE-LABELS-1 (owner 2026-11-07: "GitHub Actions, labelleri kendisi otomatik yapmali"). Real bodies and titles.
  const REAL = {
    1325: "Feature request: return a stored source in full (`ctx_get`)",
    1326: "[claude-code] 2.x: skill references and rule files under ~/.claude no longer load in full; the Read deny points to ctx_execute(file=…), which refuses them (OUTSIDE_ROOT)",
    1328: "setup FAIL: codex (2e26442450f2)",
    1329: "setup FAIL: codex (2e26442450f2)",
    1334: "Feature request: stateless shared daemon mode (one process per machine, Streamable HTTP) so RAM stops scaling with session count",
  };
  const real = async (n) => (await intake()).score(readRepo(`tests/fixtures/issue-intake/${n}.md`), REAL[n]);

  test("#1325, #1326, #1328, #1329, #1334 (real bodies): the type is read from the title, the form and the report", async () => {
    const { score } = await intake();
    const kinds = {};
    for (const n of Object.keys(REAL)) kinds[n] = (await real(n)).kind;
    assert.deepEqual(kinds, { 1325: "feature", 1326: "bug", 1328: "bug", 1329: "bug", 1334: "feature" });
    assert.equal(score("x", "[Bug]: OpenCode 2.x ctx_* tools never check OpenCode permissions").kind, "bug");
    assert.equal(score("x", "[codex] D3 fails").kind, "bug");
    assert.equal(score("### Agent\n\npi\n\n### Problem\n\nidea\n\n### Evidence links\n\n_No response_", "an idea").kind, "feature");
    assert.equal(score(emptyForm(), "anything").kind, "bug", "the agent-report form is a bug form");
    assert.equal(score("hello", "a question").kind, null);
    // Free Markdown with version, steps and output (#1306, #1307: no form, no title tag) is a bug report.
    for (const n of ["1306", "1307"]) assert.equal(score(readRepo(`tests/fixtures/issue-intake/${n}.md`), "Read hook denies a file").kind, "bug", n);
    // The lists mirror feature.yml: its agent dropdown and its field labels.
    const { AGENT_IDS, FEATURE_FORM_HEADS } = await intake();
    const form = readRepo(".github/ISSUE_TEMPLATE/feature.yml");
    const lines = form.split("\n").map((l) => l.trim());
    assert.deepEqual(lines.filter((l) => l.startsWith("label: ")).map((l) => l.slice(7)), FEATURE_FORM_HEADS);
    const opts = lines.slice(lines.indexOf("options:") + 1);
    assert.deepEqual(opts.slice(0, opts.findIndex((l) => !l.startsWith("- "))).map((l) => l.slice(2)), AGENT_IDS);
  });

  test("#1328 and #1329 (real setup reports): repro-ready with the fingerprint, version, node and platform", async () => {
    const { setupReport } = await intake();
    for (const n of [1328, 1329]) {
      const r = await real(n);
      assert.deepEqual([r.status, r.fingerprint], ["repro-ready", "2e26442450f2"], `#${n} ${JSON.stringify(r)}`);
      for (const k of ["report", "version", "os", "node", "steps", "observed", "output"]) assert.ok(r.have[k], `#${n} ${k}`);
    }
    assert.deepEqual(setupReport(readRepo("tests/fixtures/issue-intake/1328.md")),
      { fingerprint: "2e26442450f2", version: "2.1.5", node: "v23.9.0", platform: "darwin-arm64" });
    assert.equal(setupReport("# context-mode setup report\n\nfingerprint: <fp>\nversion: 2.1.5\nnode: v1\nplatform: x"), null);
    assert.equal((await real(1326)).fingerprint, null);
  });

  test("plan(): a feature request gets enhancement + priority: low and a short thanks, with no checklist", async () => {
    const { plan, MARKER } = await act();
    for (const n of [1325, 1334]) {
      const p = plan({ result: await real(n), author: "NONE", labels: [], comments: [] });
      assert.deepEqual(p.actions.filter((a) => a.op === "label-add").map((a) => a.name), ["enhancement", "priority: low"], `#${n}`);
      const c = p.actions.find((a) => a.op === "comment-create");
      assert.ok(c && c.body.startsWith(MARKER) && c.body.includes("Thanks for the idea"), `#${n}`);
      assert.ok(!c.body.includes("- [ ]") && !c.body.includes("ctx_doctor"), c.body);
      const again = plan({ result: await real(n), author: "NONE", labels: ["enhancement", "priority: low"], comments: [{ id: 3, body: c.body, bot: true, assoc: "NONE" }] });
      assert.deepEqual(again.actions, [], `#${n} second run`);
    }
    const old = plan({ result: await real(1334), author: "NONE", labels: ["needs-info"], comments: [{ id: 9, body: MARKER + "\nold checklist", bot: true, assoc: "NONE" }] });
    assert.deepEqual(old.actions.map((a) => a.op + " " + (a.name ?? a.id)),
      ["label-remove needs-info", "label-create enhancement", "label-add enhancement", "label-create priority: low", "label-add priority: low", "comment-edit 9"]);
  });

  test("plan(): a bug report gets bug + its status; #1326 keeps its labels as they are", async () => {
    const { plan } = await act();
    assert.deepEqual(plan({ result: await real(1326), author: "NONE", labels: ["bug", "repro-ready"], comments: [] }).actions, []);
    const p = plan({ result: await real(1328), author: "NONE", labels: [], comments: [] });
    assert.deepEqual(p.actions.filter((a) => a.op === "label-add").map((a) => a.name), ["repro-ready", "bug"]);
    // The setup report holds version, Node, platform, command and output; the comment lists only what speeds the replay.
    const c = p.actions.find((a) => a.op === "comment-create");
    assert.ok(c.body.includes("**Intake check: repro-ready**") && c.body.includes("make the replay faster"), c.body);
    assert.deepEqual((await real(1328)).missing, ["agent"]);
  });

  test("plan(): a second open issue with the same setup report fingerprint gets duplicate and one link line; nothing closes", async () => {
    const { plan, firstWithFingerprint, commentBody } = await act();
    const open = [1326, 1328, 1329].map((n) => ({ number: n, body: readRepo(`tests/fixtures/issue-intake/${n}.md`) }));
    assert.equal(firstWithFingerprint(open, "2e26442450f2", 1329), 1328);
    assert.equal(firstWithFingerprint(open, "2e26442450f2", 1328), null, "the first one is no duplicate");
    assert.equal(firstWithFingerprint(open, null, 1329), null);
    const r = await real(1329);
    const p = plan({ result: r, author: "NONE", labels: ["bug"], comments: [], duplicateOf: 1328 });
    assert.deepEqual(p.actions.filter((a) => a.op === "label-add").map((a) => a.name), ["repro-ready", "duplicate"]);
    const c = p.actions.find((a) => a.op === "comment-create");
    assert.equal(c.body.split("\n").filter((l) => l.includes("#1328")).length, 1, c.body);
    assert.ok(c.body.includes("`2e26442450f2`"), c.body);
    assert.ok(!p.actions.some((a) => ["close", "issue-close", "state"].includes(a.op)));
    assert.equal(commentBody(r, null).includes("#1328"), false);
  });

  test("intake profile: score() of the 5 real bodies, median of 50 runs, stays under 20 ms", async () => {
    const { score } = await intake();
    const bodies = Object.keys(REAL).map((n) => [readRepo(`tests/fixtures/issue-intake/${n}.md`), REAL[n]]);
    const t = [];
    for (let i = 0; i < 50; i++) { const a = performance.now(); for (const [b, ti] of bodies) score(b, ti); t.push(performance.now() - a); }
    t.sort((x, y) => x - y);
    assert.ok(t[25] < 20, `median ${t[25]} ms`);
  });

  test("plan(): steps back for a maintainer author, the maintainer-ack label, or a maintainer comment", async () => {
    const { score } = await intake();
    const { plan } = await act();
    const result = score("");
    for (const author of ["OWNER", "MEMBER", "COLLABORATOR"]) assert.ok(plan({ result, author, labels: [], comments: [] }).skip, author);
    assert.equal(plan({ result, author: "NONE", labels: ["maintainer-ack"], comments: [] }).skip, "label maintainer-ack");
    const owner = { id: 1, body: "stop github actions", bot: false, assoc: "OWNER" };
    assert.deepEqual(plan({ result, author: "NONE", labels: [], comments: [owner] }), { skip: "a maintainer commented", actions: [] });
    const user = { id: 2, body: "more info", bot: false, assoc: "NONE" };
    assert.equal(plan({ result, author: "CONTRIBUTOR", labels: [], comments: [user] }).skip, null);
  });
});

describe("ADR-0014 issue flow: fixed-on-main label on push, close on release (D-FIXED-ON-MAIN-1)", () => {
  // Owner 2026-11-12: "tamam supermis bu fixed-on-main etiket fikri bunu bot da uygulasin otomatik".
  // Fixtures: main.log = `git log --reverse --format=%H%x1f%s%x1f%b%x1e 4d45b836^..06520806` (100 real commits with the
  // r54 revert pair and the #1350, #1371, #1373 fixes); tag-v2.1.10.txt = the shas of that range in tag v2.1.10
  // (git merge-base --is-ancestor); subjects.txt = real subjects of each commit type; issue bodies of #1350, #1371, #1373.
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const readRepo = (rel) => readFileSync(path.join(REPO, rel), "utf8");
  const FX = "tests/fixtures/fixed-on-main/";
  const bot = () => import("../.github/scripts/fixed-on-main.mjs");
  const mainLog = async () => (await bot()).parseLog(readRepo(FX + "main.log"));
  const TAG = new Set(readRepo(FX + "tag-v2.1.10.txt").split("\n").filter(Boolean));
  const inTag = (sha) => TAG.has(sha);
  const issue = (n) => {
    const body = readRepo(`tests/fixtures/issue-intake/${n}.md`);
    const first = body.split("\n")[0];
    return { number: n, title: first.slice("<!-- Title: ".length, first.length - " -->".length), body };
  };
  const shaOf = (log, short) => log.find((c) => c.sha.startsWith(short)).sha;

  test("commit kinds: fix, feat, perf (any scope, fix+docs) label; revert removes; test, docs, chore, data, refactor never", async () => {
    const { commitKind } = await bot();
    const subjects = readRepo(FX + "subjects.txt").split("\n").filter(Boolean);
    assert.deepEqual(subjects.map(commitKind), ["fix", "fix", "fix", "revert", "unrevert", "fix", "fix", null, null, null, null, null]);
    assert.equal(commitKind("fix(core)!: x (#1)"), "fix");
    assert.equal(commitKind("Revert \"fix: x (#1)\""), "revert");
    assert.equal(commitKind("Merge branch 'main' (#1)"), null);
    assert.equal(commitKind("fixes: x (#1)"), null);
  });

  test("issue refs: (#N) and #N, each once; a#1, &#123; and #12a are no reference", async () => {
    const { issueRefs } = await bot();
    assert.deepEqual(issueRefs("revert: lane r54 (#1342, #1358) and #1342"), [1342, 1358]);
    assert.deepEqual(issueRefs("fix: #7: x"), [7]);
    for (const s of ["a#1", "&#123;", "#12a", "#", "# 5", "D-REL-WHO-1"]) assert.deepEqual(issueRefs(s), [], s);
  });

  test("live fixes on the real main log: the r54 revert pair leaves #1342 and #1358 fixed; #1373, #1371, #1350 hold their fix commits", async () => {
    const { liveFixes } = await bot();
    const log = await mainLog();
    assert.equal(log.length, 100);
    const live = liveFixes(log);
    for (const n of [1342, 1358, 1371, 1350, 1373]) assert.ok(live.has(n), "#" + n);
    assert.deepEqual([...live.get(1373)], [shaOf(log, "08bb798b")]);
    assert.deepEqual([...live.get(1371)], [shaOf(log, "29fd99d9")]);
    assert.deepEqual([...live.get(1350)].sort(), [shaOf(log, "16dac25e"), shaOf(log, "877eebcc")].sort());
    assert.ok(live.get(1342).has(shaOf(log, "921ba58c")) && live.get(1342).has(shaOf(log, "6a001fe6")));
    // Up to the revert only: the revert removed every r54 fix commit.
    const cut = log.findIndex((c) => c.sha.startsWith("92c1ad26"));
    const before = liveFixes(log.slice(0, cut + 1));
    assert.ok(!before.has(1342) && !before.has(1358), JSON.stringify([...before.keys()]));
  });

  test("live fixes: a revert by sha removes that commit only; a revert with no sha removes the issue; a later fix counts", async () => {
    const { liveFixes } = await bot();
    const a = "a".repeat(40), b = "b".repeat(40), r = "c".repeat(40), f = "d".repeat(40);
    const two = [{ sha: a, subject: "fix: x (#5)", body: "" }, { sha: b, subject: "fix: y (#5)", body: "" }];
    const bySha = liveFixes([...two, { sha: r, subject: "Revert \"fix: x (#5)\"", body: "This reverts commit " + a + "." }]);
    assert.deepEqual([...bySha.get(5)], [b]);
    assert.ok(!liveFixes([...two, { sha: r, subject: "revert: lane x (#5)", body: "" }]).has(5));
    const again = liveFixes([...two, { sha: r, subject: "revert: lane x (#5)", body: "" }, { sha: f, subject: "fix: z (#5)", body: "" }]);
    assert.deepEqual([...again.get(5)], [f]);
  });

  test("label plan: a fix push labels open issues once and creates the label; test/docs/chore/data pushes never label", async () => {
    const { labelPlan, liveFixes, LABEL } = await bot();
    const log = await mainLog();
    const live = liveFixes(log);
    const pushed = log.filter((c) => c.subject.includes("(#1373)"));
    const open = new Map([[1373, ["bug", "repro-ready"]], [1371, []]]);
    assert.deepEqual(labelPlan({ pushed, live, open }), [
      { op: "label-create", name: "fixed-on-main", color: "0E8A16", description: "Fix is on main, ships in the next release" },
      { op: "label-add", issue: 1373, name: LABEL.name },
    ]);
    const noFix = ["test: red x (#1373)", "docs: y (#1373)", "chore: z (#1373)", "data: w (#1373)"].map((subject) => ({ sha: "e".repeat(40), subject }));
    assert.deepEqual(labelPlan({ pushed: noFix, live, open }), []);
    assert.deepEqual(labelPlan({ pushed, live, open: new Map([[1373, ["fixed-on-main"]]]) }), [], "already labeled");
    assert.deepEqual(labelPlan({ pushed, live, open: new Map() }), [], "closed issue or a pull request number");
  });

  test("label plan: a revert removes the label only when no un-reverted fix for the issue stays on main", async () => {
    const { labelPlan, liveFixes } = await bot();
    const log = await mainLog();
    const cut = log.findIndex((c) => c.sha.startsWith("92c1ad26"));
    const revert = [log[cut]];
    const open = new Map([[1342, ["fixed-on-main"]], [1358, ["fixed-on-main"]]]);
    assert.deepEqual(labelPlan({ pushed: revert, live: liveFixes(log.slice(0, cut + 1)), open }).map((a) => a.op + a.issue),
      ["label-remove1342", "label-remove1358"]);
    assert.deepEqual(labelPlan({ pushed: revert, live: liveFixes(log), open }), [], "the revert of the revert keeps the fix");
  });

  test("agent of an issue: form field, title prefix, doctor env line (real bodies #1373, #1371, #1350)", async () => {
    const { agentOf } = await bot();
    assert.equal(agentOf(issue(1373)), "claude-code");
    assert.equal(agentOf(issue(1371)), "opencode");
    assert.equal(agentOf(issue(1350)), "opencode");
    assert.equal(agentOf({ title: "[claude-code] hook fails", body: "" }), "claude-code");
    assert.equal(agentOf({ title: "Pi: search is slow", body: "" }), "pi");
    // ADR-0026: OMP is the 11th agent; its issues get the OMP update command, never the Pi one.
    assert.equal(agentOf({ title: "OMP: hook does not fire", body: "" }), "omp");
    assert.equal(agentOf({ title: "[oh-my-pi] doctor fails", body: "" }), "omp");
    assert.equal(agentOf({ title: "x", body: "### Agent\n\nomp\n\n### Problem\n\ny" }), "omp");
    assert.equal(agentOf({ title: "OpenCode plugin does not load", body: "" }), "opencode");
    assert.equal(agentOf({ title: "x", body: "### Agent\n\ngemini\n\n### Problem\n\ny" }), "gemini");
    assert.equal(agentOf({ title: "ctx_search misses a file", body: "### Agent config\n\n_No response_" }), null);
  });

  test("release comment: version, the agent's own update command from UPGRADE_HOST_COMMAND, reopen line; unknown agent links the install guide", async () => {
    const { releaseComment, MARKER, INSTALL_GUIDE } = await bot();
    const { UPGRADE_HOST_COMMAND } = await import("../src/core/contracts/constants.ts");
    for (const [agent, cmd] of Object.entries(UPGRADE_HOST_COMMAND)) {
      const c = releaseComment("2.1.11", agent);
      assert.equal(c, `${MARKER}\nReleased in v2.1.11. Update with \`${cmd}\`. If it still happens on v2.1.11, please reopen this issue.`);
    }
    const u = releaseComment("v2.1.11", null);
    assert.ok(u.includes(INSTALL_GUIDE) && u.startsWith(MARKER + "\nReleased in v2.1.11."), u);
    const src = readRepo(".github/scripts/fixed-on-main.mjs");
    assert.ok(!src.includes("claude plugin update") && !src.includes("pi update"), "commands come from constants.ts only");
    for (const w of ["weekly", "next week", "Weekly"]) assert.ok(!(releaseComment("2.1.11", "pi") + u).includes(w), w);
  });

  test("close plan against the v2.1.10 tag stub: in-tag fixes close with one comment; later fixes, maintainer comments, no fix skip", async () => {
    const { closePlan, liveFixes, MARKER, namesVersion } = await bot();
    const live = liveFixes(await mainLog());
    const L = ["bug", "fixed-on-main"];
    const issues = [
      { ...issue(1350), labels: L, comments: [] },
      { ...issue(1373), labels: L, comments: [] },
      { ...issue(1371), labels: ["bug"], comments: [] },
      { number: 1342, title: "[claude-code] x", body: "", labels: L, comments: [{ body: "Fixed in v2.1.10, thanks", bot: false, assoc: "OWNER" }] },
      { number: 1358, title: "x", body: "", labels: L, comments: [{ body: MARKER + "\nReleased in v2.1.10.", bot: true, assoc: "NONE" }] },
      { number: 9999, title: "x", body: "", labels: L, comments: [] },
    ];
    const { actions, skipped } = closePlan({ version: "2.1.10", issues, live, inTag });
    assert.deepEqual(actions.map((a) => a.op + " #" + a.issue), [
      "comment-create #1350", "label-remove #1350", "close #1350", "label-remove #1358", "close #1358",
    ]);
    assert.ok(actions[0].body.includes("opencode plugin update") && actions[0].body.includes("v2.1.10"), actions[0].body);
    assert.deepEqual(skipped.map((s) => s.issue), [1373, 1342, 9999]);
    assert.ok(!namesVersion("Fixed in v2.1.10", "2.1.1") && namesVersion("Released in v2.1.10.", "v2.1.10"));
  });

  test("scripts: string scanning only (no regex), the close run never fails the release", () => {
    const src = readRepo(".github/scripts/fixed-on-main.mjs");
    for (const s of ["RegExp", ".match(", ".matchAll(", ".test(", ".search(", ".replace(", "/g,", "/g)"]) assert.ok(!src.includes(s), s);
    assert.ok(src.includes('process.exitCode = mode === "close" ? 0 : 1;'));
  });

  test("fixed-on-main.yml: push to main only, issues: write and contents: read, full history, runs the label mode", () => {
    const y = readRepo(".github/workflows/fixed-on-main.yml").split("\n").map((l) => l.trim());
    for (const l of ["push:", "branches: [main]", "issues: write", "contents: read", "fetch-depth: 0", 'node-version: "24.15.0"',
      "GH_TOKEN: ${{ github.token }}", "run: node .github/scripts/fixed-on-main.mjs label"]) assert.ok(y.includes(l), l);
    const perms = y.filter((l) => l.endsWith(": write") || l.endsWith(": read"));
    assert.deepEqual(perms, ["issues: write", "contents: read"]);
    assert.ok(!y.some((l) => l.includes("issue comment") || l.includes("issue close")), "the label run never comments or closes");
  });

  test("release.yml main-close-issues: after the GitHub release, issues: write and contents: read, never fails the release", () => {
    const L = readRepo(".github/workflows/release.yml").split("\n");
    const at = L.indexOf("  main-close-issues:");
    assert.ok(at > L.indexOf("  main-github-release:"), "after main-github-release");
    const b = [];
    for (let k = at + 1; k < L.length && (L[k].startsWith("   ") || L[k].trim() === ""); k++) b.push(L[k].trim());
    for (const l of ["needs: [route, main-plan, main-github-release]", "continue-on-error: true", "issues: write", "contents: read",
      "fetch-depth: 0", "GH_TOKEN: ${{ github.token }}", "VERSION: ${{ needs.main-plan.outputs.version }}",
      'run: node .github/scripts/fixed-on-main.mjs close --version "$VERSION"']) assert.ok(b.includes(l), l + "\n" + b.join("|"));
    assert.deepEqual(b.filter((l) => l.endsWith(": write") || l.endsWith(": read")), ["issues: write", "contents: read"]);
  });

  test("docs: CONTRIBUTING names the flow; one DEVIATIONS row quotes the owner", () => {
    const c = readRepo("CONTRIBUTING.md");
    assert.ok(c.includes("`fixed-on-main`") && c.includes("closes"), c);
    const rows = readRepo("docs/architecture/DEVIATIONS.md").split("\n").filter((l) => l.startsWith("| D-FIXED-ON-MAIN-1 |"));
    assert.equal(rows.length, 1);
    assert.ok(rows[0].includes("bunu bot da uygulasin otomatik"), rows[0]);
  });
});
