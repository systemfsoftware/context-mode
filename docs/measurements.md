# Measurements

The timing numbers in the README were measured on the built binary in one pass of 25 runs after warmup, not copied from another run.

Machine: Linux x64 (glibc 2.44), Node 24.22.1, 2026-12-31. Build: `nix develop -c node build/build.mjs --out release-out` on runtime commit `7d601d7c` (this branch changes no runtime source). Every hook run used an empty `HOME` under `/dev/shm`.

Before the build or a test run, point temp files and databases at shared memory:

```sh
export TMPDIR=/dev/shm/cm-docs-blood-readme
mkdir -p "$TMPDIR"
```

## Commands

Build and run one `PreToolUse` event from the clone root:

```sh
nix develop -c pnpm install --frozen-lockfile
nix develop -c node build/build.mjs --out release-out
yes 'context line' | head -c 50000 > big.txt
cat > event.json <<'EOF'
{"hook_event_name":"PreToolUse","session_id":"s","cwd":".","tool_name":"Read",
 "tool_input":{"file_path":"big.txt"}}
EOF
release-out/hook --agent claude-code < event.json
```

The MCP numbers use `release-out/hook server --agent claude-code`, initialized over stdio, then 25 `tools/call` requests for `ctx_index` over `docs/how-it-works.md` and 25 `ctx_search` requests for `compaction state block`, after warmup calls of each.

## Harness

The harness below prints the median, slowest tenth, min, max and every run. Save it as `measure.mjs` and run it from the clone root after the build, with `TMPDIR` set as above. The hook runs are 25 sequential runs after 3 warmup runs. `ctx_index` and `ctx_search` alternate the same way. The slowest tenth is the 90th percentile by nearest rank.

```js
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const REPO = process.cwd();
const OUT = path.join(REPO, "release-out");
const BIN = path.join(OUT, "hook");
const RUNS = 25;
const HOME = mkdtempSync(path.join(tmpdir(), "measure-home-"));
const env = { ...process.env, HOME };
writeFileSync(path.join(REPO, "big.txt"), "context line\n".repeat(5000));
const EVENT = JSON.stringify({
  hook_event_name: "PreToolUse",
  session_id: "s",
  cwd: REPO,
  tool_name: "Read",
  tool_input: { file_path: "big.txt" },
});
function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  const median = s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  const p90 = s[Math.ceil(0.9 * s.length) - 1];
  return { median: +median.toFixed(2), slowestTenth: +p90.toFixed(2), min: +Math.min(...xs).toFixed(2), max: +Math.max(...xs).toFixed(2), raw: xs.map((x) => +x.toFixed(2)) };
}
function timeRun(fn) {
  const t = performance.now();
  fn();
  return performance.now() - t;
}
try {
  const runBin = () => spawnSync(BIN, ["--agent", "claude-code"], { input: EVENT, cwd: REPO, env, encoding: "utf8" });
  for (let i = 0; i < 3; i++) runBin();
  const hookBinary = [];
  for (let i = 0; i < RUNS; i++) hookBinary.push(timeRun(runBin));
  const child = spawn(BIN, ["server", "--agent", "claude-code"], { cwd: REPO, env, stdio: ["pipe", "pipe", "ignore"] });
  let buf = "";
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  const request = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "measure", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
  const meta = { sessionId: "s" };
  const call = async (name, args) => {
    const t = performance.now();
    await request("tools/call", { name, arguments: args, _meta: meta });
    return performance.now() - t;
  };
  const index = () => call("ctx_index", { path: "docs/how-it-works.md", source: "how-it-works.md" });
  const search = () => call("ctx_search", { queries: ["compaction state block"] });
  await index(); await search(); await index(); await search();
  const ctxIndex = [], ctxSearch = [];
  for (let i = 0; i < RUNS; i++) {
    if (i % 2 === 0) {
      ctxIndex.push(await index());
      ctxSearch.push(await search());
    } else {
      ctxSearch.push(await search());
      ctxIndex.push(await index());
    }
  }
  child.kill("SIGTERM");
  console.log(JSON.stringify({ runs: RUNS, node: process.version, platform: process.platform + "-" + process.arch, hookBinary: stats(hookBinary), ctxIndex: stats(ctxIndex), ctxSearch: stats(ctxSearch) }, null, 2));
} finally {
  rmSync(HOME, { recursive: true, force: true });
  rmSync(path.join(REPO, "big.txt"), { force: true });
}
```

## Results

| Measure | Median | Slowest tenth | Min | Max |
|---|---:|---:|---:|---:|
| `PreToolUse` deny, `release-out/hook` | 1.30 ms | 2.13 ms | 0.92 ms | 2.73 ms |
| MCP `ctx_index` over `release-out/hook server` | 2.28 ms | 6.32 ms | 1.65 ms | 8.16 ms |
| MCP `ctx_search` over `release-out/hook server` | 3.05 ms | 4.10 ms | 2.12 ms | 4.43 ms |

Per-run values in milliseconds, in run order:

```json
{
  "hookBinary": [1.22,2.73,1.56,1.32,1.25,1.59,1.3,2.15,1.18,1.63,1.01,1.12,1.19,2.13,1.45,1.38,1.3,1.09,0.92,1.06,1.44,1.4,1.11,1.18,1.41],
  "ctxIndex": [2.45,2.27,1.84,3.53,1.79,2.28,2.05,2.12,5.19,2.85,2.23,1.91,5.03,8.16,2.63,2.44,1.94,2.55,7.71,3.05,1.96,1.69,1.66,6.32,1.65],
  "ctxSearch": [2.73,3,4.1,2.14,2.87,2.21,2.9,2.54,2.12,2.17,3.77,3.98,3.17,3.64,3.23,4.43,4.38,4.07,3.51,2.85,3.05,2.67,3.66,3.18,2.81]
}
```

## Demo run

The animated terminal in the README shows one real call through the built binary. `seq 1 20000 | wc -c` is 108,894 B. Run the exact command from the README:

```sh
{ printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,'\
'"method":"initialize","params":'\
'{"protocolVersion":"2025-06-18",'\
'"capabilities":{},"clientInfo":'\
'{"name":"demo","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":'\
'"notifications/initialized","params":{}}' \
  '{"jsonrpc":"2.0","id":2,'\
'"method":"tools/call","params":'\
'{"name":"ctx_execute","arguments":'\
'{"language":"shell",'\
'"code":"seq 1 20000"}}}'
  sleep 15
} | release-out/hook server \
  --agent claude-code
```

The `id: 2` reply's `result.content[].text` joined is 2,477 B (2.3% of the raw output). It starts with `exit 0 · 108894 B`, returns `601` and `19602` through `20000`, and ends with `ctx_search({queries:[""], source:"ctx_execute:seq 1 20000"})`. `docs/assets/readme/demo.svg` animates that output; `docs/assets/readme/demo-still.svg` is the same last frame with the stylesheet removed and is used under `prefers-reduced-motion`.
