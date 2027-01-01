// A hook leaves its rows in the WAL file instead of syncing the store before it ends (D-HOOK-NO-DISK-WAIT-1).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

// Loaded before libc: writes one line per disk sync the hook asks for, then does the sync.
const SYNC_COUNTER = `
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdlib.h>
#include <unistd.h>
static void note(void) {
    int f = open(getenv("SYNC_LOG"), O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (f < 0 || write(f, "s", 1) != 1) abort();
    close(f);
}
int fsync(int fd) { note(); return ((int (*)(int))dlsym(RTLD_NEXT, "fsync"))(fd); }
int fdatasync(int fd) { note(); return ((int (*)(int))dlsym(RTLD_NEXT, "fdatasync"))(fd); }
`;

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
    assert.equal(spawnSync("git", ["init", "-q", project]).status, 0);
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

  // A tool hook that syncs holds the store's write lock meanwhile, so the prompt hook beside it waits too.
  it("once the store exists, a prompt hook and a tool hook ask for no disk sync", { skip: process.platform !== "linux" }, () => {
    const home = join(root, "sync-home");
    const project = join(root, "sync-project");
    for (const d of [home, project]) mkdirSync(d);
    assert.equal(spawnSync("git", ["init", "-q", project]).status, 0);
    const counter = join(root, "sync-counter.so");
    writeFileSync(join(root, "sync-counter.c"), SYNC_COUNTER);
    const cc = spawnSync("cc", ["-shared", "-fPIC", "-o", counter, join(root, "sync-counter.c"), "-ldl"], { encoding: "utf8" });
    assert.equal(cc.status, 0, cc.stderr);
    const syncs = (name, event) => {
      const log = join(root, name);
      const r = spawnSync(hook, ["--agent", "claude-code"], {
        input: JSON.stringify({ session_id: "s1", cwd: project, ...event }),
        cwd: project,
        env: { PATH: process.env.PATH, HOME: home, LD_PRELOAD: counter, SYNC_LOG: log },
        encoding: "utf8",
      });
      assert.deepEqual([r.status, r.stderr], [0, ""]);
      return existsSync(log) ? readFileSync(log, "utf8").length : 0;
    };
    const prompt = (n) => ({ hook_event_name: "UserPromptSubmit", prompt: `prompt number ${n}` });
    const tool = {
      hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "cat log" },
      tool_response: { stdout: "a line of output\n".repeat(2000), stderr: "", interrupted: false },
    };
    assert.ok(syncs("create", prompt(1)) > 0, "the counter sees the syncs that create the store");
    assert.equal(syncs("prompt", prompt(2)), 0);
    assert.equal(syncs("tool", tool), 0);
  });
});
