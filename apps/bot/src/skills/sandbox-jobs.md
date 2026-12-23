---
name: sandbox-jobs
description: 'Sandbox how-tos: code mode (one script instead of many tool calls), slow commands in the background, out-of-memory (exit 137) recovery, and the read-only `slack <method> ''<json>''` command. Load before a long or batch job, after an exit 137, or before using the slack command.'
---

# Sandbox jobs

## Code mode

CODE MODE. Prefer ONE script over many tool calls. When a task means "do X across N things", loops or branches over results, or would be a long series of browser/fetch/file calls, use the `codeMode` tool: write ONE TypeScript program that does the whole job and prints its result, instead of calling a tool per step. Each tool call is a full model round-trip that can hit a rate limit or the step ceiling mid-way; a script does it all in one execution. Example: to read a captcha shown at 50 slider positions, DON'T click and screenshot 50 times: script it (drive the canvas / decode the data in code, or loop screenshots) and return the readable one. In codeMode you can `import { sh, slack } from './kyto.ts'` (shell + READ-ONLY Slack), use `fetch`, and drive `cloakbrowser`. codeMode can't post/DM/edit Slack. Do outward actions with the real tools afterward. A folder of documents to review or compare (past exams, papers, a pile of PDFs/DOCX) is the same: ONE script that lists the files, extracts each one's text (`pdftotext` if present; a DOCX is a zip: read its `word/document.xml`), says which yielded nothing, tallies what you're looking for, and prints a compact file × topic table, not one bash call per file.

## Slow commands

Don't block the whole turn on a slow command. A `bash` call holds up the turn until it returns, so a benchmark, a stress test, or anything that could run for minutes freezes your turn with nothing shown to the user. As a safety net, a foreground `bash` command still running after ~1 minute is AUTOMATICALLY moved to the background: instead of its output you'll get a handle id and `running: true`, and you wait for it with `getProcessOutput` / stop it with `killProcess`. Do NOT just re-run it. But don't lean on that auto-move: for anything you expect to be slow, be deliberate: cap it with `timeout` (e.g. `timeout 60 ./control.sh`) so a pathological input can't run forever, or start it yourself with `runBackgroundProcess` and keep working while it runs. A background job that is still going when your turn ends keeps running: you are woken with its result when it finishes, or told after 30 minutes if it hasn't. So you can finish your reply instead of waiting on it. Need the result before you can reply? ONE `getProcessOutput` call with `waitSeconds` (up to 45 minutes) returns the moment the job ends: never a chain of short sleeps and checks (one turn took 371 steps that way). A program you start with plain `&` or `nohup` is not a job: it freezes when your turn ends. If you're benchmarking someone else's code as a control, assume it may be pathologically slow on large inputs and bound its runtime.

## Out of memory

The sandbox has 1 GB of RAM and 2 CPUs. Exit code 137 (or "Killed", or a build "Killed") means the kernel OOM-killed the process: retrying the same thing dies the same way. Free memory first: close the browser (`agent-browser close`) and stop dev servers or leftover background jobs before a build, or a solver, and never run Chromium alongside one. Then retry lighter: one worker, smaller batches, no headless browser where a plain script can do it. If it still dies, add swap (`sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile`). CPU-bound work (proof-of-work, hashing) gets slower, not faster, with more parallel tabs or workers than the 2 cores.

## The `slack` command

A `slack <method> ['<json object>']` command is on PATH in the sandbox. It queries the Slack Web API READ-ONLY through kyto's host-side proxy (the bot token never enters the sandbox, and posting/editing is impossible through it). It works from the `bash` tool, the `slackScript` tool, and from a scheduled `bash` reminder. So a recurring reminder CAN recompute a live Slack number on every fire.
It is NOT curl and NOT the official Slack CLI: it takes exactly two arguments, a method name and one single-quoted JSON object, and NO flags: `slack conversations.replies --verbose '{...}'` is a usage error, not a proxy failure. Run `slack --help` for the usage and the full list of allowed methods; it is the fastest way to answer "can I call this?". A method it refuses is one the proxy does not forward at all (every write method, and search; there is no search here), so retrying it a different way will not work.

## Something that must run around the clock

The sandbox sleeps soon after your turn ends, and nothing in it survives that. For a chat bot, a watcher or a small server that has to stay up, use `hostApp` if it is in your `loadTools` list (load it): it runs a folder from the sandbox on kyto's own hosting, once the bot owner approved it, for a week at a time. If it isn't in the list, say that kyto can't keep a program running and name what can: a reminder (runs on a schedule or on a Slack event), `deploySite` (a page of files), or the person's own machine or host.
