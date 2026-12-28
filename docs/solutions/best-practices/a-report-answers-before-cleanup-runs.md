---
title: A report answers before retention cleanup runs
date: 2026-12-28
category: best-practices
module: blood/hook
problem_type: logic_error
component: tooling
severity: medium
applies_when:
  - A tool reads the project store and retention cleanup also runs on the first call
  - Porting a store-reading tool or its server dispatch order
  - Comparing a new server's first reply with the old server's on an aged store
retire_when: No tool handler written in TypeScript is left on main.
tags: [store, cleanup, retention, ordering, blood, port]
---

# A report answers before retention cleanup runs

## The wrong assumption

When the native server took over store opening, it ran retention cleanup at the start of the first call, before the tool ran. That seemed equivalent: cleanup is housekeeping, and the old server also cleaned each project store once. It was not equivalent. The old server read the store first and cleaned after the tool answered.

On an aged store, the first report answered after cleanup had already deleted the rows it was meant to show, so it reported no sources where the old server reported the sources and then deleted them. No row was lost by the new order; the answer described a store that no longer existed.

## How to spot it

Ask where cleanup sits relative to a tool that only reads: a report, a search, a state read. If cleanup runs before it, the first call on an aged store answers about rows that disappeared before the tool saw them. Cleanup at open is invisible on a new store and on tools that write, which is why an ordinary port comparison of stored rows after the call misses it.

## What would have caught it

Compare the old and new server's first reply on a store left with aged rows, then check what remains stored after the call. Both sides should show the old rows first and delete them after. A reply that says "no data" where the old one counted rows is this order fault, not a missing feature.

## Guidance

A tool that answers from the store reads before retention cleanup. Run cleanup once per open store after its reply; a cleanup failure leaves the store unsettled, changes no answer, and is retried on the next call. Write tools can still be served after cleanup.

## When to Apply

- Adding a tool or hook that reads the project store.
- Changing when server startup or first call runs retention cleanup.
