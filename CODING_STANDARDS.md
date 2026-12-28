# Coding standards

Rules this repository learned from its own review findings and fixes. The pull requests in brackets are the evidence.

## Store

- A server serves several projects at once. A call uses the open handle of its own project's store, never the handle the last call left behind. Why: `docs/solutions/best-practices/a-port-that-passes-its-tests-is-not-yet-a-port.md`. (#13)
- A fact that decides a write, such as the schema version, a live owner or a row's age, is read inside the write transaction. A fact read before the lock is stale once another server holds it. (#13)
- Text that was checked is the text that is stored. Do not read a file a second time between the check and the write. (#13)

## Server and child programs

- Every wait on a child program, a host or a helper has a limit, and reaching it ends that call only. The server goes on answering other calls. (#13, #16)
- The result of a send, a write or a bind is checked. An ignored result is a lost reply that nothing reports. (#13)
- A permission check that is malformed, empty or failed stops the call. Only a clear yes runs the tool. (#16)

## Blood code

- Text is cut and built by whole characters, never by single bytes. Paths, prompts and search words are often not ASCII. (#14, #17)
- A parser that reads a host's input counts its nesting and stops at a limit. (#14)
- Sort with the standard library, and keep the order of equal items when a reader can see it. (#17)

## Setup and host files

- An entry in a host's file counts as ours only by a mark this product alone writes. A program name that others may also use is no mark. (#11)
- A path written into a shell command is quoted so that `$`, backticks, quotes and backslashes reach the program unchanged, and the reader accepts every form setup ever wrote. (#11)

## Tests

- An assertion must fail on the value it is meant to rule out. Compare a path or a command whole; a check that it contains `hook` also passes on `hook.mjs` and `hooksConfig`. (#11)
- A test of behaviour drives the built binary that hosts start, never a stand-in or the replaced TypeScript. A stand-in may only serve a case about a broken server. (#16, #24)
- A test that must find no agent installed keeps out every `PATH` folder that also holds a real one. (#24)

## Build and CI

- Only the steps that build the binary run in the Nix shell. Every other step keeps the runner's own shell and tools. (#12)

## Maintaining this file

A defect class enters this file only when it appeared in a review finding the author fixed, a fix commit, a cleanup that removed it across the codebase, or a solution record, and no check covers it. State the class as a condition in a few sentences that stay true without naming volatile numbers or symbols, and group rules by area.
