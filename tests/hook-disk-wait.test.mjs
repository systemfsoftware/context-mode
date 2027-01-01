// A hook leaves its rows in the WAL file instead of syncing the store before it ends (D-HOOK-NO-DISK-WAIT-1).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

describe("hook disk wait", { skip: process.platform === "win32" }, () => {
  let root;
  let hook;

  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cm-hook-disk-")));
    const out = join(root, "bundle");
    const r = spawnSync(process.execPath, [join(REPO, "build", "build.mjs"), "--out", out], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    hook = join(out, "hook");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("the last program to close the store leaves the rows in the WAL file, and the next one reads them all", () => {
    const home = join(root, "home");
    const project = join(root, "project");
    for (const d of [home, project]) mkdirSync(d);
    spawnSync("git", ["init", "-q", project]);
    for (let i = 1; i <= 3; i++) {
      const input = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: project, prompt: `prompt number ${i}` });
      const r = spawnSync(hook, ["--agent", "claude-code"], { input, cwd: project, env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
      assert.deepEqual([r.status, r.stderr], [0, ""]);
    }
    const projects = join(home, ".context-mode", "projects");
    const store = join(projects, readdirSync(projects)[0], "context.db");
    assert.ok(existsSync(`${store}-wal`) && statSync(`${store}-wal`).size > 0, "the WAL file holds the hooks' rows");
    const db = new DatabaseSync(store);
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'prompt'").get().n, 3);
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      db.close();
    }
  });
});
