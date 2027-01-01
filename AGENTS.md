@repos/constitution/WORKING.md

# Working in this repository

context-mode is a set of `ctx_*` tools and hooks for coding agents. The code is moving from TypeScript (`src/`) to one native binary written in Blood (`blood/hook/src/`, with the shell reader in `blood/shell/`). A surface that has moved lives only in Blood; its TypeScript is deleted in the same change.

## Commands

- Packages: `nix develop -c pnpm install --frozen-lockfile`. Versions live in `pnpm-lock.yaml`.
- Build: `nix develop -c pnpm turbo run build:release`. An unchanged build comes from the local cache. The binary is `release-out/hook`.
- Types: `nix develop -c pnpm turbo run typecheck`.
- One test file: `node --test tests/<file>.test.mjs`. End-to-end: `node e2e/cases/run.mjs --milestone M7`. Run both inside `nix develop`, after a build.
- Blood tests: `cd blood && blood test -k <name>`, inside `nix develop`.

A full run creates thousands of small stores and writes hundreds of megabytes. Point `TMPDIR` at a folder in memory that exists before `nix develop` starts, and delete it afterwards. Set `GIT_CONFIG_GLOBAL=/dev/null` and unset `GIT_AUTHOR_*` and `GIT_COMMITTER_*`, or a release test fails on your own git identity. `GP5/recall-at-5-timeline` needs `TMPDIR` on disk: in memory two rows can get the same millisecond.

## Where things are written down

- `docs/architecture/adr/`: decisions. `docs/architecture/modules/DEVIATIONS.md`: where the code departs from the design, one row per case, named by its `D-…` id in code comments.
- `docs/architecture/TEST-LAYOUT.md`: which test file owns which area. A fix adds its test there, not in a new file.
- `docs/solutions/`: documented solutions to past problems, organized by category with YAML frontmatter (`module`, `tags`, `problem_type`). Relevant when implementing or debugging in a documented area.
- `CODING_STANDARDS.md`: the rules code here follows. Read it before you write or review code, and update it when a change establishes or retires a rule.
- `REVIEW.md`: how review works here. Read it before you review code, and update it when a review decision changes the policy.
- `repos/constitution/`: the rules every repository of the organization shares, vendored with `git subtree` and never edited here. Read its `CODING_STANDARDS.md` and `REVIEW.md` when you plan, write, review or propose a test, and its `GRADERS.md` when you build or change a check.

`build/check-removed.mjs` lists every path the repository may track, and CI fails on any other. The repository is public: plans, run notes and private names stay out of it.

## Compounding

After a solved, verified problem, automatically invoke the `ce-compound` skill with `mode:non-interactive` at the completion checkpoint when the work corrected a wrong belief about how something behaves: an approach that failed, a review finding that exposed a real defect, or an assumption, document, or first diagnosis that turned out wrong. A naming, style, or preference change does not count. Work that went as first planned does not need it. Do not judge whether the lesson deserves a document: `ce-compound` decides whether it qualifies and what holds it (a test, a lint rule, a coding standard, or a learning), and writes nothing when nothing qualifies. Capture at the checkpoint so what it writes can ship in the PR that produced it, and only where the repository treats captured learnings as tracked, committed knowledge.
