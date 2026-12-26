import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { getSwarmDir } from "./paths.js";
import { SwarmStore } from "./store.js";
import {
  BoardMessage,
  formatTokenCount,
  MemberRecord,
  SwarmState,
} from "./types.js";

export interface RunWorkerOptions {
  swarmId: string;
  memberName: string;
  hubUrl: string;
  trigger:
    | { kind: "initial"; briefMessage: BoardMessage; forkSessionId?: string | null }
    | { kind: "mention"; messages: BoardMessage[]; freshSession?: boolean }
    | { kind: "model_switch"; newModel: string; reason?: string; messages: BoardMessage[] };
}

export function resolveCodexBinary(): string {
  if (process.env.CODEX_SWARM_CODEX_BIN) {
    return process.env.CODEX_SWARM_CODEX_BIN;
  }
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
    return process.env.CODEX_CLI_PATH;
  }
  const candidates = [
    path.join(os.homedir(), ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "codex";
}

function filterRelevantMessages(
  messages: BoardMessage[],
  memberName: string,
  maxItems: number,
  maxCharsEach: number,
): BoardMessage[] {
  const relevant = messages.filter(
    (m) =>
      m.author !== memberName &&
      (m.mentions.includes(memberName) ||
        m.mentions.includes("all") ||
        m.kind === "system" ||
        m.kind === "model_switch"),
  );
  return relevant.slice(-maxItems).map((m) => ({
    ...m,
    content:
      m.content.length > maxCharsEach
        ? m.content.slice(0, maxCharsEach) + " ...[truncated]"
        : m.content,
  }));
}

function buildInitialPrompt(
  swarm: SwarmState,
  member: MemberRecord,
  briefMessage: BoardMessage,
  boardHistory: BoardMessage[],
): string {
  const peers = Object.values(swarm.members)
    .filter((m) => m.state !== "killed")
    .map((m) => `@${m.name}(${m.role})`)
    .join(", ");

  const relevantHistory = filterRelevantMessages(boardHistory, member.name, 4, 400);
  const historyBlock =
    relevantHistory.length > 0
      ? [
          `## Relevant Prior Board Notes`,
          ...relevantHistory.map((m) => `[#${m.id} @${m.author}]: ${m.content}`),
          ``,
        ].join("\n")
      : "";

  return [
    `# Swarm Worker: @${member.name} | Swarm: "${swarm.title}" (${swarm.id})`,
    `Parent: @${member.spawnedBy || "coordinator"} | Workspace: ${member.workspaceMode} (${member.workspacePath})${member.gitBranch ? ` | Branch: ${member.gitBranch}` : ""} | Roster: ${peers}`,
    ``,
    `## Rules (Token-Efficient Execution)`,
    `1. Stay strictly within your ownership boundary.`,
    `2. Batch related reads, inspections, and verifications into consolidated scripts/commands rather than dozens of tiny sequential shell calls — fewer tool rounds dramatically reduces context replay cost.`,
    `3. Write detailed outputs/reports to disk; keep \`swarm_board(action="post")\` messages concise (key findings + file paths) and \`@mention\` \`@${member.spawnedBy || "coordinator"}\` (or the relevant teammate) when done or blocked.`,
    `4. You may call \`swarm(action="status"|"models"|"add"|"model"|"kill")\` for helpers you own; avoid unnecessary board polling.`,
    member.workspaceMode !== "inherit"
      ? `5. Verify changes and commit cleanly on branch \`${member.gitBranch || ""}\` before reporting completion.`
      : "",
    ``,
    historyBlock,
    `## Assignment (#${briefMessage.id} from @${briefMessage.author})`,
    briefMessage.content,
    member.taskSlice ? `\n## Assigned Slice\n${member.taskSlice}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildWakeupPrompt(
  swarm: SwarmState,
  member: MemberRecord,
  messages: BoardMessage[],
  extraNote?: string,
): string {
  const filtered = filterRelevantMessages(messages, member.name, 6, 2500);
  const formatted = (filtered.length > 0 ? filtered : messages.slice(-2))
    .map((m) => `[#${m.id} @${m.author} (${m.kind})]:\n${m.content}`)
    .join("\n\n");

  const lines = [`# Board Update for @${member.name} ("${swarm.title}")`];
  if (extraNote) lines.push(extraNote, "");
  if (formatted) lines.push(formatted, "");
  lines.push(
    `Respond concisely (batch commands to minimize tool rounds) and post results via \`swarm_board(action="post")\` mentioning \`@${member.spawnedBy || "coordinator"}\`.`,
  );
  return lines.join("\n");
}

export class WorkerRuntimeManager {
  private activeProcesses = new Map<string, ChildProcess>(); // key: `${swarmId}:${memberName}`
  private launchQueue = new Map<string, RunWorkerOptions[]>(); // key: swarmId
  private hubUrl = "";

  constructor(private readonly store: SwarmStore) {}

  public setHubUrl(url: string): void {
    this.hubUrl = url;
  }

  private procKey(swarmId: string, memberName: string): string {
    return `${swarmId}:${memberName}`;
  }

  public isRunning(swarmId: string, memberName: string): boolean {
    return this.activeProcesses.has(this.procKey(swarmId, memberName));
  }

  public isQueued(swarmId: string, memberName: string): boolean {
    const q = this.launchQueue.get(swarmId);
    return Boolean(q?.some((item) => item.memberName === memberName));
  }

  public countRunningInSwarm(swarmId: string): number {
    const prefix = `${swarmId}:`;
    let count = 0;
    for (const key of this.activeProcesses.keys()) {
      if (key.startsWith(prefix)) count++;
    }
    return count;
  }

  public getQueueLength(swarmId: string): number {
    return this.launchQueue.get(swarmId)?.length ?? 0;
  }

  public stopProcess(swarmId: string, memberName: string): boolean {
    // Also remove from pending launch queue if present
    const q = this.launchQueue.get(swarmId);
    if (q) {
      this.launchQueue.set(
        swarmId,
        q.filter((item) => item.memberName !== memberName),
      );
    }

    const key = this.procKey(swarmId, memberName);
    const child = this.activeProcesses.get(key);
    if (!child) return false;
    this.activeProcesses.delete(key);
    try {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 3000).unref();
    } catch {
      // ignore
    }
    this.drainQueue(swarmId);
    return true;
  }

  public stopAll(): void {
    this.launchQueue.clear();
    for (const [key, child] of this.activeProcesses.entries()) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.activeProcesses.delete(key);
    }
  }

  private checkBudgetGuard(
    swarm: SwarmState,
    member: MemberRecord,
    triggerKind: RunWorkerOptions["trigger"]["kind"],
  ): string | null {
    if (
      triggerKind === "mention" &&
      member.maxTurns > 0 &&
      member.turnCount >= member.maxTurns
    ) {
      return `Worker @${member.name} reached maxTurns limit (${member.turnCount}/${member.maxTurns}). Increase max_turns via swarm(action="config") or spawn a fresh worker.`;
    }
    const maxOut = swarm.budget.maxSwarmOutputTokens;
    if (maxOut !== null && swarm.usage.outputTokens >= maxOut) {
      return `Swarm output token budget reached (${formatTokenCount(swarm.usage.outputTokens)} / ${formatTokenCount(maxOut)}). Raise budget via swarm(action="config") to continue.`;
    }
    const maxUncached = swarm.budget.maxSwarmUncachedInputTokens;
    const uncached = Math.max(0, swarm.usage.inputTokens - swarm.usage.cachedInputTokens);
    if (maxUncached !== null && uncached >= maxUncached) {
      return `Swarm uncached input token budget reached (${formatTokenCount(uncached)} / ${formatTokenCount(maxUncached)}). Raise budget via swarm(action="config") to continue.`;
    }
    return null;
  }

  public enqueueOrWakeWorker(
    swarmId: string,
    memberName: string,
    messageId: number,
    options?: { freshSession?: boolean },
  ): void {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) return;
    const member = swarm.members[memberName];
    if (!member || member.role !== "worker" || member.state === "killed") return;

    const pending = Array.from(new Set([...member.pendingMentions, messageId]));
    this.store.updateMember(swarmId, memberName, { pendingMentions: pending });

    if (
      member.state === "working" ||
      this.isRunning(swarmId, memberName) ||
      this.isQueued(swarmId, memberName)
    ) {
      // Will be drained automatically when the current turn finishes or slot opens
      return;
    }

    const updated = this.store.requireSwarm(swarmId).members[memberName];
    const unread = this.store.readMessages(swarmId, {
      sinceId: updated.lastReadMessageId,
    });
    const toDeliver =
      unread.length > 0 ? unread : this.store.readMessages(swarmId, { limit: 3 });

    this.launchTurn({
      swarmId,
      memberName,
      hubUrl: this.hubUrl,
      trigger: {
        kind: "mention",
        messages: toDeliver,
        freshSession: options?.freshSession,
      },
    });
  }

  private drainQueue(swarmId: string): void {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) return;
    const q = this.launchQueue.get(swarmId);
    if (!q || q.length === 0) return;

    const maxConc =
      typeof swarm.budget.maxConcurrency === "number" && swarm.budget.maxConcurrency >= 1
        ? swarm.budget.maxConcurrency
        : null;
    while (q.length > 0 && (maxConc === null || this.countRunningInSwarm(swarmId) < maxConc)) {
      const next = q.shift()!;
      const current = this.store.getSwarm(swarmId)?.members[next.memberName];
      if (!current || current.state === "killed" || this.isRunning(swarmId, next.memberName)) {
        continue;
      }
      this.executeTurnNow(next);
    }
  }

  public launchTurn(options: RunWorkerOptions): void {
    const { swarmId, memberName } = options;
    const swarm = this.store.requireSwarm(swarmId);
    const member = swarm.members[memberName];
    if (!member) {
      throw new Error(`Cannot launch unknown worker "${memberName}".`);
    }
    if (member.state === "killed") {
      throw new Error(`Worker "${memberName}" is killed and cannot be revived.`);
    }
    if (this.isRunning(swarmId, memberName)) {
      throw new Error(`Worker "${memberName}" is already running.`);
    }

    const budgetErr = this.checkBudgetGuard(swarm, member, options.trigger.kind);
    if (budgetErr) {
      this.store.updateMember(swarmId, memberName, {
        state: "stopped",
        lastError: budgetErr,
        pendingMentions: [],
      });
      this.store.postMessage(swarmId, {
        author: "system",
        kind: "system",
        content: `@coordinator Budget guard paused @${memberName}: ${budgetErr}`,
      });
      return;
    }

    const maxConc =
      typeof swarm.budget.maxConcurrency === "number" && swarm.budget.maxConcurrency >= 1
        ? swarm.budget.maxConcurrency
        : null;
    if (maxConc !== null && this.countRunningInSwarm(swarmId) >= maxConc) {
      const q = this.launchQueue.get(swarmId) ?? [];
      if (!q.some((item) => item.memberName === memberName)) {
        q.push(options);
        this.launchQueue.set(swarmId, q);
        this.store.appendLog(swarmId, {
          timestamp: new Date().toISOString(),
          member: memberName,
          stream: "system",
          type: "turn.queued",
          text: `Queued behind concurrency cap (${maxConc} active workers). Position #${q.length}.`,
        });
      }
      return;
    }

    this.executeTurnNow(options);
  }

  private executeTurnNow(options: RunWorkerOptions): void {
    const { swarmId, memberName, trigger } = options;
    const hubUrl = options.hubUrl || this.hubUrl;
    const swarm = this.store.requireSwarm(swarmId);
    const member = swarm.members[memberName];
    if (!member || member.state === "killed" || this.isRunning(swarmId, memberName)) {
      return;
    }

    const budgetErr = this.checkBudgetGuard(swarm, member, trigger.kind);
    if (budgetErr) {
      this.store.updateMember(swarmId, memberName, {
        state: "stopped",
        lastError: budgetErr,
        pendingMentions: [],
      });
      this.store.postMessage(swarmId, {
        author: "system",
        kind: "system",
        content: `@coordinator Budget guard paused @${memberName}: ${budgetErr}`,
      });
      this.drainQueue(swarmId);
      return;
    }

    const latestBeforeTurn = this.store.getLatestMessageId(swarmId);
    const boardBeforeTurnCount = this.store
      .readMessages(swarmId)
      .filter((m) => m.author === memberName).length;

    let prompt: string;
    let mode: "exec" | "resume" | "fork" = "exec";
    let targetSessionId: string | null = null;

    if (trigger.kind === "initial") {
      const priorHistory = this.store
        .readMessages(swarmId)
        .filter((m) => m.id < trigger.briefMessage.id);
      prompt = buildInitialPrompt(swarm, member, trigger.briefMessage, priorHistory);
      if (trigger.forkSessionId) {
        mode = "fork";
        targetSessionId = trigger.forkSessionId;
      } else {
        mode = "exec";
      }
    } else if (trigger.kind === "model_switch") {
      const note = `Notice: Your model was switched to \`${trigger.newModel}\`${trigger.reason ? ` (${trigger.reason})` : ""}. Continue any unfinished work on the new model.`;
      prompt = buildWakeupPrompt(swarm, member, trigger.messages, note);
      if (member.sessionId) {
        mode = "resume";
        targetSessionId = member.sessionId;
      } else {
        mode = "exec";
      }
    } else {
      const useFresh = Boolean(trigger.freshSession);
      const freshNote = useFresh
        ? "Fresh session started for this phase to avoid replaying prior phase context. Read any needed files from disk directly."
        : undefined;
      prompt = buildWakeupPrompt(swarm, member, trigger.messages, freshNote);
      if (!useFresh && member.sessionId) {
        mode = "resume";
        targetSessionId = member.sessionId;
      } else {
        mode = "exec";
      }
    }

    const lastMsgFile = path.join(
      getSwarmDir(swarmId),
      "logs",
      `${memberName}.turn-${member.turnCount + 1}.last.txt`,
    );
    fs.mkdirSync(path.dirname(lastMsgFile), { recursive: true });

    const codexBin = resolveCodexBinary();
    const args: string[] = ["exec"];

    const commonConfigFlags: string[] = [
      "-c",
      'approval_policy="never"',
      "-c",
      `model_auto_compact_token_limit=${member.compactTokenLimit}`,
    ];
    if (member.reasoningEffort && member.reasoningEffort !== "inherit") {
      commonConfigFlags.push("-c", `model_reasoning_effort="${member.reasoningEffort}"`);
    }

    if (mode === "resume" && targetSessionId) {
      args.push("resume");
      if (member.model) args.push("-m", member.model);
      args.push(
        "--json",
        "--skip-git-repo-check",
        "-c",
        `sandbox_mode="${member.sandbox}"`,
        ...commonConfigFlags,
        "-o",
        lastMsgFile,
        targetSessionId,
        "-",
      );
    } else if (mode === "fork" && targetSessionId) {
      args.push("fork");
      if (member.model) args.push("-m", member.model);
      args.push(
        "--json",
        "--skip-git-repo-check",
        "-c",
        `sandbox_mode="${member.sandbox}"`,
        ...commonConfigFlags,
        "-o",
        lastMsgFile,
        targetSessionId,
        "-",
      );
    } else {
      if (member.model) args.push("-m", member.model);
      args.push(
        "-s",
        member.sandbox,
        "-C",
        member.workspacePath,
        "--json",
        "--skip-git-repo-check",
        ...commonConfigFlags,
        "-o",
        lastMsgFile,
        "-",
      );
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_SWARM_HUB_URL: hubUrl,
      CODEX_SWARM_ID: swarmId,
      CODEX_SWARM_MEMBER: memberName,
      CODEX_SWARM_CWD: member.workspacePath,
      CODEX_SWARM_ROOT_CWD: swarm.rootCwd,
    };

    this.store.appendLog(swarmId, {
      timestamp: new Date().toISOString(),
      member: memberName,
      stream: "system",
      type: "turn.start",
      text: `Starting ${mode} turn #${member.turnCount + 1} (model=${member.model || "default"}, effort=${member.reasoningEffort}, compact=${formatTokenCount(member.compactTokenLimit)}) in ${member.workspacePath}`,
    });

    const child = spawn(codexBin, args, {
      cwd: member.workspacePath,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const key = this.procKey(swarmId, memberName);
    this.activeProcesses.set(key, child);

    this.store.updateMember(swarmId, memberName, {
      state: "working",
      pid: child.pid ?? null,
      turnCount: member.turnCount + 1,
      pendingMentions: [],
      lastReadMessageId: latestBeforeTurn,
      lastError: null,
    });

    if (child.stdin) {
      child.stdin.write(prompt);
      child.stdin.end();
    }

    let capturedSessionId = mode === "exec" ? null : member.sessionId;
    let lastAssistantText = "";
    const stderrChunks: string[] = [];

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          // plain stdout line
        }

        if (parsed) {
          const maybeSession =
            (typeof parsed.thread_id === "string" && parsed.thread_id) ||
            (typeof parsed.session_id === "string" && parsed.session_id) ||
            (typeof parsed.conversation_id === "string" && parsed.conversation_id) ||
            null;
          if (maybeSession && maybeSession !== capturedSessionId) {
            capturedSessionId = maybeSession;
            const current = this.store.getSwarm(swarmId)?.members[memberName];
            if (current && current.state !== "killed") {
              this.store.updateMember(swarmId, memberName, {
                sessionId: capturedSessionId,
              });
            }
          }

          // Capture real token usage telemetry from turn.completed events
          if (parsed.type === "turn.completed" && parsed.usage && typeof parsed.usage === "object") {
            const u = parsed.usage as Record<string, unknown>;
            this.store.recordUsage(swarmId, memberName, {
              inputTokens: typeof u.input_tokens === "number" ? u.input_tokens : 0,
              cachedInputTokens: typeof u.cached_input_tokens === "number" ? u.cached_input_tokens : 0,
              outputTokens: typeof u.output_tokens === "number" ? u.output_tokens : 0,
              reasoningOutputTokens:
                typeof u.reasoning_output_tokens === "number" ? u.reasoning_output_tokens : 0,
            });
          }

          const extractedText = extractTextFromCodexEvent(parsed);
          if (extractedText) {
            lastAssistantText = extractedText;
          }

          this.store.appendLog(swarmId, {
            timestamp: new Date().toISOString(),
            member: memberName,
            stream: "event",
            type: typeof parsed.type === "string" ? parsed.type : "json",
            text: summarizeCodexEvent(parsed),
            raw: parsed,
          });
        } else {
          this.store.appendLog(swarmId, {
            timestamp: new Date().toISOString(),
            member: memberName,
            stream: "stdout",
            text: trimmed,
          });
        }
      });
    }

    if (child.stderr) {
      const rlErr = readline.createInterface({ input: child.stderr });
      rlErr.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        stderrChunks.push(trimmed);
        if (stderrChunks.length > 50) stderrChunks.shift();
        this.store.appendLog(swarmId, {
          timestamp: new Date().toISOString(),
          member: memberName,
          stream: "stderr",
          text: trimmed,
        });
      });
    }

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
      if (this.activeProcesses.get(key) === child) {
        this.activeProcesses.delete(key);
      }

      const currentSwarm = this.store.getSwarm(swarmId);
      const currentMember = currentSwarm?.members[memberName];
      if (!currentMember || currentMember.state === "killed") {
        this.drainQueue(swarmId);
        return;
      }

      if (fs.existsSync(lastMsgFile)) {
        try {
          const fromFile = fs.readFileSync(lastMsgFile, "utf8").trim();
          if (fromFile) lastAssistantText = fromFile;
        } catch {
          // ignore
        }
      }

      const errorText = spawnErr
        ? `Failed to spawn codex: ${spawnErr.message}`
        : exitCode !== 0 && exitCode !== null
          ? `codex exec exited with code ${exitCode}${signal ? ` (signal ${signal})` : ""}${stderrChunks.length ? `: ${stderrChunks.slice(-3).join(" | ")}` : ""}`
          : null;

      this.store.appendLog(swarmId, {
        timestamp: new Date().toISOString(),
        member: memberName,
        stream: "system",
        type: errorText ? "turn.error" : "turn.done",
        text: errorText || `Turn finished cleanly (exit 0).`,
      });

      // IMPORTANT: On any turn failure, mark as 'stopped' (NOT 'waiting') and do NOT blindly auto-retry pending mentions!
      // This prevents tight crash-retry loops from burning quota on broken connections/rate limits.
      const nextState = errorText ? "stopped" : "waiting";
      this.store.updateMember(swarmId, memberName, {
        state: nextState,
        pid: null,
        sessionId: capturedSessionId ?? currentMember.sessionId,
        lastError: errorText,
        lastSummary: lastAssistantText
          ? lastAssistantText.slice(0, 1000)
          : currentMember.lastSummary,
      });

      const boardAfterTurnCount = this.store
        .readMessages(swarmId)
        .filter((m) => m.author === memberName).length;

      const parentTarget = currentMember.spawnedBy || "coordinator";
      if (boardAfterTurnCount === boardBeforeTurnCount) {
        if (errorText) {
          this.store.postMessage(swarmId, {
            author: memberName,
            kind: "auto_report",
            content: `@${parentTarget} Turn failed (worker paused in "stopped" state; mention @${memberName} to retry): ${errorText}${lastAssistantText ? `\n\nLast output:\n${lastAssistantText.slice(0, 1500)}` : ""}`,
          });
        } else if (lastAssistantText) {
          const trimmedReport =
            lastAssistantText.length > 3000
              ? lastAssistantText.slice(0, 3000) + "\n... [truncated]"
              : lastAssistantText;
          const alreadyMentionsParent = trimmedReport.includes(`@${parentTarget}`);
          const content = alreadyMentionsParent
            ? trimmedReport
            : `@${parentTarget} (auto-posted turn result)\n\n${trimmedReport}`;
          const msg = this.store.postMessage(swarmId, {
            author: memberName,
            kind: "auto_report",
            content,
          });
          const wakeupTargets = this.store.resolveWakeupTargets(
            swarmId,
            memberName,
            msg.mentions,
          );
          for (const target of wakeupTargets) {
            this.enqueueOrWakeWorker(swarmId, target, msg.id);
          }
        }
      }

      // Drain queued mentions ONLY when the turn succeeded cleanly
      const refreshed = this.store.getSwarm(swarmId)?.members[memberName];
      if (
        !errorText &&
        refreshed &&
        refreshed.state === "waiting" &&
        refreshed.pendingMentions.length > 0
      ) {
        const unread = this.store.readMessages(swarmId, {
          sinceId: refreshed.lastReadMessageId,
        });
        if (unread.length > 0) {
          this.launchTurn({
            swarmId,
            memberName,
            hubUrl,
            trigger: { kind: "mention", messages: unread },
          });
        }
      }

      // Release concurrency slot for the next queued worker
      this.drainQueue(swarmId);
    };

    child.on("error", (err) => finalize(1, null, err));
    child.on("close", (code, signal) => finalize(code, signal));
  }
}

function extractTextFromCodexEvent(evt: Record<string, unknown>): string | null {
  if (evt.type === "item.completed" && evt.item && typeof evt.item === "object") {
    const item = evt.item as Record<string, unknown>;
    if (
      (item.type === "agent_message" ||
        item.type === "message" ||
        item.type === "assistant_message") &&
      typeof item.text === "string"
    ) {
      return item.text;
    }
    if (Array.isArray(item.content)) {
      const parts = item.content
        .map((c) =>
          c && typeof c === "object" && typeof (c as Record<string, unknown>).text === "string"
            ? (c as Record<string, unknown>).text
            : "",
        )
        .filter(Boolean);
      if (parts.length > 0) return parts.join("\n");
    }
  }
  if (typeof evt.text === "string" && evt.type === "agent_message") {
    return evt.text;
  }
  if (typeof evt.message === "string" && (evt.type === "agent_message" || evt.type === "final")) {
    return evt.message;
  }
  return null;
}

function summarizeCodexEvent(evt: Record<string, unknown>): string {
  const type = typeof evt.type === "string" ? evt.type : "event";
  if (type === "thread.started" && typeof evt.thread_id === "string") {
    return `thread.started (${evt.thread_id})`;
  }
  if (type === "turn.completed" && evt.usage && typeof evt.usage === "object") {
    const u = evt.usage as Record<string, number>;
    return `turn.completed (in=${formatTokenCount(u.input_tokens || 0)}, cached=${formatTokenCount(u.cached_input_tokens || 0)}, out=${formatTokenCount(u.output_tokens || 0)})`;
  }
  if (evt.item && typeof evt.item === "object") {
    const item = evt.item as Record<string, unknown>;
    const itemType = typeof item.type === "string" ? item.type : "item";
    if (typeof item.command === "string") {
      return `${type} [${itemType}]: ${item.command.slice(0, 240)}`;
    }
    if (typeof item.text === "string") {
      return `${type} [${itemType}]: ${item.text.slice(0, 240)}`;
    }
    return `${type} [${itemType}]`;
  }
  if (typeof evt.message === "string") {
    return `${type}: ${evt.message.slice(0, 240)}`;
  }
  return type;
}
