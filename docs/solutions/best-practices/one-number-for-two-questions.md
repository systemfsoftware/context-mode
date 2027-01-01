---
title: One number for two questions
date: 2027-01-01
category: best-practices
module: blood/hook
problem_type: best_practice
component: hooks
severity: medium
applies_when:
  - Changing a size limit, a timeout or a threshold that an early return tests
tags: [threshold, recall, compaction, benchmark]
---

# One number for two questions

## Context

The hook left early when a result was small: no shortening, and no save either. One size answered both questions, and nothing said so. The size was raised so that the agent would see more, which was right for the first question. Results between the old size and the new one were then no longer saved. They were on the screen, so nobody missed them until a summary removed them.

The tests of the change looked at what the agent saw at once, and that was better. The benchmark has a case that asks after a summary, but it had not run for days because it still started a deleted program.

## Guidance

- Before you change a limit, read everything below the return it guards. Each step there is skipped for one more range of sizes.
- When two steps need different limits, give them two names. `PC_SAVE_TRIGGER_BYTES` says what is saved, `PC_REPLACE_TRIGGER_BYTES` says what is shortened.
- Ask what the agent can still find after a summary, not only what it sees now. `GP6/shown-whole-is-saved` asks that.
- A benchmark that ends in errors is a red check, not noise. Repair it before you judge a change by the numbers that are left.

## Why This Matters

The loss shows much later than the change, in another part of the session, and looks like a forgetful agent.

## When to Apply

- In the same change that moves a limit.
