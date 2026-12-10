# Codex Swarm (`codex-swarm`)

An AGY-style multi-agent **Swarm MCP Server + Local Hub + Live Web Dashboard + Native Codex Plugin** for OpenAI Codex CLI.

## Features

- **Full AGY Swarm Parity**:
  - `swarm`: `title`, `status`, `models`, `add` (with `n`, `tasks` sharding, `fork`, `model`, `workspace`, `sandbox`), `model` (hot-switch model while preserving conversation history), and `kill`.
  - `swarm_board`: `post` (with `@<name>` and `@all` automatic worker wakeup & busy-queueing), `read` (incremental cursor & mention filter), and `wait` (event-driven long-poll — no tight polling).
  - `swarm_workspace`: `diff` (status, commits ahead, stat, patch), `merge` (`dry_run` conflict check + branch merge or patch apply), and `logs` (structured `codex exec --json` stream).
  - `swarm_dashboard`: live local Web Mission Control UI (`http://127.0.0.1:<port>/`) with real-time SSE message board, roster state badges, worker logs, colorized git diffs, merge/kill controls, and human-in-the-loop `@mention` posting.
- **Real Codex Worker Runtime**:
  - Spawns workers via `codex exec --json`, wakes sleeping/stopped workers via `codex exec resume <session_id>`, and forks context via `codex exec fork <session_id>`.
  - Auto-posts a worker's final summary if it ends its turn without explicitly posting to the board.
- **Git Workspace Isolation**:
  - `inherit`: shares the caller's working directory (ideal for readers/reviewers).
  - `share`: creates a dedicated `git worktree` on branch `swarm/<id>/<name>` sharing the repo object store.
  - `branch`: creates a completely isolated `git clone --no-hardlinks`.
- **AGY Permission Boundaries**:
  - `coordinator` owns `title`, can `kill`/`model` any worker, and merges any workspace.
  - Workers can inspect status/models and spawn helper workers (`add`), but may only `kill` or switch `model` on themselves or helpers they spawned. Killing a worker does not kill its helpers.

## Architecture

```
Coordinator Codex Session ──(stdio MCP)──► codex-swarm-mcp ──┐
                                                             ├──(HTTP + SSE)──► Local Swarm Hub (127.0.0.1:<port>)
Worker N (`codex exec`)   ──(stdio MCP)──► codex-swarm-mcp ──┘                    ├─ SwarmStore (~/.codex-swarm/swarms/<id>/)
                                                                                  ├─ WorkerRuntimeManager (codex exec/resume/fork)
Browser                   ──(HTTP + SSE)─────────────────────────────────────────►└─ Live Web Dashboard UI
```

## Quick Install (Codex Native Plugin)

```bash
chmod +x scripts/install-codex-plugin.sh
./scripts/install-codex-plugin.sh
```

Or register only the MCP server manually:

```bash
npm run build
codex mcp add swarm -- /usr/local/bin/node "$(pwd)/dist/mcp/index.js"
```

## CLI Helpers

```bash
node dist/cli.js status            # List swarms, dashboard URLs, and worker states
node dist/cli.js watch             # Live terminal watch mode (roster + board updates)
node dist/cli.js dashboard         # Print & open live Web Dashboard URL (default port 17381)
node dist/cli.js stop-hub          # Stop background local Hub daemon
```

> **Note on Visual Dashboard**: Codex does not expose a native sidebar UI API for third-party MCP servers, so `codex-swarm` automatically opens its local Web Dashboard (`http://127.0.0.1:17381/?swarm=<id>`) in your default browser when a swarm starts. Set `CODEX_SWARM_AUTO_OPEN=0` to disable auto-opening.

## Development & Tests

```bash
npm run build
npm test
```
