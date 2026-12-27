// Test fixture: a POSIX executable named `hook` in a fake package dir. It matches the native binary's
// preflight probe (unknown --agent exits 0) and otherwise forwards to the package's hook.mjs, like the
// real binary does for events it does not own. Never part of the shipped tree.
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

const shellWord = (s) => "'" + s.split("'").join("'\\''") + "'";

export function writeHookBinary(dir, node = process.execPath) {
  const file = path.join(dir, "hook");
  const hook = path.join(dir, "hook.mjs");
  const script = `#!/bin/sh
case " $* " in *" --agent __context_mode_preflight__ "*) exit 0;; esac
exec ${shellWord(node)} ${shellWord(hook)} "$@"
`;
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}
