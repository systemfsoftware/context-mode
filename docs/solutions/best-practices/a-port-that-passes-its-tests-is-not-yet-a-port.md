---
title: A port that passes its tests is not yet a port
date: 2026-12-28
last_updated: 2027-01-01
category: best-practices
module: blood/hook
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - Moving a tool, a hook or a helper from TypeScript to Blood
  - Reviewing a port whose own tests all pass
  - Deciding whether a difference from the replaced code is a fault
retire_when: No tool handler written in TypeScript is left on main.
tags: [port, blood, wrong-assumption, concurrency, multi-project, review]
---

# A port that passes its tests is not yet a port

## Context

Two beliefs guided the first server port, and both were wrong.

**"It passes the tests, so it does what the old code did."** The native server passed them and kept one store handle for the whole process. The old code opened the store of each call's own project, so no test had ever said that one server serves several projects. Text saved for a second project went into the first project's store.

**"Both programs agree, so the port is right."** The port copied the schema upgrade faithfully, and the upgrade was broken in both. Each server read the schema version before it took the write lock. One server alone never noticed. When several servers opened one older store together, most calls failed, in the old program as well.

## Guidance

A test suite lists what somebody once thought of. A property the old code had by its structure is in no test, because it could not break there. A rewrite changes the structure, and the property goes without a red test.

Ask what the old structure gave for free:

- It opened things for each call. Does the new code keep state between calls, and whose state is it when the next call belongs to another project?
- It let the runtime order the calls. What happens now when calls overlap, are cancelled, or lose their host halfway?
- It inherited limits from its runtime. What ends a wait on a child program that never answers?

Then ask what both programs share: is a fact read before the lock that protects it?

Ask also what the port says where nothing was ported yet. Two rows of the native doctor were fixed texts that said PASS, and the tests only asked whether the rows were there. A person with an old install read that all was well. A part that is missing says so or fails. It never answers for a check that did not run, and its test starts from a machine where the check must say no.

Run both programs on the same input and compare the stored rows as well as the reply. A row in the wrong store does not show in the reply.

Agreement is weaker evidence than difference. A difference proves that one of the two is wrong. Agreement can mean that both are. A fault that loses data or fails calls is a fault even when the old program has it, and it is fixed in both while both are in use.

## Why This Matters

Both faults had one shape: right for one project and one server, wrong for two. The tests used one of each, so more tests of that kind would have stayed green.

The rules that hold for every port:

- State that outlives a call is keyed by what the call belongs to.
- A fact that decides a write is read under the lock that guards the write.

## When to Apply

- Before the first review of a port, while its structure is still cheap to change.
- When someone answers a finding with "the old code does that too". Ask whether it loses data or fails a call. If it does, the answer settles nothing.

## Examples

What would have caught each fault early:

- One server, two projects, one save in each, then a search from both sides. A first save by path and a first save by content failed in different ways, so both orders are needed.
- One store with an older schema and several servers that open it at the same moment. One server, repeated any number of times, never shows it.

The smell to look for in a diff: a variable in the server's loop that holds one of something (a store, a project, a session) while the call it serves names its own.

## Related

- Both faults were found by review and fixed in #13. `CODING_STANDARDS.md` holds the rules that came out of them.
