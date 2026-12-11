---
name: swarm
description: >-
  Orchestrate an AGY-style multi-agent Codex Swarm on a shared message board with
  isolated workspaces (inherit / share worktree / branch clone), @mention worker
  wakeup, task sharding, conversation forking, model hot-switching, and a live
  Web Dashboard. Activate when the user asks to use swarm, parallelize multi-module
  engineering work, run concurrent authors + reviewers, or monitor an active swarm.
---

# Codex Swarm Orchestration Guide

Use the `swarm`, `swarm_board`, `swarm_workspace`, and `swarm_dashboard` MCP tools to coordinate multiple Codex workers on a shared message board.

## 1. When to Use Swarm vs. Single Agent

- **Use Swarm** when the task splits cleanly into >= 2 independent modules/roles (e.g., frontend + backend + tests, sharded refactors across directories, parallel implementation + independent security/code review) where isolated Git worktrees (`share`/`branch`) or peer review on a shared board pay off.
- **Stay Single-Agent** for tiny edits (1-3 files), strictly sequential debugging, or ambiguous requirements that need user clarification first.

## 2. Standard Coordinator Lifecycle

1. **Name & initialize the swarm** (always pass the current project directory in `cwd` on the first call):
   ```
   swarm(action="title", title="Short goal title", cwd="<project-root>")
   ```
   *(Pass `force_new: true` if you want a fresh swarm in a repo that already had an older swarm.)*

2. **Surface the live Web Dashboard to the user immediately**:
   - `swarm(action="title")` / first `swarm(action="add")` automatically launches the local Web Dashboard in the browser and returns `Dashboard: http://127.0.0.1:<port>/?swarm=<id>`.
   - **ALWAYS include that clickable Dashboard URL in your reply to the user** so they can monitor live board messages, worker logs, and worktree diffs (since Codex itself does not render a built-in Swarm sidebar pane).
   - If the user asks to open or view the dashboard at any time, call `swarm_dashboard(open=true)`.

3. **Spawn workers with clear ownership boundaries & DoD**:
   - **Authors editing/building in parallel**: use `workspace: "share"` (Git worktree sharing object store) or `workspace: "branch"` (full isolated Git clone).
   - **Read-only researchers, reviewers, or verifiers**: keep default `workspace: "inherit"` (and optionally `sandbox: "read-only"`).
   - **Sharded batch work**: pass `tasks: ["module-a", "module-b", ...]` (spawns `<name>-1`..`<name>-<k>`) or `n: <count>` for homogeneous copies.
   - **Context inheritance**: pass `fork: "<member>"` (or `fork: "coordinator"`) to fork an existing Codex session instead of starting fresh.
   - **Model selection**: omit `model` to inherit your model unless the user asked for a specific one (check `swarm(action="models")` first).
   - Every `brief` is public on the board and must specify:
     1. Exact file/directory ownership (and what NOT to touch),
     2. Verification / Definition of Done (tests/build commands to run),
     3. That the worker should `@mention` `@coordinator` (or a peer reviewer) via `swarm_board(action="post", ...)` when done or blocked.

4. **Wait efficiently without tight polling**:
   ```
   swarm_board(action="wait", wait_for_all_idle=true, timeout_sec=120)
   ```
   Or wake as soon as any message mentions you:
   ```
   swarm_board(action="wait", mentions_only=true, timeout_sec=90)
   ```

5. **Collaborate & steer via `@mention`s**:
   - Post feedback with `swarm_board(action="post", message="@backend Please handle 409 conflicts too.")`.
   - Mentioning a `waiting` or `stopped` worker automatically wakes it via `codex exec resume` keeping its full conversation!
   - Mentioning a `working` worker queues the message and delivers it automatically right after its current turn finishes.
   - If a worker hits quota or needs a stronger/faster model, wait until it is `waiting` and call `swarm(action="model", name="...", model="...", reason="...")` — never `kill` and `add` just to change models.

6. **Review, integrate, verify, THEN `kill`**:
   - Inspect each isolated worker's output before killing:
     ```
     swarm_workspace(action="diff", name="backend")
     swarm_workspace(action="merge", name="backend", dry_run=true)
     swarm_workspace(action="merge", name="backend", dry_run=false)
     ```
   - Run your final integration tests/build in the main workspace.
   - Only AFTER changes are safely landed and verified, permanently clean up:
     ```
     swarm(action="kill", name="backend")
     ```
   - Remember: `kill` is permanent and deletes `share`/`branch` workspaces immediately.

## 3. Quota & Token Optimization Rules (IMPORTANT)

Parallel workers multiply token spend if left unchecked. Always follow these guardrails:
1. **Pick the lowest sufficient `reasoning_effort`**:
   - Workers default to `reasoning_effort: "medium"` and `compact_token_limit: 160000` (overriding high global defaults like `high` / `900000`).
   - For read-only audits, searching, log parsing, or straightforward sharded tasks, explicitly pass `reasoning_effort: "low"`. Reserve `"high"` only for hard architecture/debugging tasks.
2. **Use `fresh_session: true` across distinct phases**:
   - When Phase 1 has already written its findings to disk (e.g., `work/audit-1.md`) and you assign a new Phase 2 task to the same worker, call `swarm_board(action="post", message="@audit-1 ...", fresh_session=true)` (or spawn a new worker) instead of `resume` — avoiding replaying a 150K+ Phase 1 transcript on every Phase 2 tool call.
3. **Keep concurrency & shard counts lean**:
   - Default `max_concurrency` is `3` (excess workers queue automatically to avoid rate limits and WebSocket disconnects). Use `swarm(action="config", max_concurrency=..., max_output_tokens=...)` to set explicit budget caps on large jobs.
4. **Tell workers to batch shell commands**:
   - In every `brief`, remind workers to combine related file reads/checks into one script rather than dozens of small shell commands, and to keep board posts brief (summary + file paths).
5. **Kill finished workers promptly** once their changes/reports are merged so stray `@all` mentions never accidentally wake them up.

## 4. Worker & Helper Rules

- Workers can call `swarm(action="status"|"models"|"add")`, `swarm_board(...)`, and `swarm_workspace(...)`.
- A worker may `kill` or switch `model` **only** for itself (for `model`) or helper workers it spawned (`spawnedBy === self`).
- Killing a worker does **not** kill its helpers.
- Only `coordinator` may call `swarm(action="title")` or kill arbitrary workers.
