---
title: A path is judged by the file the system opens
date: 2026-12-31
category: best-practices
module: blood/hook
problem_type: best_practice
component: tooling
severity: medium
applies_when:
  - Deciding whether a path is inside a folder that gets different treatment
  - Resolving a path that came from a tool call
  - Adding a test tag or a filter that chooses which cases CI runs
tags: [path, symlink, parent-step, own-file, ci-filter, wrong-assumption]
---

# A path is judged by the file the system opens

## Context

The hooks let an agent read its own skill files whole and cut every other large file. Skill folders are often links to a folder elsewhere, so the rule looked up the real path. It still judged the wrong file for a path such as `~/.claude/skills/<link>/../outside.md`.

The wrong belief was that making a path absolute changes only how it is written. `resolve_path` folds `<link>/..` as text and leaves `~/.claude/skills/outside.md`. The system follows the link first and then steps up from its target, so it opens a file beside the target. The real path was looked up after the fold, when the link was already gone.

Two things hid it:

- The folded path need not exist. The check after a call still got an answer inside the folder for a missing path, so it said yes to a file that was not there.
- A test for exactly this case was red. The CI filter ran only cases tagged with a milestone, and this one was tagged as a reported bug. CI stayed silent about it.

## Guidance

- Fold a path as text only when it has no `..` step. With one, walk it a step at a time through the links, as `walked_path` in `blood/hook/src/paths.blood` does.
- A path that names nothing is not inside anything. Answer no.
- Keep one function for the rule. The check before a call and the check after it each had a copy. Both folded the path, and they disagreed about a missing file.
- A filter that chooses tests must say what it leaves out. Run a new tag's cases once through the same command CI uses, and look for their names in the output.

## Why This Matters

A wrong yes here sends a large file into the conversation without the size limit. In a rule that guards access, the same fold would let a path out of its folder.

## When to Apply

- Any time code asks "is this path under that folder?" about a path it did not build itself.
- When a test is red on a developer's machine and green in CI. Check first that CI ran it.

## Examples

With `skills/x` linked to `dotfiles/x`:

| Path as written | Folded as text | File the system opens |
|---|---|---|
| `skills/x/../outside.md` | `skills/outside.md` | `dotfiles/outside.md` |
| `skills/x/a.md/../a.md` | `skills/x/a.md` | none, because `a.md` is not a folder |

A good test puts a decoy file at the folded path. Without one, a rule that refuses missing files passes while it still folds. `GP3/own-file-symlinked-skill` has that decoy.
