---
title: A removed entry file lives on in the tests
date: 2026-12-31
category: best-practices
module: tests
problem_type: best_practice
component: testing_framework
severity: medium
applies_when:
  - Deleting or renaming a program that an agent or a test starts by path
  - A test that starts a real agent says the hook had no effect
tags: [removed-file, fire-tests, hook, silent-failure, ci]
---

# A removed entry file lives on in the tests

## Context

The Node hook was deleted when the native one replaced it. The tests that start a real Codex or Copilot still gave those agents `src/entries/hook.ts` as the hook command. They failed with "the output was not blocked", which reads like a fault in the hook's decision.

The decision was right. Codex treats a hook that cannot start as no hook, runs the tool and says nothing about it. Sending the same event straight to the native hook showed the refusal at once.

These tests are skipped on a machine without the agent, so the person who deletes the file sees them pass or skip.

## Guidance

- After you delete a program, search the whole tree for its path, tests included: `git grep -n "src/entries/hook"`.
- When a real agent ignores the hook, first ask whether the hook ran. Send the hook the same event by hand before you read its rules.
- A test that starts an agent runs the built program, `release-out/hook`. It never runs a source file.

## Why This Matters

An agent without its hook looks healthy. The only sign is that nothing is blocked, and a wrong guess about the cause costs more time than the fix.

## When to Apply

- In the same change that removes or moves a program.
- When a test of a real agent starts to fail and the hook's own tests are green.
