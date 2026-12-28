---
title: Shutdown must not recreate a removed config folder
date: 2026-12-28
category: best-practices
module: blood/hook
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - Cleaning up owner files or stop markers when a server exits
  - Resolving a config folder during shutdown
  - Comparing the native server's shutdown with the old Node server's
retire_when: Shutdown no longer resolves configuration paths from the environment.
tags: [shutdown, server, config-dir, wrong-assumption, blood]
---

# Shutdown must not recreate a removed config folder

## Context

Shutdown cleanup wrote owner pid files and removed stop markers by resolving the config folder again from the environment. The resolver created the folder when it was missing, so stopping a server after the session deleted its home put the removed folder back. The old Node server did the same thing, which is why no test saw it.

## Guidance

Shutdown is cleanup, not setup. Derive the config folder from something already open: the path of the store the server holds (`<configDir>/projects/<key>/context.db`), or a resolver that only accepts an existing directory. Never call a helper that creates directories on the stop path.

Look at every write a shutdown path makes: removing an owner file, deleting a stop marker, removing a pid file. Each of them needs a directory, and a missing directory is the correct state when the session already deleted it.

## Why This Matters

A process that is exiting must leave the disk as it found it. Recreating a deleted directory leaves owner files and stop markers behind a dead server, and turns a clean uninstall or session teardown into a persistent leftover.

## What catches it

Start each server, delete its home/config folder, stop the server, and assert the folder is still gone. Run that case for both the native server and the Node server while both exist.

## Related

- The native server uses `hook_config_dir_existing`; the Node server derives the folder from `db.path`.
