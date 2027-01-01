<div align="center">

<img src="docs/assets/readme/context-mode.svg" alt="CONTEXT MODE" width="380">

**Blood-fast hooks. Your context stays small.**

[From source](#from-source) · [Status](#status) · [Measured](#measured) · [Docs](#docs) · [License](#credits-and-license)

</div>

<p align="center"><picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/demo-still.svg">
  <img src="docs/assets/readme/demo.svg" alt="Animated terminal: ctx_execute runs seq 1 20000; 108,894 B of output, 2,477 B reach the agent" width="600">
</picture></p>

`ctx_execute` runs `seq 1 20000`: 108,894 B of output, 2,477 B reach the agent. The reply's `content[0].text` is 2,477 B; also in [docs/measurements.md](docs/measurements.md#demo-run).

<details>
<summary>Exact commands</summary>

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

</details>

**The runtime is Blood; the package around it is mixed.** Every hook event and all nine MCP tools run in `release-out/hook`. Node 24.15.0 or later still runs the CLI and setup, the `helper.mjs` process that fetches URLs and converts HTML for `ctx_index`, and the OpenCode, Pi and OMP plugin shims. Linux x64 is proven; macOS arm64 should build and is unproven; Windows and Intel Macs do not build. The npm package and agent marketplaces still ship the original TypeScript program — [From source](#from-source) builds this binary.

Context Mode keeps large tool output out of an AI coding agent's context window: a hook stops big reads before they land, large output is indexed in a local SQLite store, and the agent gets back only the part it asks for.

- **Every tool call waits for this program.** A `PreToolUse` deny takes 1.3 ms median, 2.1 ms at the slowest tenth, through `release-out/hook` ([Measured](#measured)).
- **The binary is the MCP server.** `release-out/hook server` speaks MCP on stdio; warm round trips take 2.3 ms median (6.3 ms slowest tenth) for `ctx_index` and 3.1 ms median (4.1 ms slowest tenth) for `ctx_search`, over 25 runs.
- **Big output gets small.** A `Read` over 16,384 B is denied, and `ctx_execute` on `seq 1 20000` returns 2,477 B of 108,894 B; tool output over 8,192 B is indexed whole and only matching chunks come back.

## From source

Linux x64 is proven. macOS arm64 should build and is unproven. Windows and Intel Macs are not supported on `main`. The Linux binary starts on glibc 2.34+ and runs without Nix; building needs Nix.

### Build and run

Build from a clone with Linux x64, Node 24.15.0 or later, and [Nix](https://nixos.org/download/) with flakes enabled:

```sh
git clone https://github.com/systemfsoftware/context-mode
cd context-mode
nix develop -c pnpm install --frozen-lockfile
nix develop -c node build/build.mjs --out release-out
npm i -g ./release-out
context-mode setup
```

`release-out/hook` is the native binary. `npm i -g ./release-out` installs it as the `context-mode` package, and `context-mode setup` writes each agent's hook and MCP commands to start that binary. Node 24.15.0 or later runs the CLI and the Node helper parts that remain.

## Measured

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/speed-dark.svg">
  <img src="docs/assets/readme/speed-light.svg" alt="Median time on the built binary: PreToolUse deny 1.3 ms, MCP ctx_index 2.3 ms, MCP ctx_search 3.1 ms. Axis from zero." width="700">
</picture></p>

Median of 25 runs each after warmup, measured on the built binary: Linux x64, Node 24.22.1, 2026-12-31. The slowest tenth is the 90th percentile. Commands, harness and every run: [docs/measurements.md](docs/measurements.md).

| Measure | Median | Slowest tenth |
|---|---:|---:|
| `PreToolUse` deny, `release-out/hook --agent claude-code` | 1.3 ms | 2.1 ms |
| MCP `ctx_index` round trip, `release-out/hook server --agent claude-code` | 2.3 ms | 6.3 ms |
| MCP `ctx_search` round trip, `release-out/hook server --agent claude-code` | 3.1 ms | 4.1 ms |

## Status

Mirror of `blood/hook/src/hook_answer.blood`, `blood/hook/src/pre_tool_use.blood`, `blood/hook/src/post_tool_use.blood`, `blood/hook/src/session_prompt.blood`, `blood/hook/src/hook_store.blood`, `blood/hook/src/server.blood` and `blood/hook/src/tool_dispatch.blood` on this commit.

### Surfaces answered by Blood

| Surface | Answered by |
|---|---|
| Hook events: `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionStart`, `UserPromptSubmit`, `PreCompact`, `Usage`, `session_compact`, and Codex `Stop` | Blood (`hook_answer.blood`, `pre_tool_use.blood`, `post_tool_use.blood`, `session_prompt.blood`, `hook_store.blood`) |
| MCP `initialize`, `ping`, `tools/list`, cancel | Blood (`server.blood`) |
| `ctx_index` | Blood (`index.blood`) |
| `ctx_execute` | Blood (`execute.blood`) |
| `ctx_batch` | Blood (`batch.blood`) |
| `ctx_search` | Blood (`search.blood`) |
| `ctx_resume` | Blood (`resume.blood`) |
| `ctx_stats` | Blood (`stats.blood`) |
| `ctx_doctor` | Blood (`setup_hosts.blood`) |
| `ctx_upgrade` | Blood (`setup_hosts.blood`) |
| `ctx_purge` | Blood (`purge.blood`) |

### Processes the binary starts

The binary starts Node only for `helper.mjs`: HTTPS fetch and HTML-to-text during `ctx_index` of a URL or HTML file. The CLI and setup stay in Node (`cli.mjs`), and OpenCode, Pi and OMP keep JavaScript plugin shims that call the binary.

## Tools

Nine MCP tools, in fixed order. Inputs, defaults and byte caps: [docs/tools.md](docs/tools.md).

| Tool | What it does |
|---|---|
| `ctx_execute` | Runs code or a shell command in a sandbox; returns what it prints, up to 16,384 B |
| `ctx_batch` | Runs many commands, indexes their output, searches it in one call |
| `ctx_index` | Indexes a file, folder, text or URL into the project database |
| `ctx_search` | Searches the local index; returns the matching parts |
| `ctx_resume` | Returns the state block (at most 2,048 B), or one full row by `seq` |
| `ctx_stats` | Shows how much output stayed out of context |
| `ctx_doctor` | Checks the install; each FAIL names its fix |
| `ctx_upgrade` | Installs, upgrades or uninstalls |
| `ctx_purge` | Deletes indexed data by session, source or project |

## How it works

1. `PreToolUse` checks the user's deny list, WebFetch, curl and wget, HTTP and build commands, then a full-file `Read` over 16,384 B or a shell dump such as `cat`. A match is denied with the exact `ctx_*` call to use instead.
2. `ctx_execute` writes the script to a temp folder and runs it in the project folder; only what it prints comes back, up to 16,384 B.
3. Output over 8,192 B is chunked and indexed in SQLite FTS5, with a Porter-stemmed table for words and a trigram table for paths and partial words; `ctx_index` chunks are at most 4,096 B. The agent gets the best-matching chunks and a `ctx_search` line for the rest.
4. After a compaction, a state block of at most 2,048 B comes from the session journal; long lines become `ctx_resume(seq)` pointers that return the whole row.

Limits, defaults and the source of every step: [docs/how-it-works.md](docs/how-it-works.md). Algorithms: [docs/algorithms.md](docs/algorithms.md).

## Security and privacy

- **Zero telemetry.** Usage data, events and crash reports stay on your machine in `~/.context-mode`; one SQLite `context.db` per project. `ctx_purge` deletes indexed data by session, source or project. Each prompt hook and tool call also adds a local timing line to `$XDG_RUNTIME_DIR/context-mode-telemetry.ndjson`, where that variable is set: time, outcome, tool name and program path, never prompt or command text. Nothing here sends it anywhere; `CONTEXT_MODE_TELEMETRY=0` turns it off.

### Network calls

Three network calls, each started by you or your agent (rule D-PRIVACY-NET-1):

| Call | When | File |
|---|---|---|
| Fetch of a URL for `ctx_index` | Your agent asks for a page. The fetch blocks private and link-local addresses, checks each address the host name points to, connects to the address it checked, and checks again at each redirect | [src/core/sandbox/fetch.ts](src/core/sandbox/fetch.ts) |
| One read of npm dist-tags, with `git ls-remote` of release tags as the fallback | You run `context-mode doctor`, to check for a new version | [src/core/ops/doctor-env.ts](src/core/ops/doctor-env.ts) |
| `npm i -g context-mode`, or `gh issue create` | You run `context-mode upgrade`, or press a key to send the debug report | [src/cli/commands.ts](src/cli/commands.ts) |

### Sandbox boundary

- **`ctx_execute` runs as your user.** It gets your files, network and environment except preload variables; "sandbox" here means the output stays out of the context. Keep your agent's permission prompts on.

## Docs

| Document | Contents |
|---|---|
| [docs/tools.md](docs/tools.md) | Every tool, input and byte cap |
| [docs/how-it-works.md](docs/how-it-works.md) | Hooks, sandbox, search, compaction, storage and limits |
| [docs/algorithms.md](docs/algorithms.md) | Chunking, ranking, FTS5 and the store |
| [docs/install/README.md](docs/install/README.md) | Install, update, uninstall and troubleshooting for each agent |
| [docs/measurements.md](docs/measurements.md) | Commands and raw runs behind the timing and output numbers |
| [docs/architecture/](docs/architecture/) | Design records |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Build and issue rules |

## Published installs (original TypeScript program)

The npm package `context-mode` and the agent marketplaces ship the original TypeScript program from [the upstream project](https://github.com/mksglu/context-mode), not the Blood binary in this repository. Install, update and remove per agent: [docs/install/README.md](docs/install/README.md#per-agent-install-update-check-and-remove). For this build, use [From source](#from-source).

## FAQ

<details>
<summary>What does the npm package install?</summary>

The published `context-mode` package and the agent marketplaces still ship the original TypeScript program from [the upstream project](https://github.com/mksglu/context-mode). This repository's Blood binary comes from [From source](#from-source).

</details>

<details>
<summary>Why does the binary still need Node?</summary>

The binary starts Node only for `helper.mjs`: HTTPS fetch and HTML-to-text during `ctx_index` of a URL or HTML file. The CLI and setup run in Node too, and the OpenCode, Pi and OMP plugin shims call the binary. Hooks and all nine MCP tools run in `release-out/hook`.

</details>

<details>
<summary>Does <code>ctx_execute</code> isolate my files or network?</summary>

No. It runs as your user and can reach your files, network and environment, except preload variables. "Sandbox" here means the output stays out of the agent's context window. Keep your agent's permission prompts on.

</details>

<details>
<summary>Where is my data stored, and how do I delete it?</summary>

Usage data and indexes stay on your machine in `~/.context-mode`, with one SQLite `context.db` per project. Zero telemetry. `ctx_purge` deletes indexed data by session, source or project.

</details>

## Contributing

Build and issue rules: [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits and license

This repository is a fork of `mksglu/context-mode` (https://github.com/mksglu/context-mode), rewritten in Blood. The original TypeScript program is still what the published npm package and the agent marketplaces ship.

[LICENSE](LICENSE) is Elastic License 2.0 (ELv2), a source-available license, not open source, and its copyright line is unchanged. You may use, copy, change and share the code, and use it at work, free of charge. The license keeps three uses for the licensor:

1. Offering the software to others as a hosted or managed service that gives them a large part of its features.
2. Moving, changing, turning off or getting around the license key functions, or removing or hiding what the license key protects.
3. Changing, removing or hiding the licensor's license, copyright or other notices.
