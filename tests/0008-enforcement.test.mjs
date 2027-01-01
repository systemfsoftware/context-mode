// The shell reader (blood/shell) on its own: copied out of the repository, built to WebAssembly and started with
// nothing from the host. It answers only if it needs no file, clock or process.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const skip = process.platform === "linux" ? false : "the WebAssembly file is the same on every system; Linux builds it";

const PACKAGE = `Package {
    name: "probe"
    caps: []
    deps: [Dep { name: "shell_reader", source: .Path { path: "../shell" } }]
    ffi: Ffi { symbols: ["read_line"] }
}
`;

// One line per command: program, arguments, wrappers, and where it stands, split by control characters.
const PROBE = `namespace probe

@export("read_line")
pub fn read_line(line: [u8], mut out: [u8]) -> i32 {
    let text = std.text.from_utf8_lossy(line)
    let parsed = shell_reader.pt_parse_shell(text)
    if !parsed.ok {
        return -1i32
    }
    let answer = ""
    for c in shell_reader.pt_unwrap(parsed.commands) {
        let args = std.text.join(c.args, "\\u{1f}")
        let wraps = std.text.join(c.wrapped_by, "\\u{1f}")
        answer = "\${answer}\${c.argv0}\\u{1e}\${args}\\u{1e}\${wraps}\\u{1e}\${c.redirects_to_file}\\u{1e}\${c.inside_construct ?? ""}\\n"
    }
    let bytes = std.bytes.of_str(answer)
    let view = bytes.view_of()
    let i: u64 = 0
    while i < view.len {
        out[i] = view[i]
        i += 1
    }
    view.len.to_i32()
}
`;

let dir;
let wasm;

before(() => {
  if (skip) return;
  dir = mkdtempSync(path.join(tmpdir(), "cm-shell-reader-"));
  cpSync(path.join(ROOT, "blood/shell"), path.join(dir, "shell"), { recursive: true });
  mkdirSync(path.join(dir, "probe/src"), { recursive: true });
  writeFileSync(path.join(dir, "workspace.blood"), 'Workspace {\n    members: ["shell", "probe"]\n}\n');
  writeFileSync(path.join(dir, "probe/package.blood"), PACKAGE);
  writeFileSync(path.join(dir, "probe/src/probe.blood"), PROBE);
  const args = ["build", "probe", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", "probe.wasm"];
  execFileSync("blood", args, { cwd: dir, env: { ...process.env, BLOOD_CC: process.env.WASM_CC }, stdio: ["ignore", "ignore", "pipe"] });
  wasm = new WebAssembly.Module(readFileSync(path.join(dir, "probe.wasm")));
});

after(() => dir && rmSync(dir, { recursive: true, force: true }));

function read(line) {
  const e = new WebAssembly.Instance(wasm, {}).exports;
  const text = new TextEncoder().encode(line);
  const at = e.blood_alloc(text.length, 16) >>> 0;
  const out = e.blood_alloc(65536, 16) >>> 0;
  new Uint8Array(e.memory.buffer).set(text, at);
  const n = e.read_line(at, text.length, out, 65536);
  if (n < 0) return "unread";
  const answer = new TextDecoder().decode(new Uint8Array(e.memory.buffer, out, n));
  const list = (s) => (s === "" ? [] : s.split("\x1f"));
  return answer.split("\n").slice(0, -1).map((row) => {
    const [argv0, args, wraps, toFile, inside] = row.split("\x1e");
    return { argv0, args: list(args), wraps: list(wraps), toFile: toFile === "true", inside };
  });
}

test("the shell reader asks nothing of its host", { skip }, () => {
  assert.deepEqual(WebAssembly.Module.imports(wasm), []);
});

const plain = { wraps: [], toFile: false, inside: "" };
const CASES = [
  ["quotes, a variable and text that is not ASCII", "git status && rm -rf 'a b' \"$HOME/é\"", [
    { ...plain, argv0: "git", args: ["status"] },
    { ...plain, argv0: "rm", args: ["-rf", "a b", "$HOME/é"] },
  ]],
  ["programs that start another program", "sudo -u root env A=1 curl -s x | timeout 5 xargs -n1 grep -r y .", [
    { ...plain, argv0: "curl", args: ["-s", "x"], wraps: ["sudo", "env"] },
    { ...plain, argv0: "grep", args: ["-r", "y", "."], wraps: ["timeout", "xargs"] },
  ]],
  ["a shell inside a shell", "bash -lc 'cat f; git push'", [
    { ...plain, argv0: "cat", args: ["f"], wraps: ["bash -c"] },
    { ...plain, argv0: "git", args: ["push"], wraps: ["bash -c"] },
  ]],
  ["a loop that writes a file", "for f in a b; do wc -l $f > out; done", [
    { ...plain, argv0: "wc", args: ["-l", "$f"], toFile: true },
  ]],
  ["commands inside an argument", "echo $(git log -1) `id`", [
    { ...plain, argv0: "echo", args: ["$(git log -1)", "`id`"] },
    { ...plain, argv0: "git", args: ["log", "-1"], wraps: ["$()"] },
    { ...plain, argv0: "id", args: [], wraps: ["`"] },
  ]],
  ["text fed to a command is no command", "cat <<'EOF'\nrm -rf /\nEOF", [{ ...plain, argv0: "cat", args: [] }]],
  ["a quote that never closes", "echo 'open", "unread"],
];

for (const [name, line, want] of CASES) {
  test(`the shell reader alone reads ${name}`, { skip }, () => {
    assert.deepEqual(read(line), want);
  });
}
