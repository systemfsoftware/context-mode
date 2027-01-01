// Saved text is kept 30 days and up to 2 GiB a project, and both limits can be set (D-RETENTION-LIMITS-1).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const DAY_MS = 86400000;
const MIB = 1048576;

describe("retention limits", { skip: process.platform === "win32" }, () => {
  let root;
  let hook;
  let n = 0;

  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cm-retention-")));
    const out = join(root, "bundle");
    const r = spawnSync(process.execPath, [join(REPO, "build", "build.mjs"), "--out", out], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    hook = join(out, "hook");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  // One server over `project`; it saves each source, then ends. Cleanup runs on a server's first call.
  async function save(home, project, sources, env = {}) {
    if (!existsSync(project)) {
      mkdirSync(project, { recursive: true });
      spawnSync("git", ["init", "-q", project]);
    }
    const child = spawn(hook, ["server", "--agent", "claude-code"], {
      cwd: project, stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH, HOME: home, ...env },
    });
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const ask = async (id, method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (;;) {
        const { value, done } = await replies.next();
        assert.equal(done, false, "the server ended early");
        const m = JSON.parse(value);
        if (m.id === id) return m;
      }
    };
    await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    let id = 2;
    for (const source of sources) {
      const m = await ask(id++, "tools/call", { name: "ctx_index", arguments: { content: `text of ${source}`, source } });
      assert.equal(m.result?.isError, false, JSON.stringify(m));
    }
    const closed = new Promise((r) => child.on("close", r));
    child.stdin.end();
    await closed;
  }

  const world = () => {
    const dir = join(root, `w${n++}`);
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    return { home, a: join(dir, "a"), b: join(dir, "b") };
  };
  const stores = (home) => {
    const dir = join(home, ".context-mode", "projects");
    return existsSync(dir) ? readdirSync(dir).map((k) => join(dir, k, "context.db")).filter((p) => existsSync(p)) : [];
  };
  const sql = (path, run) => {
    const db = new DatabaseSync(path);
    try { return run(db); } finally { db.close(); }
  };
  const labels = (path) => sql(path, (db) => db.prepare("SELECT label FROM sources ORDER BY label").all().map((r) => r.label));
  const age = (path, days, where = "1") => sql(path, (db) => {
    const ts = Date.now() - days * DAY_MS;
    db.prepare(`UPDATE sources SET accessed_ts = ? WHERE ${where}`).run(ts);
    if (where === "1") db.prepare("UPDATE events SET created_at = ?").run(ts);
  });

  for (const [days, env, kept] of [
    [20, {}, true],
    [31, {}, false],
    [20, { CONTEXT_MODE_RETENTION_DAYS: "10" }, false],
    [40, { CONTEXT_MODE_RETENTION_DAYS: "60" }, true],
    [20, { CONTEXT_MODE_RETENTION_DAYS: "0" }, true],
  ]) {
    it(`${kept ? "keeps" : "deletes"} a project unused for ${days} days with ${JSON.stringify(env)}`, async () => {
      const w = world();
      await save(w.home, w.a, ["one"]);
      const [store] = stores(w.home);
      age(store, days);
      await save(w.home, w.b, ["other"], env);
      assert.equal(existsSync(store), kept);
    });

    it(`${kept ? "keeps" : "deletes"} one source unused for ${days} days with ${JSON.stringify(env)}`, async () => {
      const w = world();
      await save(w.home, w.a, ["old", "used"]);
      const [store] = stores(w.home);
      age(store, days, "label = 'old'");
      await save(w.home, w.a, ["new"], env);
      assert.deepEqual(labels(store), kept ? ["new", "old", "used"] : ["new", "used"]);
    });
  }

  for (const [each, env, kept] of [
    [900, {}, ["first", "new", "second"]],
    [1100, {}, ["new", "second"]],
    [900, { CONTEXT_MODE_RETENTION_MAX_MIB: "1000" }, ["new", "second"]],
    [900, { CONTEXT_MODE_RETENTION_MAX_MIB: "1g" }, ["first", "new", "second"]],
  ]) {
    it(`two sources of ${each} MiB with ${JSON.stringify(env)} leave ${kept.join(", ")}`, async () => {
      const w = world();
      await save(w.home, w.a, ["first", "second"]);
      const [store] = stores(w.home);
      sql(store, (db) => db.prepare("UPDATE sources SET bytes_total = ?").run(each * MIB));
      age(store, 2, "label = 'first'");
      await save(w.home, w.a, ["new"], env);
      assert.deepEqual(labels(store), kept);
    });
  }
});
