#!/usr/bin/env node
import { execFile } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { SwarmHubClient } from "../hub/client.js";
import {
  BoardMessage,
  CodexModelInfo,
  formatTokenCount,
  formatUsageSummary,
  MemberRecord,
  MergeWorkspaceResult,
  SwarmState,
  WorkerLogEntry,
  WorkspaceDiffResult,
} from "../types.js";

const hubClient = new SwarmHubClient();

// Identity injected by Hub when running inside a spawned worker; defaults to coordinator.
const LOCKED_MEMBER = process.env.CODEX_SWARM_MEMBER || "coordinator";
const LOCKED_SWARM_ID = process.env.CODEX_SWARM_ID || undefined;
const DEFAULT_CWD = process.env.CODEX_SWARM_CWD || process.cwd();

function buildCtx(input: { swarm_id?: string; cwd?: string }) {
  return {
    // Workers are locked to their assigned swarm and identity
    swarmId: LOCKED_SWARM_ID ?? input.swarm_id,
    member: LOCKED_MEMBER,
    cwd: LOCKED_SWARM_ID ? DEFAULT_CWD : input.cwd || DEFAULT_CWD,
  };
}

function formatRoster(swarm: SwarmState): string {
  const members = Object.values(swarm.members);
  const b = swarm.budget;
  const lines = [
    `Swarm: ${swarm.title} (${swarm.id})`,
    `Root: ${swarm.rootCwd}${swarm.gitRoot ? ` (git: ${swarm.gitRoot})` : " (non-git)"}`,
    `Caller: @${LOCKED_MEMBER}`,
    b
      ? `Budget: maxConcurrency=${b.maxConcurrency ?? "∞"}, defaultEffort=${b.defaultReasoningEffort}, compact=${formatTokenCount(b.defaultCompactTokenLimit)}, maxTurns=${b.defaultMaxTurns || "∞"}${b.maxSwarmOutputTokens ? `, maxOut=${formatTokenCount(b.maxSwarmOutputTokens)}` : ""}${b.maxSwarmUncachedInputTokens ? `, maxUncachedIn=${formatTokenCount(b.maxSwarmUncachedInputTokens)}` : ""}`
      : null,
    swarm.usage ? `Total Usage: ${formatUsageSummary(swarm.usage)}` : null,
    ``,
    `Members (${members.length}):`,
  ].filter((x): x is string => x !== null);
  for (const m of members) {
    const parts = [
      `- @${m.name} [${m.state}]`,
      `role=${m.role}`,
      `model=${m.model || "default"}`,
      m.role === "worker" ? `effort=${m.reasoningEffort || "medium"}` : null,
      `workspace=${m.workspaceMode}`,
    ].filter((x): x is string => x !== null);
    if (m.spawnedBy) parts.push(`by=@${m.spawnedBy}`);
    if (m.gitBranch) parts.push(`branch=${m.gitBranch}`);
    if (m.turnCount > 0) parts.push(`turns=${m.turnCount}/${m.maxTurns || "∞"}`);
    if (m.usage && (m.usage.inputTokens > 0 || m.usage.outputTokens > 0)) {
      parts.push(
        `tokens(in=${formatTokenCount(m.usage.inputTokens)},out=${formatTokenCount(m.usage.outputTokens)})`,
      );
    }
    if (m.pendingMentions.length > 0) parts.push(`queued_mentions=${m.pendingMentions.length}`);
    if (m.lastError) parts.push(`error="${m.lastError.slice(0, 120)}"`);
    lines.push(parts.join(" | "));
  }
  return lines.join("\n");
}

function formatMessages(messages: BoardMessage[]): string {
  if (messages.length === 0) return "(no messages)";
  return messages
    .map(
      (m) =>
        `[#${m.id}] @${m.author} (${m.kind}, ${m.createdAt})${m.mentions.length ? ` -> ${m.mentions.map((x) => "@" + x).join(" ")}` : ""}:\n${m.content}`,
    )
    .join("\n\n---\n\n");
}

const openedSwarms = new Set<string>();

function openInBrowser(url: string): boolean {
  const cmd =
    process.platform === "darwin"
      ? "/usr/bin/open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = execFile(cmd, args, () => {
      // best effort
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function maybeAutoOpenDashboard(swarmId: string, dashUrl: string): boolean {
  if (LOCKED_MEMBER !== "coordinator") return false;
  if (process.env.CODEX_SWARM_AUTO_OPEN === "0") return false;
  if (openedSwarms.has(swarmId)) return false;
  openedSwarms.add(swarmId);
  return openInBrowser(dashUrl);
}

const server = new McpServer({
  name: "codex-swarm",
  version: "1.0.0",
});

// 1. Main `swarm` tool — mirrors AGY Swarm semantics
server.tool(
  "swarm",
  `Manage a multi-agent Codex Swarm collaborating on a shared message board.
Actions:
- title: Name the swarm (coordinator only). Creates a swarm for the workspace if none exists.
- status: List every member, its model, workspace mode/branch, state (waiting / working / stopped / killed), and live Web Dashboard URL.
- models: List available Codex models from local models_cache.json (set all:true to include hidden models).
- add: Spawn a worker under a roster name (or <name>-1..<name>-<k> when n or tasks is set), post brief publicly on the board as an @mention, and run it via codex exec (or codex exec fork when fork is set). Workspace modes: inherit (shared cwd), share (git worktree sharing object store), branch (isolated git clone). Workers may also call add to spawn helpers for their own work.
- model: Switch a waiting/stopped worker (or self) to another model while keeping its conversation history, and resume unfinished work on the new model.
- config: Tune swarm quota/cost guardrails (coordinator only): max_concurrency (default null/unlimited; 0 also means unlimited), reasoning_effort default (default medium), compact_token_limit (default 160000), max_turns (default 6), max_output_tokens, max_uncached_input_tokens.
- kill: Permanently terminate a worker and delete its share/branch workspace (land its changes first!). Does not kill helpers. Workers may only kill workers they added.`,
  {
    action: z.enum(["status", "models", "add", "model", "kill", "title", "config"]),
    name: z
      .string()
      .optional()
      .describe(
        "Worker roster name for add, model, and kill (base name when n > 1 or tasks is set). Lowercase [a-z0-9][a-z0-9_-]{0,23}; cannot be all, coordinator, or coordinator-*.",
      ),
    brief: z
      .string()
      .optional()
      .describe("Public assignment for add: ownership boundary and definition of done."),
    model: z
      .string()
      .optional()
      .describe("Model slug or display name for add and model. Omit to inherit caller/default model."),
    reasoning_effort: z
      .enum(["low", "medium", "high", "xhigh", "max", "inherit"])
      .optional()
      .describe('Reasoning effort for add (or swarm default in action=config). Defaults to "medium" to save quota; use "low" for simple reads/audits.'),
    compact_token_limit: z
      .number()
      .int()
      .min(32000)
      .optional()
      .describe("Auto-compaction threshold for worker context window (default 160000 instead of 900000 to curb O(N^2) token replay)."),
    max_turns: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Max turns per worker before budget guard pauses it (default 6; 0 = unlimited)."),
    max_concurrency: z
      .number()
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe("For action=config: max concurrent running workers (default null = unlimited; 0 = unlimited; >=1 queues excess workers)."),
    max_output_tokens: z
      .number()
      .int()
      .min(1000)
      .nullable()
      .optional()
      .describe("For action=config: optional hard cap on cumulative swarm output tokens (null to clear)."),
    max_uncached_input_tokens: z
      .number()
      .int()
      .min(10000)
      .nullable()
      .optional()
      .describe("For action=config: optional hard cap on cumulative swarm uncached input tokens (null to clear)."),
    reason: z
      .string()
      .optional()
      .describe("Optional reason explaining why the model is being switched (for action=model)."),
    workspace: z
      .enum(["inherit", "share", "branch"])
      .optional()
      .describe("Workspace isolation for add: inherit (default), share (git worktree), or branch (isolated git clone)."),
    fork: z
      .string()
      .optional()
      .describe('Optional roster name of an existing member (or "coordinator") to fork conversation history from.'),
    n: z
      .number()
      .int()
      .min(1)
      .max(32)
      .optional()
      .describe("Spawn n homogeneous copies (<name>-1..<name>-<n>) sharing one brief."),
    tasks: z
      .array(z.string())
      .optional()
      .describe("Spawn sharded workers (<name>-1..<name>-<len>), each getting one slice target."),
    sandbox: z
      .enum(["read-only", "workspace-write", "danger-full-access"])
      .optional()
      .describe("Codex sandbox mode for spawned worker (default: workspace-write)."),
    title: z.string().optional().describe("Short title for the swarm (action=title, coordinator only)."),
    all: z.boolean().optional().describe("For action=models: include hidden/non-suggested models."),
    force_new: z
      .boolean()
      .optional()
      .describe("For action=title: force creating a brand-new swarm instead of reusing the latest swarm for cwd."),
    swarm_id: z.string().optional().describe("Optional swarm ID (coordinator only; workers are locked to their swarm)."),
    cwd: z.string().optional().describe("Working directory of the project (recommended on first coordinator call)."),
  },
  async (args) => {
    try {
      const ctx = buildCtx(args);
      const hubUrl = await hubClient.getHubUrl();

      if (args.action === "title") {
        const swarm = await hubClient.rpc<SwarmState>("title", ctx, {
          title: args.title,
          forceNew: args.force_new,
        });
        const dashUrl = `${hubUrl}/?swarm=${encodeURIComponent(swarm.id)}`;
        const opened = maybeAutoOpenDashboard(swarm.id, dashUrl);
        return {
          content: [
            {
              type: "text",
              text: `${formatRoster(swarm)}\n\nDashboard: ${dashUrl}${opened ? " (auto-opened in browser)" : ""}`,
            },
          ],
        };
      }

      if (args.action === "models") {
        const data = await hubClient.rpc<{
          defaultModel: string | null;
          models: CodexModelInfo[];
        }>("models", ctx, { all: args.all });

        const lines = [
          `Default Codex model: ${data.defaultModel || "(not configured)"}`,
          `Available models (${data.models.length}${args.all ? ", all" : ", suggested"}):`,
          ...data.models.map(
            (m) =>
              `- ${m.slug} (${m.displayName})${m.suggested ? "" : " [hidden]"} — ${m.description || "no description"}`,
          ),
        ];
        return { content: [{ type: "text", text: lines.join("\n") }] };
      }

      if (args.action === "status") {
        const data = await hubClient.rpc<{
          swarm: SwarmState | null;
          recentMessagesCount: number;
          latestMessageId: number;
        }>("status", ctx, {});

        if (!data.swarm) {
          return {
            content: [
              {
                type: "text",
                text: `No active swarm for "${ctx.cwd}".\nUse swarm(action="title", title="...", cwd="...") or swarm(action="add", ...) to start one.\nDashboard: ${hubUrl}/`,
              },
            ],
          };
        }

        const dashUrl = `${hubUrl}/?swarm=${encodeURIComponent(data.swarm.id)}`;
        return {
          content: [
            {
              type: "text",
              text: `${formatRoster(data.swarm)}\n\nBoard messages: ${data.recentMessagesCount} (latest #${data.latestMessageId})\nDashboard: ${dashUrl}`,
            },
          ],
        };
      }

      if (args.action === "config") {
        const swarm = await hubClient.rpc<SwarmState>("config", ctx, {
          maxConcurrency: args.max_concurrency,
          defaultReasoningEffort: args.reasoning_effort,
          defaultCompactTokenLimit: args.compact_token_limit,
          defaultMaxTurns: args.max_turns,
          maxSwarmOutputTokens: args.max_output_tokens,
          maxSwarmUncachedInputTokens: args.max_uncached_input_tokens,
        });
        return {
          content: [{ type: "text", text: `Updated swarm budget/config:\n\n${formatRoster(swarm)}` }],
        };
      }

      if (args.action === "add") {
        const data = await hubClient.rpc<{
          swarm: SwarmState;
          added: MemberRecord[];
          messages: BoardMessage[];
        }>("add", ctx, {
          name: args.name,
          brief: args.brief,
          model: args.model,
          reasoningEffort: args.reasoning_effort,
          compactTokenLimit: args.compact_token_limit,
          maxTurns: args.max_turns,
          workspace: args.workspace,
          fork: args.fork,
          n: args.n,
          tasks: args.tasks,
          sandbox: args.sandbox,
        });

        const addedLines = data.added.map(
          (m) =>
            `- @${m.name} [${m.state}] model=${m.model || "default"} effort=${m.reasoningEffort} workspace=${m.workspaceMode} (${m.workspacePath})${m.gitBranch ? ` branch=${m.gitBranch}` : ""}`,
        );
        const dashUrl = `${hubUrl}/?swarm=${encodeURIComponent(data.swarm.id)}`;
        const opened = maybeAutoOpenDashboard(data.swarm.id, dashUrl);
        return {
          content: [
            {
              type: "text",
              text: [
                `Spawned ${data.added.length} worker(s) in swarm "${data.swarm.title}" (${data.swarm.id}):`,
                ...addedLines,
                ``,
                `Brief posted on board (message IDs: ${data.messages.map((m) => `#${m.id}`).join(", ")}).`,
                `Use swarm_board(action="wait") to wait for their updates without polling.`,
                `Dashboard: ${dashUrl}${opened ? " (auto-opened in browser)" : ""}`,
              ].join("\n"),
            },
          ],
        };
      }

      if (args.action === "model") {
        const data = await hubClient.rpc<{
          member: MemberRecord;
          message: BoardMessage;
        }>("model", ctx, {
          name: args.name,
          model: args.model,
          reason: args.reason,
        });
        return {
          content: [
            {
              type: "text",
              text: `Switched @${data.member.name} to model "${data.member.model}" (state: ${data.member.state}).\nBoard note #${data.message.id}: ${data.message.content}`,
            },
          ],
        };
      }

      if (args.action === "kill") {
        const data = await hubClient.rpc<{
          member: MemberRecord;
          message: BoardMessage;
          cleanedWorkspace: boolean;
        }>("kill", ctx, { name: args.name });
        return {
          content: [
            {
              type: "text",
              text: `Permanently killed @${data.member.name}.${data.cleanedWorkspace ? ` Deleted ${data.member.workspaceMode} workspace at ${data.member.workspacePath}.` : ""}\nBoard note #${data.message.id}: ${data.message.content}`,
            },
          ],
        };
      }

      return {
        isError: true,
        content: [{ type: "text", text: `Unsupported action: ${String(args.action)}` }],
      };
    } catch (err: unknown) {
      return {
        isError: true,
        content: [
          { type: "text", text: `swarm error: ${err instanceof Error ? err.message : String(err)}` },
        ],
      };
    }
  },
);

// 2. Shared message board + @mention wakeup + event-driven wait
server.tool(
  "swarm_board",
  `Read, post to, or wait on the shared Swarm message board.
- post: Post a public message. Any @<name> or @all mention immediately wakes waiting/stopped workers (or queues delivery for working workers once their turn ends).
- read: Read board messages (optionally since_id, limit, or mentions_only).
- wait: Event-driven wait (no tight polling!) until new messages arrive or specified/all workers finish working, or timeout_sec expires.`,
  {
    action: z.enum(["post", "read", "wait"]),
    message: z.string().optional().describe("Message content for action=post. Include @<name> or @all to wake workers."),
    fresh_session: z
      .boolean()
      .optional()
      .describe("For action=post: wake mentioned workers in a FRESH Codex session instead of resuming prior history (saves massive tokens when starting a new phase whose prior outputs are already on disk)."),
    since_id: z.number().int().min(0).optional().describe("Only return messages with id > since_id."),
    limit: z.number().int().min(1).max(200).optional().describe("Maximum messages to return for action=read."),
    mentions_only: z
      .boolean()
      .optional()
      .describe("If true, filter read/wait to messages mentioning the caller or @all."),
    wait_for_workers: z
      .array(z.string())
      .optional()
      .describe("For action=wait: wake as soon as all listed workers leave 'working' state."),
    wait_for_all_idle: z
      .boolean()
      .optional()
      .describe("For action=wait: wake when all non-killed workers are no longer 'working'."),
    timeout_sec: z
      .number()
      .int()
      .min(1)
      .max(300)
      .optional()
      .describe("Max wait duration in seconds for action=wait (default 60, max 300)."),
    swarm_id: z.string().optional(),
    cwd: z.string().optional(),
  },
  async (args) => {
    try {
      const ctx = buildCtx(args);

      if (args.action === "post") {
        const data = await hubClient.rpc<{
          message: BoardMessage;
          wokenWorkers: string[];
          queuedWorkers: string[];
        }>("post", ctx, {
          content: args.message,
          freshSession: args.fresh_session,
        });
        return {
          content: [
            {
              type: "text",
              text: [
                `Posted message #${data.message.id} as @${data.message.author}.`,
                data.wokenWorkers.length
                  ? `Woken workers: ${data.wokenWorkers.map((w) => "@" + w).join(", ")}`
                  : null,
                data.queuedWorkers.length
                  ? `Queued for currently working workers: ${data.queuedWorkers.map((w) => "@" + w).join(", ")}`
                  : null,
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ],
        };
      }

      if (args.action === "read") {
        const data = await hubClient.rpc<{
          swarmId: string;
          messages: BoardMessage[];
          latestMessageId: number;
        }>("read", ctx, {
          sinceId: args.since_id,
          limit: args.limit,
          mentionsOnly: args.mentions_only,
        });
        return {
          content: [
            {
              type: "text",
              text: `Swarm ${data.swarmId} board (latest #${data.latestMessageId}, showing ${data.messages.length}):\n\n${formatMessages(data.messages)}`,
            },
          ],
        };
      }

      // action === "wait"
      const data = await hubClient.rpc<{
        swarmId: string;
        wokeBy: "message" | "workers_idle" | "timeout";
        messages: BoardMessage[];
        latestMessageId: number;
        members: MemberRecord[];
      }>("wait", ctx, {
        sinceId: args.since_id,
        timeoutSec: args.timeout_sec,
        mentionsOnly: args.mentions_only,
        waitForWorkers: args.wait_for_workers,
        waitForAllIdle: args.wait_for_all_idle,
      });

      const statusSummary = data.members
        .filter((m) => m.role === "worker")
        .map((m) => `@${m.name}=${m.state}${m.lastError ? "(err)" : ""}`)
        .join(", ");

      return {
        content: [
          {
            type: "text",
            text: [
              `Wait ended (${data.wokeBy}) | latest #${data.latestMessageId} | workers: ${statusSummary || "(none)"}`,
              ``,
              formatMessages(data.messages),
            ].join("\n"),
          },
        ],
      };
    } catch (err: unknown) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `swarm_board error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

// 3. Workspace diff, merge, and worker execution logs
server.tool(
  "swarm_workspace",
  `Inspect or integrate a worker's isolated workspace (share/branch) or read its execution logs before killing it.
- diff: Show git status, commits ahead, diff stat, and patch for a worker's workspace.
- merge: Merge or apply a worker's share/branch changes into your workspace (set dry_run:true first to check for conflicts).
- logs: Read recent structured codex exec events and stdout/stderr logs for a worker.`,
  {
    action: z.enum(["diff", "merge", "logs"]),
    name: z.string().describe("Target worker name."),
    dry_run: z.boolean().optional().describe("For action=merge: preview conflicts without modifying files."),
    limit: z.number().int().min(1).max(500).optional().describe("For action=logs: max log entries (default 80)."),
    swarm_id: z.string().optional(),
    cwd: z.string().optional(),
  },
  async (args) => {
    try {
      const ctx = buildCtx(args);

      if (args.action === "diff") {
        const diff = await hubClient.rpc<WorkspaceDiffResult>("diff", ctx, {
          name: args.name,
        });
        const lines = [
          `Workspace diff for @${diff.member} (${diff.workspaceMode})`,
          `Path: ${diff.workspacePath}`,
          diff.gitBranch ? `Branch: ${diff.gitBranch} (base: ${diff.baseCommit?.slice(0, 10) || "HEAD"})` : null,
          `Status:\n${diff.statusShort || "(clean)"}`,
          diff.commitsAhead.length ? `Commits ahead:\n${diff.commitsAhead.join("\n")}` : null,
          diff.diffStat ? `Diff stat:\n${diff.diffStat}` : null,
          diff.diffPatch ? `Patch:\n\`\`\`diff\n${diff.diffPatch}\n\`\`\`` : "(no tracked diff)",
        ].filter(Boolean);
        return { content: [{ type: "text", text: lines.join("\n\n") }] };
      }

      if (args.action === "merge") {
        const res = await hubClient.rpc<MergeWorkspaceResult>("merge", ctx, {
          name: args.name,
          dryRun: args.dry_run,
        });
        const lines = [
          res.summary,
          `Strategy: ${res.strategy} | applied=${res.applied} | dry_run=${res.dryRun}`,
          res.conflicts.length ? `Conflicts:\n${res.conflicts.join("\n")}` : null,
          res.details ? `Details:\n${res.details}` : null,
        ].filter(Boolean);
        return { content: [{ type: "text", text: lines.join("\n\n") }] };
      }

      const logs = await hubClient.rpc<WorkerLogEntry[]>("logs", ctx, {
        name: args.name,
        limit: args.limit ?? 80,
      });
      const text =
        logs.length === 0
          ? `(no logs recorded yet for @${args.name})`
          : logs
              .map((l) => `[${l.timestamp}] [${l.stream}${l.type ? ":" + l.type : ""}] ${l.text}`)
              .join("\n");
      return { content: [{ type: "text", text }] };
    } catch (err: unknown) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `swarm_workspace error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

// 4. Live local Web Dashboard & swarm listing
server.tool(
  "swarm_dashboard",
  `Get the live local Web Dashboard URL for monitoring the Swarm (real-time board, roster states, logs, worktree diffs, and human message posting), list all swarms, or open it in the browser.`,
  {
    open: z
      .boolean()
      .optional()
      .describe("Open the dashboard URL in the local default browser (defaults to true for coordinator; pass false to only return the URL)."),
    swarm_id: z.string().optional(),
    cwd: z.string().optional(),
  },
  async (args) => {
    try {
      const ctx = buildCtx(args);
      const hubUrl = await hubClient.getHubUrl();
      const status = await hubClient.rpc<{ swarm: SwarmState | null }>("status", ctx, {});
      const list = await hubClient.rpc<{ swarms: SwarmState[] }>("listSwarms", ctx, {});
      const activeId = status.swarm?.id || list.swarms[0]?.id;
      const url = activeId
        ? `${hubUrl}/?swarm=${encodeURIComponent(activeId)}`
        : `${hubUrl}/`;

      const shouldOpen =
        args.open !== undefined
          ? args.open
          : LOCKED_MEMBER === "coordinator" && process.env.CODEX_SWARM_AUTO_OPEN !== "0";

      if (shouldOpen) {
        if (activeId) openedSwarms.add(activeId);
        openInBrowser(url);
      }

      const lines = [
        `Swarm Web Dashboard: ${url}`,
        shouldOpen ? "(Opened in default browser.)" : null,
        ``,
        `Recorded swarms (${list.swarms.length}):`,
        ...list.swarms.slice(0, 15).map((s) => {
          const workerCount = Object.values(s.members).filter((m) => m.role === "worker").length;
          const activeCount = Object.values(s.members).filter(
            (m) => m.role === "worker" && m.state === "working",
          ).length;
          return `- ${s.id}: "${s.title}" (${workerCount} workers, ${activeCount} working) — ${s.rootCwd}`;
        }),
      ].filter((x) => x !== null);

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err: unknown) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `swarm_dashboard error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `codex-swarm-mcp fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
