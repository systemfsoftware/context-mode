---
title: A prompt is not always the person's words
date: 2026-12-31
category: best-practices
module: blood/hook
problem_type: best_practice
component: hooks
severity: high
applies_when:
  - Reading the prompt field of a host's hook event
  - Cut results or recall show lines that have nothing to do with the request
tags: [prompt, wrapper, recall, compaction, fixtures]
---

# A prompt is not always the person's words

## Context

The prompt field of a hook event was treated as what the person asked. Three things read it: the state after compaction, the recall search, and the choice of lines shown from a cut result.

Some programs start a host agent and send it every message with their own rules in front. There the field holds the program's text with a short request at the end. In one long session the rules were about ninety times the size of the requests. The state named a rule as the current task, recall searched for the rules, and cut results showed lines that shared a word with them, often a single brace.

Nothing failed. Each part did its work on the wrong text. Every prompt in the tests was one bare sentence, so no test could see it.

## Guidance

- Take the person's words in one place, `sp_person_words` in `blood/hook/src/session_prompt.blood`, before the prompt is saved or searched. Do not clean it again in each reader.
- Unwrap only a prompt that opens with a bracketed block and holds the exact request header. A person may paste that header.
- When a new wrapper appears, add its header there and a case with its real shape to `GP6/wrapped-prompt`.
- When cut results look random, read the saved prompt row first. The ranking can be right about the wrong question.

## Why This Matters

The fault looks like bad ranking. Tuning the ranking would have hidden it on the test prompts and changed nothing for a wrapped agent.

## When to Apply

- When a hook starts to use the prompt for something new.
- When an agent runs inside another program.
