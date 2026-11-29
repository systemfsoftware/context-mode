---
title: "feat: Truthful tool results - error classes, cut labels, whole-document pass"
date: 2026-11-29
type: feat
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
base_branch: upstream-2.2.2
origin: pipeline planning brief; the reviewed approach (requirements R1-R8 and the test list) is settled input this plan builds on, not re-opens
---

# feat: Truthful tool results - error classes, cut labels, whole-document pass

## Goal Capsule

- **Objective:** Every tool result an agent reads says truthfully what happened: each error line leads with a class marker (refused / invalid call / fault) and wording that names what failed and the corrected call; OUTSIDE_ROOT routes to an alternative that works; a cut result says it was cut, how many of the total bytes survive, and that its lines are ranked excerpts, not a contiguous range; whole-document tools (Read, Skill, and any tool the user names) return their result whole up to a documented cap.
- **Means:** A class table beside ERROR_TEXT with marker rendering in `CtxError.toLine` (KTD1), a whole-document rung in the PostToolUse ladder (KTD3), and a reserved-width cut label on every replace (KTD4); the OUTSIDE_ROOT reword is KTD5, its naming mechanism KTD2. One PR into base `upstream-2.2.2`; head is the working branch this plan is committed on; units U1-U5 land as ordered commits in that PR.
- **Authority hierarchy:** The reviewed approach (R1-R8, test list) governs WHAT; repo law governs mechanics: docs/architecture/TEST-LAYOUT.md (one test file per area, no new test files), docs/architecture/DEVIATIONS.md (decision rows), CONTRIBUTING.md. This plan does not re-open containment behavior, the replace design, or the class taxonomy.
- **Stop conditions:** Done when every R has a named scenario that fails before its unit and passes after, typecheck passes, and the touched test files pass. No e2e additions, no new tools, no PreToolUse deny changes, no gate runs on this host.

---

## Product Contract

### Summary

Error lines become self-describing (class marker + code + cause + fix), the one error whose guidance dead-ends (OUTSIDE_ROOT) names the root it checked and a route that works, every replaced result carries a cut label, a configurable whole-document pass lets named tools return results whole up to a cap, and the fork version moves to 2.2.2-sf.3.

### Problem Frame

An agent reading a context-mode error cannot tell a policy limit from its own bad call from an internal fault: every error renders as one undifferentiated line, so the agent retries identical calls, apologizes for faults it did not cause, or misses that a limit is liftable (pass `background: true`, drop a field). Two surfaces actively mislead: a replaced result looks like a contiguous tail of the output when it is BM25-ranked excerpts, and OUTSIDE_ROOT points at the project with no usable route (the file is, by definition, outside it). Fixture #1326 in the issue intake records the shape: a Read deny names `ctx_execute(file=...)`, which then fails OUTSIDE_ROOT for the very path the deny suggested. The PR makes each surface state what happened and what to do next.

### Requirements

- R1. Every error code is classified exactly one of: `refused` (a policy limit: OUTSIDE_ROOT, SSRF), `invalid call` (a caller mistake or a limit the caller can lift: UNKNOWN_FIELD, INVALID_ARGS, ONE_OF_INPUT, TIMEOUT), or `fault` (every other code). Adding a code without a class must not compile: the classes live in a Record keyed by ErrorCode beside ERROR_TEXT in src/core/contracts/errors.ts.
- R2. `CtxError.toLine` renders a leading marker with the code before the existing text: `Refused [CODE]:`, `Invalid call [CODE]:`, or `context-mode fault [CODE]:`.
- R3. A fault's own wording names what failed and never says "refused" or "refuses"; interpolated system errors (for example ECONNREFUSED) pass through verbatim. Every invalid-call template keeps a `Fix:` clause naming the corrected form. Every static ERROR_TEXT entry is audited against this; reword only where it misses.
- R4. OUTSIDE_ROOT names the project root it checked as the session's project directory and directs the agent to the host's Read tool (named through prefixToolNames, as READ_DENY_MESSAGE is; offset and limit for files over OUTPUT_CAP) to read the file, or to a session started in that directory to run code against it. It suggests no shell command. The containment check itself does not change.
- R5. A result the PostToolUse replace cuts says at its first line that it was cut, the excerpt bytes kept of the result's total bytes, and that the lines are ranked excerpts, not a contiguous range. The label's width is reserved before the budget selects excerpts, so the reply never grows past today's REPLACE_RETURN_BYTES bound plus the pointer.
- R6. Two new settings, read once at start following the readReplaceTrigger / CTX_REPLACE_TRIGGER_BYTES pattern, documented beside it in docs/tools.md: a list of whole-document tool names (default the host's Read and Skill tools), and a cap for non-Read whole-document tools (default 65,536 bytes).
- R7. Before replacing, a whole-document tool's result is returned whole when its size, measured in the same UTF-8 byte length the Read deny uses, is at or below its cap: OUTPUT_CAP for Read (the Read deny already pages larger Reads), the R6 cap for the others. Every other result keeps today's replace.
- R8. Version becomes 2.2.2-sf.3 in every manifest that carries it.

### Key Decisions

- KD1. Three classes, not per-code flags or free-text labels. **Governs R1, R2.** The taxonomy maps policy limits, caller-fixable mistakes, and everything else; the marker is derived from the class so wording cannot drift per code.
- KD2. The whole-document default covers Read, view, and Skill. **Governs R6, R7.** "The host's Read tool" spans the canonical read names the Read deny already covers; Skill keeps its pass-through behavior, now bounded by the R6 cap instead of unlimited.
- KD3. Test placement follows the repo's area table, not the brief's file list. **Governs the Verification Contract.** The brief named tests/0018-contracts.test.mjs and tests/0008-enforcement.test.mjs. Contracts tests fit 0018 as the brief says. The replace-path tests do not fit 0008-enforcement: that file owns PreToolUse policy (lexer, parse, decide, deny rules); the PostToolUse replace path is owned by tests/prd10-hooks-runtime.test.mjs, which already carries the replaceOutput/replaceBudget tests (line 997 on). TEST-LAYOUT.md: "A fix or a feature does not get a new test file. Put its red test in the file that owns its ADR area." This deviation from the brief is deliberate and recorded here for review.

### Scope Boundaries

- The containment check (root resolution, isInside) does not change (R4).
- No PreToolUse deny changes; the Read deny templates themselves are out of scope (only OUTSIDE_ROOT rewords per R4; READ_DENY_RANGE_TEMPLATE's sed suggestion is a separate surface this plan does not touch).
- No new tools, no store schema changes, no e2e additions; e2e golden cases keep running as CI owns them.
- Subagent case A/B/C routing, the shape-digest mechanism, and non-replace rows are untouched except where R5 and R7 thread through them.
- Considered and not built: prefixing the bare `ctx_doctor` mentions inside Fix clauses of every error line per host (D-HL-NAMES-1 covers hook texts; tool replies keep today's bare names). Widening would touch every host's exact-string tests for no requirement. Evidence that changes the call: a requirement naming bare ctx_doctor on prefixed hosts as a defect.
- docs/install/*.md pages are not updated; R6 names docs/tools.md only.

---

## Planning Contract

### Key Technical Decisions

- KTD1. Error classes and markers. `ERROR_CLASS: Readonly<Record<ErrorCode, "refused" | "invalid" | "fault">>`, frozen, beside ERROR_TEXT in src/core/contracts/errors.ts; a marker map renders the class to its leading marker. `toLine()` returns `MARKER[class] + "[" + code + "]: " + this.message` (marker + space + message for the refused/invalid forms per R2's exact strings). Compile safety is the point of the Record type: a new ErrorCode without a class entry is a tsc error, which is R1's "must not compile". Plain concatenation only - tests/0018 pins "no regex in contracts".
- KTD2. One Read-tool predicate and one message builder. An exported Read-tool predicate beside RANGE_READ_TOOLS in src/core/contracts/constants.ts (RANGE_READ_TOOLS membership; directional name `isReadTool`) decides the OUTPUT_CAP population in exactly one place: the PreToolUse Read deny in src/core/policy/decide.ts and the whole-document rung (KTD3) both call it, so deny coverage and whole-document capping can never drift apart. OUTSIDE_ROOT names the host Read tool through the same mechanism READ_DENY_MESSAGE uses: an exported message builder beside READ_DENY_MESSAGE in src/core/policy/read-deny.ts that takes the inputs (p, root, the host read tool name, the row prefix), applies `prefixToolNames` to the template before substitution, and returns the full line including the refused marker. The throw/render sites that know the row call it: src/core/tools/execute.ts fileError and the direct OUTSIDE_ROOT return in src/core/tools/index.ts. The generic CtxError catch sites keep plain `toLine()` with no OUTSIDE_ROOT special case; `toLine` itself stays prefix-free (marker + message only, per KTD1). With the planned wording (KTD5 names the host's read tool and no ctx tool) prefixing is a no-op today; it is R4's named mechanism and protects any future wording that names a ctx tool. Where no row is available (src/core/index/walk.ts, ops/uninstall.ts), the read name falls back to a shared default constant ("Read").
- KTD3. Whole-document settings and rung. In src/core/contracts/constants.ts: `WHOLE_DOCUMENT_TOOLS_DEFAULT = ["Read", "view", "Skill"]` with `readWholeDocumentTools(raw)` over env `CTX_WHOLE_DOCUMENT_TOOLS` (comma-separated names, trimmed, empties dropped; unset, blank, or no remaining names falls back to the default), and `WHOLE_DOCUMENT_MAX_BYTES` default 65536 with `readWholeDocumentCap(raw)` over env `CTX_WHOLE_DOCUMENT_MAX_BYTES` (positive safe integer, else default) - both mirroring `readReplaceTrigger`, computed once at module load; R6's read-once semantics are unchanged. In src/core/hooks/dispatch.ts postReplace, the SKILL_LOAD_TOOLS line is replaced by the whole-document rung at the same ladder position, so the full order stays: trigger check, boundedRead, ompRangedRead, ownRead, whole-document rung, `result.keep`, replace-channel check. The rung allows a tool whose `canonicalName` or `name` is in the list when `Buffer.byteLength(text, "utf8")` is at or below its cap - OUTPUT_CAP for the tools the shared Read predicate (KTD2) matches, else WHOLE_DOCUMENT_MAX_BYTES. postReplace takes the tool list and cap as optional parameters defaulting to the module-load values, so tests inject them directly; no test needs env manipulation or cache-busted imports to reach the dispatch path. SKILL_LOAD_TOOLS is deleted (single caller; the unconditional skill pass-through is subsumed, so a Skill load over 64 KiB is now cut, which R7's scenarios pin). Measurement is UTF-8 bytes over the whole result text, the unit the Read deny uses; host-reported result.bytes is not the measure.
- KTD4. Cut label with reserved width. `CUT_LABEL(kept, total)` built beside the other hook-text builders in constants.ts, returning one line: `context-mode: cut, kept <kept> of <total> bytes; ranked excerpts, not a contiguous range.` (exact string under review with this plan; plain digits, matching the READ_DENY `{size}-byte` style). kept, total, and every budget are UTF-8 bytes (`Buffer.byteLength(..., "utf8")`). In postReplace: budget0 = replaceBudget(handleLine, moreLine); reserved = the UTF-8 width of the worst-case label `CUT_LABEL(total, total)` - kept is at most total, so String(total).length digits bound it - plus the newline that joins the label to the body; excerpt budget = max(0, budget0 - reserved); the shape-digest budget = max(0, SHAPE_RETURN_BYTES - reserved), the same reservation. A budget of 0 means the body is empty. `replaceOutput(label, body, handleLine)` emits the label as the first line: `label + "\n" + body + "\n" + handleLine`; an empty body gives `label + "\n" + handleLine` - the zero-budget cut is label plus pointer. The rendered label `CUT_LABEL(kept, total)` is never wider than the reserved worst case, so the reply keeps today's ceiling: label + newline + body + newline + handle line never exceeds REPLACE_RETURN_BYTES plus the more-line width, digest + label + newline never exceeds SHAPE_RETURN_BYTES, and the pointer lines keep their existing placement after the budget.
- KTD5. OUTSIDE_ROOT template and R3 audit. New ERROR_TEXT entry (exact string under review): `Path <p> is outside this session's project directory <root>. Fix: <read> <p> in parts with offset and limit when it is over 16,384 bytes, or start a session in <root> to run code against it.` A `<read>` var carries the host's Read tool name, supplied at the throw/render sites from the adapter row's native read tool (the same row knowledge READ_DENY_MESSAGE's callers use; the KTD2 builder applies prefixToolNames to the template before substitution, then fills `<p>`, `<root>`, `<read>`). The 16,384 literal mirrors the NODE_TOO_OLD precedent (0018 already asserts that text matches NODE_MIN); a new assertion pins it to OUTPUT_CAP. No "sed", no shell. Audit of all 21 static entries against R3: no fault entry contains "refused" or "refuses"; every invalid-call entry (UNKNOWN_FIELD, INVALID_ARGS, ONE_OF_INPUT, TIMEOUT) keeps its "Fix:" clause naming the corrected form; FETCH_FAILED's `<code>` passes system codes through verbatim; OUTSIDE_ROOT is the only entry that misses (it names no working route), and it rewords under R4.
- KTD6. Version bump. `2.2.2` to `2.2.2-sf.3` in the six tracked manifests that carry it: package.json, gemini-extension.json, qwen-extension.json, .claude-plugin/plugin.json, .claude-plugin/marketplace.json (both version fields), .codex-plugin/plugin.json. package-lock.json is not tracked in this repository (gitignored, absent), so it is not part of the change. tests/0013-release-main pins manifest versions against its own seeded scratch repository and tags, so remote tag state cannot affect the result. The committed generated tree under plugins/claude-code/ is not hand-edited: scripts/release/commit-main.mjs lists it as release-generated, and no test pins it to package.json.

### Assumptions

Un-validated bets; correct cheaply at review.

- The whole-document list matches tool names exactly (canonicalName or name); no pattern or suffix matching.
- "view" (the VS Code read canonical name beside "Read") belongs in the default list because the Read deny covers both; R6's "the host's Read tool" reads as that pair plus Skill.
- Tests inject the whole-document list and cap through postReplace's optional parameters; the pure setting readers keep their own direct tests. No subprocess and no real clock anywhere.
- Existing exact-string pins that the markers or the OUTSIDE_ROOT reword break are updated in place to the new truthful text (known list in U1/U2); anything else discovered failing is updated the same way. Assertions are strengthened, never loosened.
- docs/architecture/modules/01-contracts.md (constant table) and docs/architecture/DEVIATIONS.md get rows keeping the docs in sync with the new constants and decisions (D-ERRCLASS-1, D-OUTSIDE-ROUTE-1, D-WHOLEDOC-1, D-CUTLABEL-1), per the repo's decision-ID convention.

### High-Level Technical Design

```mermaid
flowchart TB
  A[tool result reaches postReplace] --> C{at or below REPLACE_TRIGGER_BYTES?}
  C -->|yes| ALLOW
  C -->|no| D{ranged read or own file?}
  D -->|yes| ALLOW
  D -->|no| B{whole-document tool at or below its cap?}
  B -->|yes| ALLOW
  B -->|no| E{keep flag, or row has no replace channel?}
  E -->|yes| ALLOW
  E -->|no| F[index chunks; build handle line and pointer]
  F --> G[reserve cut-label width plus its joining newline from the budget]
  G --> H[select excerpts or shape digest]
  H --> I[replace: label first line, excerpts, pointer]
```

The error path is separate: any CtxError reply renders through `toLine` as marker + `[CODE]: ` + the existing one-line message (KTD1); OUTSIDE_ROOT additionally carries the KTD5 wording through the KTD2 builder. The whole-document rung replaces the old unconditional Skill check at the same ladder position shown above, so non-replace rows and subagent routing are untouched.

---

## Implementation Units

### U1. Error classes and markers

- **Goal:** Every error code has exactly one class; every rendered error line leads with the class marker and code (R1, R2).
- **Requirements:** R1, R2.
- **Dependencies:** none.
- **Files:** src/core/contracts/errors.ts; tests/0018-contracts.test.mjs.
- **Approach:**
  1. Add the class Record and the marker map beside ERROR_TEXT (KTD1); one entry per existing code - refused: OUTSIDE_ROOT, SSRF; invalid: UNKNOWN_FIELD, INVALID_ARGS, ONE_OF_INPUT, TIMEOUT; fault: the remaining 15.
  2. Render the marker in `toLine` (KTD1); existing callers stay default - `toLine` gains no prefix parameter.
  3. Update tests/0018: the "CtxError carries code, vars and the one-line message" test now asserts the marker form; the CONFIG_PARSE_FAILED toLine assertion (line 422 area) gains its marker; keep the "every formatted error is one line with '. Fix: '" loop unchanged (markers do not break it).
- **Test scenarios:**
  - Table-driven: for every key of ERROR_TEXT, ERROR_CLASS has exactly that key with exactly one of the three classes; the code lists per class match R1 (refused: OUTSIDE_ROOT, SSRF; invalid: UNKNOWN_FIELD, INVALID_ARGS, ONE_OF_INPUT, TIMEOUT).
  - The three markers are pairwise distinct strings: `Refused [`, `Invalid call [`, `context-mode fault [`.
  - `new CtxError("OUTSIDE_ROOT", vars).toLine()` starts `Refused [OUTSIDE_ROOT]: ` and keeps the existing message after it; the same shape for TIMEOUT (invalid) and DB_CORRUPT (fault).
  - The message after the marker equals the pre-change one-line message for every code; no other character of the rendered line changes.
  - R3 guard test over formatError output with the sample vars: for every fault code, `formatError(code, VARS[code])` contains neither "refused" nor "refuses"; every invalid-call code's formatted line contains ". Fix: ".
- **Verification:** `npm run typecheck` (this is R1's compile gate - a code added without a class must fail here) and `node --test tests/0018-contracts.test.mjs`.

### U2. OUTSIDE_ROOT wording, R3 audit outcome, naming builder

- **Goal:** The one error whose guidance dead-ends names the root and a working route through the host's Read tool; the naming mechanism is live where OUTSIDE_ROOT renders (R3, R4).
- **Requirements:** R3, R4.
- **Dependencies:** U1 (marker rendering exists; assertions compose with it).
- **Files:** src/core/contracts/errors.ts (template only); src/core/policy/read-deny.ts (the KTD2 message builder); src/core/tools/execute.ts; src/core/tools/index.ts; tests/0018-contracts.test.mjs; tests/prd8-index-search.test.mjs; tests/prd9-sandbox.test.mjs; tests/0016-subagent.test.mjs.
- **Approach:**
  1. Replace the OUTSIDE_ROOT entry with the KTD5 template (vars `<p>`, `<root>`, `<read>`; tests/0018's VARS.OUTSIDE_ROOT gains the read sample var) and add the KTD2 message builder beside READ_DENY_MESSAGE.
  2. Point fileError (execute.ts) and the direct OUTSIDE_ROOT return in index.ts at the builder, passing the host read name and the row prefix; the generic CtxError catch sites keep plain `toLine()` - no OUTSIDE_ROOT special case there.
  3. Update the known pins: tests/0018 EXPECTED.OUTSIDE_ROOT (formatError pin, line ~121), tests/prd9-sandbox.test.mjs line ~220 (`/outside the project/` on the ctx_execute reply), tests/prd8-index-search.test.mjs line ~3230 (same phrase on the ctx_index reply), and the marker-affected pins: prd8 line ~3310 (exact FETCH_FAILED 403 line gains the fault marker), prd8 line ~3027 (the isError-derived regex learns the marker forms), tests/0009-compaction-memory.test.mjs lines ~1314-1317 (startsWith gains `Invalid call [INVALID_ARGS]: `), prd9 line ~349 (startsWith gains `Invalid call [TIMEOUT]: `), tests/0016-subagent.test.mjs (run-wrapper TIMEOUT and error lines gain their markers).
- **Test scenarios:**
  - The KTD2 builder with a non-empty host prefix (for example `mcp__context-mode__`) returns the full line: refused marker, the root value, the host read tool name, "offset and limit", "16,384", and no standalone word "sed" (word-boundary check, so prose like "used" cannot false-fail).
  - The template has no shell command: no "sed", no backtick, no "$(" in the rendered line.
  - FETCH_FAILED with code "ECONNREFUSED" renders the fault marker followed by `Fetch failed: ECONNREFUSED.` - the system code passes through verbatim.
  - The real ctx_execute OUTSIDE_ROOT surface (prd9's temp-project scenario) returns the new wording with the marker; the containment behavior itself is unchanged (same inputs, same refusal, new text only).
- **Verification:** `node --test tests/0018-contracts.test.mjs tests/prd9-sandbox.test.mjs tests/prd8-index-search.test.mjs tests/0009-compaction-memory.test.mjs tests/0016-subagent.test.mjs` and `npm run typecheck`.

### U3. Whole-document pass

- **Goal:** Named whole-document tools return results whole up to their cap; the setting is real, documented, and read once (R6, R7).
- **Requirements:** R6, R7.
- **Dependencies:** none (independent of U1/U2; lands before U4 so the ladder is settled).
- **Files:** src/core/contracts/constants.ts; src/core/hooks/dispatch.ts; tests/prd10-hooks-runtime.test.mjs; tests/0018-contracts.test.mjs (constant pins, if the `want` table asserts the new defaults); docs/tools.md and docs/architecture/modules/01-contracts.md land with U5.
- **Approach:**
  1. Add the two settings, their readers, the shared Read predicate (KTD2), and the defaults to constants.ts; delete SKILL_LOAD_TOOLS.
  2. Swap the dispatch ladder line for the whole-document rung at the same position (KTD3); postReplace gains the optional list/cap parameters.
  3. Tests inject the tool list and cap through postReplace's optional parameters (KTD3); the pure readers get direct tests for the env parsing rules.
- **Test scenarios:**
  - Read result of 7,500 bytes (whole-file, no range keys) passes whole even though it is over REPLACE_TRIGGER_BYTES (cap OUTPUT_CAP).
  - Ranged Read (offset/limit set) of 12,000 bytes still passes whole via the existing boundedRead rung - unchanged behavior, pinned so the new rung cannot shadow it.
  - Read of 20,000 bytes is cut: decision is replace, and (with U4) the first line is the cut label.
  - Skill at 8,000 bytes and 40,000 bytes passes whole (default cap 65,536); Skill at 70,000 bytes is cut - the old unconditional pass-through is gone.
  - With the injected tool list naming an MCP tool, that tool's 8,000-byte result passes whole; with the default list (tool unnamed), the same 8,000-byte result is cut.
  - `readWholeDocumentTools` / `readWholeDocumentCap`: unset and blank fall back to defaults; a non-positive or non-integer cap falls back to 65,536; a list with only empty items falls back to the default; a valid list is trimmed and order-preserved.
  - A 16,380-byte result of two-byte characters (8,190 code points) passes whole - UTF-8 bytes, not code units; its 8,193-code-point companion (16,386 bytes) is cut.
- **Verification:** `node --test tests/prd10-hooks-runtime.test.mjs tests/0018-contracts.test.mjs` and `npm run typecheck`.

### U4. Cut label

- **Goal:** Every replaced result states the cut, the kept and total bytes, and the excerpt nature; the reply bound is preserved (R5).
- **Requirements:** R5.
- **Dependencies:** U3 (same postReplace function; lands after the ladder settles).
- **Files:** src/core/contracts/constants.ts (CUT_LABEL builder); src/core/hooks/dispatch.ts (postReplace budgets, replaceOutput signature); tests/prd10-hooks-runtime.test.mjs.
- **Approach:**
  1. Add CUT_LABEL beside the other handle-line builders (KTD4).
  2. Reserve the worst-case label width plus its joining newline before selection; shrink the digest budget the same way; render the real label after selection (KTD4).
  3. Extend replaceOutput to take the label; update its two existing pin tests (prd10 lines ~997-1015) to the three-argument form and the label-first shape.
- **Test scenarios:**
  - A cut Read of 20,000 bytes returns a first line naming the cut, the exact kept UTF-8 byte count of the selected body, and the total 20,000; the wording contains "ranked excerpts" and "not a contiguous range".
  - Boundary test over varied budget0 and total values: the UTF-8 byte length of the whole reply (label + newline + body + newline + handle line) never exceeds REPLACE_RETURN_BYTES plus the more-line width, and digest + label + newline never exceeds SHAPE_RETURN_BYTES.
  - Multi-byte cut: a cut body of two-byte characters reports kept and total in UTF-8 bytes (not code units), and the byte-length ceiling above still holds.
  - Zero-budget cut: when the reserved width meets or exceeds budget0 the body is empty, and the output is exactly the label plus the pointer (handle line and any twin lines) - no body, no leading blank line.
  - A whole-document pass (U3 ALLOW) carries no label - the label exists only on cut results.
- **Verification:** `node --test tests/prd10-hooks-runtime.test.mjs` and `npm run typecheck`.

### U5. Docs and version

- **Goal:** The settings are documented where R6 names; the law tables and decision rows match the code; the version reads 2.2.2-sf.3 everywhere it is pinned (R6 docs half, R8).
- **Requirements:** R6 (documentation), R8.
- **Dependencies:** U1-U4 (documents their final names and values).
- **Files:** docs/tools.md; docs/architecture/modules/01-contracts.md; docs/architecture/DEVIATIONS.md; package.json; gemini-extension.json; qwen-extension.json; .claude-plugin/plugin.json; .claude-plugin/marketplace.json; .codex-plugin/plugin.json.
- **Approach:**
  1. The new settings are documented in docs/tools.md directly beside CTX_REPLACE_TRIGGER_BYTES: docs/tools.md carries no settings block today (the trigger is documented in docs/install/claude-code.md and docs/architecture/modules/01-contracts.md), so the new Settings block opens with the CTX_REPLACE_TRIGGER_BYTES row and places CTX_WHOLE_DOCUMENT_TOOLS and CTX_WHOLE_DOCUMENT_MAX_BYTES immediately beside it - one row each with default, accepted values, and effect. Prose and the existing table style only; no `js` fences (tests/0014 pins docs/tools.md to tool-call examples, not scripts).
  2. Sync the docs/architecture/modules/01-contracts.md constant table (new constants, SKILL_LOAD_TOOLS row removed) and add the DEVIATIONS rows (Assumptions names the IDs).
  3. Bump the six tracked manifests (KTD6); the generated plugins/claude-code tree is left for the release run.
- **Test scenarios:**
  - Test expectation: none - documentation and manifest values; tests/0013-release-main and tests/0014-repo-hygiene are the proof surfaces, run in the Verification Contract.
- **Verification:** `node --test tests/0013-release-main.test.mjs tests/0014-repo-hygiene.test.mjs`.

---

## Verification Contract

| What | Command | Proves |
|---|---|---|
| R1 compile gate | `npm run typecheck` | a code without a class cannot build; the whole tree still typechecks |
| Contracts area | `node --test tests/0018-contracts.test.mjs` | class table, markers, R3 guard, OUTSIDE_ROOT wording |
| Replace path | `node --test tests/prd10-hooks-runtime.test.mjs` | whole-document rung, cut label, budgets, replaceOutput shape |
| Marker/wording pins | `node --test tests/prd9-sandbox.test.mjs`, `node --test tests/prd8-index-search.test.mjs`, `node --test tests/0009-compaction-memory.test.mjs`, `node --test tests/0016-subagent.test.mjs` | the surfaces whose exact strings change; 0016 covers the run-wrapper TIMEOUT line |
| Docs and version pins | `node --test tests/0014-repo-hygiene.test.mjs`, `node --test tests/0013-release-main.test.mjs` | docs/tools.md shape rules, manifest version consistency |

e2e and the full gate stay off-host (ADR-0003, TEST-LAYOUT, local-scope rule): the e2e golden cases that capture replace output are expected to need a follow-up on CI, listed under Risks. Run one command at a time, scoped to the unit just touched.

---

## Definition of Done

- Every requirement R1-R8 maps to at least one named scenario above, and every scenario's unit lists the file that carries it.
- `npm run typecheck` passes; each touched test file passes when run alone, in unit order.
- No dead code: SKILL_LOAD_TOOLS is gone, no unused exports or constants remain; the contracts file list test (exactly five files) still holds.
- Assertions that pinned old wording are strengthened to the new truthful text, never loosened or deleted.
- Docs and DEVIATIONS rows match the shipped constants and behaviors; the six tracked manifests read 2.2.2-sf.3 and tests/0013 passes.
- Committed files carry no private names - no local paths outside the repository, no host names, no tracker or run identifiers, no people - and the new tests use no subprocess and no real clock.
- The plan's own file is committed alone on the working branch before implementation starts; the PR contains the implementation commits after it.

---

## Risks and Dependencies

- Marker blast radius: the markers change every error surface on all eleven host rows, and the committed plugin bundles under plugins/claude-code/ still carry the old strings until the next release run regenerates them (repo practice: release-generated, not hand-edited). CI e2e cases that capture replace or error text may need a follow-up there; the local scoped runs above are the pre-merge proof.
- Skill behavior change: a Skill load over 64 KiB is now cut where it was always whole (R7's cap). The scenarios pin it; if a host routinely loads skills larger than the cap, the documented env override raises it - that is the setting's purpose.
- returned_bytes statistics shift for Read-sized outputs that now pass whole; the stats rows already record per-decision returned bytes, and no schema changes.

---

## Open Questions

None blocking. The two exact strings (cut label, OUTSIDE_ROOT template) are the reviewable choices; they are quoted in KTD4 and KTD5 for this review, and the R2 marker strings come from the approach verbatim.
