# Install context-mode v2 on Claude Code

## Install

```sh
claude plugin marketplace add mksglu/context-mode
claude plugin install context-mode@context-mode
```

Update:

```sh
claude plugin update context-mode@context-mode
```

Check: `context-mode doctor`

Restart Claude Code after the install and after each update.

`npm i -g context-mode` also gives the `context-mode` command for doctor.

Setup is the fallback and the repair for what the native step cannot do:

```sh
context-mode setup --agents claude-code
```

With no terminal (a script or CI), add `--yes`: `context-mode setup --yes --agents claude-code`. Without it, setup stops with exit 2.

To do the setup step by hand, run `context-mode setup --print claude-code` and follow what it prints.

## What setup changes

- Runs `claude plugin marketplace add` on the installed package folder, then `claude plugin install context-mode@context-mode`.
- The plugin brings the MCP server, the hooks (`hooks/claude-code.json`: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse) and the skills `/ctx-doctor`, `/ctx-stats` and `/ctx-upgrade`.
- Removes old context-mode hook commands from `~/.claude/settings.json`.
- Effect: the call runs, then a large result is replaced by a short selection that names `ctx_search` (replace).
- Backs up each file first. A failed step is rolled back byte for byte.
- Never edits `CLAUDE.md`, `AGENTS.md` or other instruction files.

## Verify

```sh
context-mode doctor --agents claude-code
claude plugin list
```

`context-mode@context-mode` must be listed and enabled. Then run `/ctx-doctor` in Claude Code.

## Remove

```sh
claude plugin marketplace remove context-mode
```

`claude plugin marketplace remove` removes the marketplace and its plugins. If you also ran setup, undo it first:

```sh
context-mode setup --remove --agents claude-code
```

It puts each touched file back. To remove the package too, see [Uninstall](./README.md#uninstall).

## Known limits

- The setup route adds the package folder from npm as a marketplace. The native route adds `mksglu/context-mode` from GitHub; use one of the two, not both.
- Verified live on Claude Code 2.1.274 without a login: `claude -p` against a local fake Anthropic endpoint ran our hook and the model saw the `ctx_search(` redirect for a 200 KB file (`tests/e2e/claude-code-fire.test.mjs`). A logged-in session was not run.
- Hooks do not run when the plugin is disabled (`claude plugin enable context-mode@context-mode`; setup does this for you) or when `disableAllHooks` is `true` in a Claude Code settings file. Doctor fails with the fix for both; it never edits your settings.
- `claude mcp add` by hand adds the MCP server only, with no hooks. Use `context-mode setup --print claude-code` instead.
- Skill and rule files under `~/.claude` (or `$CLAUDE_CONFIG_DIR`), such as `skills/<skill>/references/*.md`, rule files and `CLAUDE.md`, reach the model whole at any size (#1326). This also holds when `skills/<skill>` is a symlink to a folder outside `~/.claude`, for example a dotfiles repo (#1345).
- A tool output over 4,096 bytes is stored whole and comes back as a short search pointer; `ctx_search` reads any part of it back. Saving on our bench: 42% of tool bytes.

## Report a problem

Run `context-mode doctor --agents claude-code`. A failed check prints a `gh issue create` command and a report file under `~/.context-mode/reports/`. Open the [v2 bug form](https://github.com/mksglu/context-mode/issues/new?template=bug.yml) and paste the report.

To keep the data of each Claude Code profile apart, set `CONTEXT_MODE_DATA_DIR` to its own folder, for example in the `env` block of that profile's `settings.json`. Unset, the data stays in `~/.context-mode`.

Saved text is kept for 30 days after its last use, up to 2 GiB a project. Set `CONTEXT_MODE_RETENTION_DAYS` or `CONTEXT_MODE_RETENTION_MAX_MIB` to a whole number to change either limit.

A program that runs Claude Code for you may restart it, and the same chat then gets a new session id. Set `CONTEXT_MODE_CHAT_ID` to one name for that chat, 1 to 200 printable characters without a space, and its saved text stays together. Unset, each session id is its own chat.

Such a program may also put its own text around a person's message, or send notices of its own. Then it can say who wrote each message, and only the person's words set the task and the search. Set `CONTEXT_MODE_TURNS` to a file, next to `CONTEXT_MODE_CHAT_ID`, and add one JSON line to the file just before each message:

```json
{"v":1,"id":"m1","chat":"chat-14","sha256":"276f22f40719fae01b10d31a9ef8994999d0f3825e1caf8e2b506e829594a9c4","writer":"person","ranges":[{"start":44,"end":63}]}
```

That line is for the message `<rules>\nAnswer in short sentences.\n</rules>\nFix the login page.`, where each `\n` is a line break.

`sha256` is the hash of the whole message as Claude Code gets it; text blocks are joined with a line break. `writer` is `person` for whoever gives the chat its work, or `host` for a notice. `ranges` are the UTF-8 byte offsets of that writer's own words, without the end. When the person takes a message back before any work was done, add `{"v":1,"chat":"chat-14","of":"m1","state":"withdrawn"}`. When they stop it later, use `"state":"stopped"`. Either one counts from the next message or summary on. A message without a line is kept as one of an unknown writer, and `~/.context-mode/hook-errors.log` says so.

To see what a chat cost, run the plugin's `hook` program with `report` and the chat's history file. It counts model calls, input tokens, summaries, shortened results, and the text in messages by header. It prints names and sizes, never the text. Give it several files to also see the middle, lowest and highest run, and what all of them cost together. A resumed chat's file starts with a copy of the old one; that sum counts the copy once. With `--json` it prints the same for a program.

## Verified

Tested on macOS (arm64), Node 26, a clean temporary HOME, the npm-packed build of commit 5c41eb61.

| Command | Claude Code version | Date | Result |
|---|---|---|---|
| `context-mode setup --yes --agents claude-code` | 2.1.309 | 2026-10-23 | Pass: `~/.claude/settings.json` (`extraKnownMarketplaces`, `enabledPlugins`) and `~/.claude.json` written |
| `context-mode setup --yes --agents claude-code` (second run) | 2.1.309 | 2026-10-23 | Pass |
| `context-mode doctor --agents claude-code` | 2.1.309 | 2026-10-23 | Pass |
| `context-mode setup --remove --yes` | 2.1.309 | 2026-10-23 | Pass: files restored (`Restored N file(s).`) |

Not run: a live, logged-in Claude Code session that fires the hooks. Windows commands. Evidence: [CLI report](https://github.com/mksglu/context-mode/blob/274600e2ffab843e89c1dfa09b0d649e650c962f/docs/v2/CLI-REPORT.md), [engine tests](../../tests/0019-setup-engine.test.mjs), [DEVIATIONS](../architecture/modules/DEVIATIONS.md).
