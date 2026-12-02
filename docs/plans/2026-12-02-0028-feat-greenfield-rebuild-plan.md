---
title: Greenfield Rebuild - Plan
type: feat
date: 2026-12-02
topic: greenfield-rebuild
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
---

# Greenfield Rebuild - Plan

## Goal Capsule

- **Objective:** Rebuild this fork as a product we own, around what coding agents measurably need: keep large tool output out of the conversation without ever withholding what the agent must read, with tools that each have one clear job.
- **Product authority:** the maintainers' decision to own the product rather than track upstream releases. Upstream stays a source of ideas, not a release line we follow. The product is never switched off during the rebuild.
- **Open blockers:** none.

## Product Contract

### Summary

The fork becomes a product we own. It keeps bulky tool output out of the agent's context, keeps what it hides findable in one call, and gives the agent only the tools its work needs. Operators set its limits in one place. Success is measured against the baseline below, not against upstream's feature list.

### Problem Frame

Measured on one heavily used developer machine running the current fork:

- **It withholds what the agent was told to read.** A read of an 89-line skill reference, and a shell read of four skill references, each came back as one line and a pointer to search. All were instructions that say "read this before acting".
- **Its recovery hints don't help.** The suggested search terms in those pointers were stopwords ("can their they", "have settings more"). A cut JSON result, stored with control characters, failed to parse when retrieved.
- **It saves less than it could.** 41.4% kept out all-time. Tools outside its covered set produced 34.8 MB over 2,046 calls with 0% trimmed. One supported agent reached 18.7%.
- **What it stores goes mostly unsearched.** The index holds 5,025 sources, 447,784 chunks and 82.6 MB, yet search was called 177 times. The journal recorded 0 decisions.
- **Its tool list overlaps other tools.** It has 9 agent-facing tools. Operator tools (stats, doctor, upgrade, purge) sit beside work tools. Resume overlaps durable memory and session-handoff tools, and search overlaps code-search tools for code.
- **Its storage has no host-wide limit.** The store holds 9.6 GB. The only limit is per project.
- **Its errors are noisy.** The hook error log has 39,327 lines; 39,008 of them are one "no git directory" error, logged once per call across two days. "database is locked" errors still occur.
- **Operators have almost no settings.** It reads three environment variables (data directory, telemetry, security). The cut threshold, which tools it covers, retention and a disk cap cannot be configured.

### Requirements

**Content the agent asked for**

- R1. When the agent asks for specific content (a named file or an explicit line range under the size budget), it gets that content in full, never a pointer.
- R2. An instruction or skill file comes back in full up to a hard ceiling. Above it, the agent gets the file's outline and can fetch any section by name in one call.
- R3. The size budget is measured in tokens, not bytes.

**Output that is cut**

- R4. A cut output shows its high-signal skeleton inline: failing test names, error lines, a diff's file list, JSON keys and array counts.
- R5. The reply says what was dropped (size and kind) and gives one call that returns the exact dropped part. Recovery hints come from the tool call's own arguments and landmarks in the output, never from guessed search words.
- R6. Dropped content is kept as plain stored output that the agent's own read, range and query tools can open. No new query language.
- R7. The cut threshold adapts to how full the context window is, in a few coarse bands: little is cut early in a session, more near compaction. It applies only to new output, never to earlier turns, so R8 holds.
- R8. Cut replies are deterministic for the same output, so they don't break the provider's prompt cache.

**Tools**

- R9. The agent sees only work tools. Health checks, stats, upgrades and purges move to an operator surface outside the agent's tool list.
- R10. Each job has one owner. The product does not duplicate durable memory, code search or session handoff, which other tools already own.
- R11. Each remaining tool's description says what it does, when to use it and what it returns. Each error says how to recover.

**Operation**

- R12. One declared per-host configuration controls the budget, which tools are covered or ignored, retention and a host-wide disk cap. The defaults need no tuning.
- R13. Disk use is capped host-wide. Content from a live session is never evicted. Expired content returns an error saying it expired and how to regenerate it.
- R14. Fail-open: if interception, parsing or storage errors, times out or is locked, the agent gets the uncut output and its work is not blocked. Stored output is keyed on session and call identity only, never on a version-control repository.
- R15. Interception adds bounded latency to each tool call, whatever the mechanism (hook, MCP proxy or native plugin). A repeated failure is reported once per cause, not once per call.
- R16. Parallel sessions and subagents don't contend: each one's stored output is scoped to it, and a parent can read its children's.
- R17. Every supported coding agent gets the same output-shaping contract. How each agent's harness carries it may differ, so no agent is limited to the weakest harness's API.
- R18. Savings are reported per tool family as tokens in, tokens kept out, and how often cut content is retrieved.

### Key Decisions

- **We own the product.** Chosen over narrower fixes to the upstream fork (tool catalog, savings, storage or hook cost alone).
- **Never withhold content the agent named over saving bytes.** R1 outranks the kept-out share. One forced re-read costs more than the bytes it saves.
- **Measure net savings, not the kept-out share.** Tokens saved minus the tokens spent on pointers and retrieval is the number that counts.
- **New name, no `ctx_*` tools.** Upstream tool names carry model habits for tools we drop or merge.
- **Search only where it is used.** 447,784 chunks indexed against 177 searches shows that indexing everything doesn't pay. Planning decides what, if anything, still gets indexed.

### Success Criteria

- No cut on a named file under budget, an explicit range, or an instruction file under its ceiling, checked on a replay of real sessions.
- Every cut is recovered in one call (median and p95 calls per cut = 1).
- Net token savings per session beat today's baseline on the same replay.
- No agent-visible tool overlaps another tool's job (an audit against R10).
- Host-wide disk use stays under the configured cap, and no live session's content is ever evicted.
- Interception's p95 added latency stays under a bound set during planning, and no injected failure blocks a tool call.

### Scope Boundaries

- Out of scope: hosting, the upstream "Gateway", and any public release of the rebuilt product.
- Out of scope: replacing durable memory, code search or session handoff.
- Out of scope: migrating old 1.x data.

### Outstanding Questions

- [Planning] How the shaper learns how full the context window is on each agent, and the fallback when an agent doesn't expose it (R7, R17).
- [Planning] The exact rule that identifies an instruction or skill file, and the token ceiling (R2).
- [Planning] How tokens are counted (exact tokenizer, one shared tokenizer, or an estimate) within the latency bound (R3, R15).
- [Planning] How session identity and parent-to-subagent links reach the shaper on each agent (R16).
- [Planning] Which output kinds get a dedicated skeleton (tests, diffs, JSON, logs), the generic fallback, and how binary or corrupted output is stored safely (R4, R6, R8).
- [Planning] Whether savings reporting goes to OTLP, a local file for the operator tool, or both (R18).
- [Planning] The cutover path that never switches the product off: replay validation, then an atomic switch, without breaking sessions in flight.
- [Planning] The new product's name and where its repository lives.
- [Planning] Whether output capping and indexing for code runs lives in a separate code-execution tool or in shaping all shell output. Measured over 30,032 real code-execution calls: 63% were shell commands (75% of them already filtering with head, grep, wc or jq), 37% were JavaScript or Python (74% of those reading a file or parsing JSON in code); 187 used the file parameter and 6,185 asked for the full output to be indexed; replies had a median of 2.2K characters and a p99 of 16K. The agent's own shell can run the same scripts, but does not cap or index their output (R10).
- [Planning] Rebuild in place on this fork or start a new codebase; verify against this fork's code.
- [Planning] What happens to the existing store at cutover.
