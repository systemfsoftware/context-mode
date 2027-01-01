# Review policy

@repos/constitution/CODING_STANDARDS.md
@repos/constitution/REVIEW.md
@CODING_STANDARDS.md

This file holds how review works in this repository. Where it and the shared rules disagree, this file decides.

## What blocks a merge

Findings that blocked here put text into the wrong project's store, dropped or stalled a call, let a tool run without its permission, stopped the binary from starting on a supported system, or left a test that passes on the wrong value. A finding of that weight is P0 or P1. Everything else is P2 or lower and does not block.

## Evidence a finding needs

- A blocking finding names the input or the order of events that triggers it, and the line that goes wrong.
- When the finding depends on a function the diff only calls, read that function on the pull request's head first. Findings that skipped this step were wrong about leaked statements and clashing ids. (#19, #22)

## What not to flag

- A port of a TypeScript surface to Blood is not faulted for behaviour the replaced code also has. The old behaviour is the requirement; changing it is a separate change. (#17, #18) A fault that loses data or fails calls is the exception, and is fixed in both. (#13)
