// Test fixture: a POSIX executable named `hook` in a fake package dir. It matches the native binary's
// preflight probe (unknown --agent exits 0), serves MCP from the package's server.mjs when started as
// `hook server ...`, and forwards hook events to the package's hook.mjs. Never part of the shipped tree.
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

const shellWord = (s) => "'" + s.split("'").join("'\\''") + "'";

export function writeHookBinary(dir, node = process.execPath) {
  const file = path.join(dir, "hook");
  const server = path.join(dir, "server.mjs");
  const hook = path.join(dir, "hook.mjs");
  const script = `#!/bin/sh
case " $* " in *" --agent __context_mode_preflight__ "*) exit 0;; esac
if [ "$1" = server ]; then
  shift
  exec ${shellWord(node)} ${shellWord(server)} "$@"
fi
exec ${shellWord(node)} ${shellWord(hook)} "$@"
`;
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}
