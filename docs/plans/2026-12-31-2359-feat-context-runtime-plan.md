---
title: Context Runtime - Plan
type: feat
date: 2026-12-31
topic: context-runtime
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
---

# Context Runtime - Plan

## Goal Capsule

- **Objective:** An agent finishes the same work for fewer total tokens, and still follows what the person told it after its conversation is summarized. This holds when another program runs the agent.
- **Means:** context-mode learns who wrote each part of the context, shows exact whole parts, carries the person's rules through a summary, and is judged on whole sessions.
- **Product authority:** the repository owner. This plan covers the first three areas and their scoreboard. Letting the agent manage its own context is a later plan.
- **Open blockers:** none.

## Product Contract

### Summary

context-mode v1 makes single results smaller. The next step makes the whole session smaller without losing the work or the rules. It starts with the text an agent needs most: the right lines, and the person's own words.

### Problem Frame

Cutting results has not yet made sessions cheaper in tokens. The project's own benchmark of 2026-10-21 (`bench/RESULTS.md`) says v2 "does not yet cut session tokens": the median rose on small and large tasks, though far fewer bytes were read.

A cut result often costs a second look. In 60 recent sessions of one heavy user, 194 of 4,403 results were cut. Of those, 189 were under 16 KB. The agent mostly went back to the file by another command, so the cut saved little and added a turn.

An agent often runs inside another program. That program adds its rules to each message and adds them again after every summary. In one long session this was about 100 KB each time, far more than any cut saved. context-mode saved that text as the person's request, and ranked results by it. The host, the program and context-mode each add text without knowing what the others added.

Summaries lose rules. In one study "do not touch" rules were lost 36.8 % of the time and "how to work" rules 35.9 %, against 6.2 % for feature requests.

### Key Decisions

- **Judge whole sessions.** Total tokens, cost and finished work decide. Bytes cut do not. Governs R11, R12, R13.
- **Exact text before summaries.** One study found whole files beat the best compressor by 6.3 points. Governs R4, R5, R6.
- **The wrapper is part of the design.** An agent inside another program is a normal case with its own tests. Governs R1, R2, R3, R10.
- **Agent-run memory waits for proof.** One study found it strong under tight limits for some models, and worse than the harness for Claude Opus 5.5 until limits grew. Most hosts give an extension no way to change earlier messages.

### Actors

- A1. The person: writes requests, rules and corrections.
- A2. The agent: reads the context and does the work.
- A3. The host: runs the agent, calls hooks and writes the summary.
- A4. The wrapper: a program that runs the host and adds its own text to messages.

### Requirements

**Whose words are they**

- R1. Every saved prompt records who wrote each part: the person, the wrapper, or an automatic notice.
- R2. Only the person's words set the current task, the recall search and the choice of shown lines.
- R3. An unknown wrapper never causes loss: text whose writer is unknown is kept whole and marked unknown.

**The right lines first**

- R4. A result is shown whole when the agent asked for an exact part of a file and the part fits the host's own limit.
- R5. A shortened result shows whole units, such as a function, a failing test or a table row with its header, with line numbers.
- R6. A shortened result says what is missing and gives one command that returns exactly that.
- R7. A result is shortened only when the expected saving is larger than the cost of looking again, measured on real sessions.

**Rules survive**

- R8. The person's standing rules and corrections are kept word for word, and a later correction replaces the earlier rule.
- R9. After a summary, the agent sees every rule still in force and every step whose outcome is unknown.
- R10. context-mode does not repeat text that the host or wrapper already supplies after a summary.

**The scoreboard**

- R11. A test compares the same tasks with context-mode off, as it is today, and with the change, with and without a wrapper.
- R12. Each run reports finished work, broken rules, total input and output tokens, cost, time and how often the agent looked again.
- R13. A change ships only when finished work does not fall, no more rules are broken, and total tokens fall against context-mode off.

### Key Flows

- F1. A wrapped message arrives.
  - **Trigger:** the wrapper sends its text and the person's request in one prompt.
  - **Steps:** context-mode marks the parts, saves them with their writer, and searches with the person's words.
  - **Covers R1, R2, R3.**
- F2. A large result arrives.
  - **Trigger:** a tool returns more than the limit.
  - **Steps:** context-mode checks whether the agent named an exact part, then shows it whole or picks whole units and names the rest.
  - **Covers R4, R5, R6, R7.**
- F3. The conversation is summarized.
  - **Trigger:** the host starts a summary.
  - **Steps:** context-mode gives the host the rules to keep. After the summary it checks which rules and open steps are missing and supplies only those.
  - **Covers R8, R9, R10.**

### Acceptance Examples

- AE1. **Covers R2.** Given a 100 KB wrapper text and the request "fix the login test", when a large result is cut, then its lines match the login test and not the wrapper's rules.
- AE2. **Covers R3.** Given a wrapper context-mode has never seen, when a prompt arrives, then the whole text is saved and marked unknown.
- AE3. **Covers R4.** Given a request for lines 350 to 620 of a file, when the text is 13 KB, then all of it is shown.
- AE4. **Covers R5, R6.** Given a test log with two failures, when it is shortened, then both failures are whole and the reply names the lines left out.
- AE5. **Covers R8, R9.** Given "never touch the release folder" and a later "you may edit its README", when the conversation is summarized twice, then the agent still refuses other edits there and allows that one.
- AE6. **Covers R9.** Given a push whose reply was lost, when the conversation is summarized, then the agent checks the remote before it pushes again.
- AE7. **Covers R10.** Given a wrapper that repeats the person's rules after a summary, when the session goes on, then context-mode does not add the same rules again.

### Scope Boundaries

**Deferred for later**

- The agent replaces parts of its own context. It needs the scoreboard first, and a host that allows it.
- Changing the text a wrapper adds. context-mode can measure and report it; only the wrapper can remove it.
- Rules that improve themselves from past sessions.

**Outside this product's identity**

- Running agents, or replacing the host or the wrapper.
- Sending session text to an outside service.

<!-- ce-section: work-relationships -->
### How This Work Fits Together

This plan covers writers, lines, rules and the scoreboard. The breakdown below is the current understanding, not a promise.

- Agent-run context
  - Depends on the scoreboard (R11 to R13).
  - Still to decide: which hosts let an extension change earlier messages.
- Self-improving rules
  - Depends on agent sessions replayed by the scoreboard.
- Moving the last TypeScript to Blood
  - Can proceed independently of this plan.

### Outstanding Questions

**Deferred to Planning**

- Which wrappers to support first beside the one already seen, and how each marks the request.
- How a standing rule is told apart from a one-time request without a model call.
- Which limit R7 starts from for each host.
- How many tasks and repeats the scoreboard needs to see a real difference.

### Sources / Research

- `bench/RESULTS.md`: session tokens did not fall, 2026-10-21.
- `docs/architecture/NO-LOSSY-CUT.md` and `docs/architecture/adr/0009-compaction-and-memory.md`: the rules this work extends.
- [Skip the Compressor](https://arxiv.org/abs/2610.21073): whole files against compressors and retrievers.
- [Benchmarks Are Surprisingly Compaction-Friendly](https://arxiv.org/html/2610.31778): which kinds of rules a summary loses.
- [Letting Models Manage Their Own Context](https://arxiv.org/abs/2611.34147): model control against harness control, by model and limit.
- [Context Language Models](https://arxiv.org/abs/2609.37725): an agent that edits its own context.
- [Agent Skills for Context Engineering](https://github.com/muratcankoylan/agent-skills-for-context-engineering): the test methods for cuts, summaries and matched comparisons.
- [Claude Code hooks](https://code.claude.com/docs/en/hooks): what a hook may add before and after a summary.
