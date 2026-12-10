import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { getSwarmDir } from "./paths.js";
import { SwarmStore } from "./store.js";
import { BoardMessage, MemberRecord, SwarmState } from "./types.js";

export interface RunWorkerOptions {
  swarmId: string;
  memberName: string;
  hubUrl: string;
  trigger:
    | { kind: "initial"; briefMessage: BoardMessage; forkSessionId?: string | null }
    | { kind: "mention"; messages: BoardMessage[] }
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

function buildInitialPrompt(
  swarm: SwarmState,
  member: MemberRecord,
  briefMessage: BoardMessage,
  boardHistory: BoardMessage[],
): string {
  const peers = Object.values(swarm.members)
    .filter((m) => m.state !== "killed")
    .map((m) => `@${m.name} (${m.role}, ${m.workspaceMode}${m.model ? `, ${m.model}` : ""})`)
    .join(", ");

  const historyBlock =
    boardHistory.length > 0
      ? boardHistory
          .slice(-15)
          .map((m) => `[#${m.id} ${m.author} @ ${m.createdAt}]: ${m.content}`)
          .join("\n")
      : "(no prior messages)";

  return [
    `# Swarm Worker Identity & Protocol`,
    `You are worker \`@${member.name}\` in Codex Swarm \`${swarm.id}\` ("${swarm.title}").`,
    `- Spawned by: \`@${member.spawnedBy || "coordinator"}\``,
    `- Workspace mode: \`${member.workspaceMode}\``,
    `- Working directory: \`${member.workspacePath}\`${member.gitBranch ? ` (git branch: \`${member.gitBranch}\`)` : ""}`,
    `- Active roster: ${peers}`,
    ``,
    `## How to Collaborate on the Swarm Board`,
    `1. You have MCP tools from the \`swarm\` server (\`swarm_board\`, \`swarm\`, \`swarm_workspace\`).`,
    `2. Stay strictly within your assigned ownership boundary.`,
    `3. When you finish, hit a blocker, or want review/input from another member, post on the shared board using \`swarm_board(action="post", message="...")\` and \`@mention\` the recipient (for example \`@${member.spawnedBy || "coordinator"}\` or another teammate).`,
    `4. You may call \`swarm(action="status"|"models"|"add"|"model"|"kill")\` if you need to inspect the swarm or spawn your own helper workers (you may only \`kill\` or switch \`model\` on helpers you spawned or yourself).`,
    `5. If your workspace mode is \`share\` or \`branch\`, verify your changes (tests/typecheck) and consider committing clean logical commits on your branch \`${member.gitBranch || ""}\` before reporting completion so \`@${member.spawnedBy || "coordinator"}\` can review and merge cleanly.`,
    ``,
    `## Recent Board Context`,
    historyBlock,
    ``,
    `## Your Assignment (Board Message #${briefMessage.id} from @${briefMessage.author})`,
    briefMessage.content,
    member.taskSlice ? `\n## Your Assigned Slice Target\n${member.taskSlice}` : "",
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
  const formatted = messages
    .map((m) => `[#${m.id} ${m.author} (${m.kind}) @ ${m.createdAt}]:\n${m.content}`)
    .join("\n\n");

  const lines = [
    `# Swarm Board Update for @${member.name} (Swarm "${swarm.title}")`,
  ];
  if (extraNote) {
    lines.push(extraNote, "");
  }
  if (formatted) {
    lines.push(`New messages posted since your last turn:`, "", formatted, "");
  }
  lines.push(
    `Continue your work or respond to the messages above. Remember to post updates via \`swarm_board(action="post", message="...")\` and \`@mention\` whoever needs to know (e.g., \`@${member.spawnedBy || "coordinator"}\`).`,
  );
  return lines.join("\n");
}

export class WorkerRuntimeManager {
  private activeProcesses = new Map<string, ChildProcess>(); // key: `${swarmId}:${memberName}`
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

  public stopProcess(swarmId: string, memberName: string): boolean {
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
    return true;
  }

  public stopAll(): void {
    for (const [key, child] of this.activeProcesses.entries()) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.activeProcesses.delete(key);
    }
  }

  public enqueueOrWakeWorker(
    swarmId: string,
    memberName: string,
    messageId: number,
  ): void {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) return;
    const member = swarm.members[memberName];
    if (!member || member.role !== "worker" || member.state === "killed") return;

    const pending = Array.from(new Set([...member.pendingMentions, messageId]));
    this.store.updateMember(swarmId, memberName, { pendingMentions: pending });

    if (member.state === "working" || this.isRunning(swarmId, memberName)) {
      // Will be drained automatically when the current turn finishes
      return;
    }

    const updated = this.store.requireSwarm(swarmId).members[memberName];
    const unread = this.store.readMessages(swarmId, {
      sinceId: updated.lastReadMessageId,
    });
    const toDeliver =
      unread.length > 0
        ? unread
        : this.store.readMessages(swarmId, { limit: 5 });

    this.launchTurn({
      swarmId,
      memberName,
      hubUrl: this.hubUrl,
      trigger: { kind: "mention", messages: toDeliver },
    });
  }

  public launchTurn(options: RunWorkerOptions): void {
    const { swarmId, memberName, trigger } = options;
    const hubUrl = options.hubUrl || this.hubUrl;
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
      prompt = buildWakeupPrompt(swarm, member, trigger.messages);
      if (member.sessionId) {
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

    if (mode === "resume" && targetSessionId) {
      args.push("resume");
      if (member.model) args.push("-m", member.model);
      args.push(
        "--json",
        "--skip-git-repo-check",
        "-c",
        `sandbox_mode="${member.sandbox}"`,
        "-c",
        'approval_policy="never"',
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
        "-c",
        'approval_policy="never"',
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
        "-c",
        'approval_policy="never"',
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
      text: `Starting ${mode} turn #${member.turnCount + 1} (${member.model || "default model"}) in ${member.workspacePath}`,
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

    // Write prompt to stdin and close stdin so codex exec proceeds immediately
    if (child.stdin) {
      child.stdin.write(prompt);
      child.stdin.end();
    }

    let capturedSessionId = member.sessionId;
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
        // Worker was explicitly killed while running
        return;
      }

      // Prefer -o output-last-message file if present and non-empty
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

      const nextState = errorText && !capturedSessionId ? "stopped" : "waiting";
      this.store.updateMember(swarmId, memberName, {
        state: nextState,
        pid: null,
        sessionId: capturedSessionId,
        lastError: errorText,
        lastSummary: lastAssistantText ? lastAssistantText.slice(0, 1000) : currentMember.lastSummary,
      });

      // Safety net: if worker produced output or errored and did not post to the board during this turn,
      // auto-post its summary so the coordinator / parent never misses its result.
      const boardAfterTurnCount = this.store
        .readMessages(swarmId)
        .filter((m) => m.author === memberName).length;

      const parentTarget = currentMember.spawnedBy || "coordinator";
      if (boardAfterTurnCount === boardBeforeTurnCount) {
        if (errorText) {
          this.store.postMessage(swarmId, {
            author: memberName,
            kind: "auto_report",
            content: `@${parentTarget} Turn failed: ${errorText}${lastAssistantText ? `\n\nLast output:\n${lastAssistantText}` : ""}`,
          });
        } else if (lastAssistantText) {
          const trimmedReport =
            lastAssistantText.length > 4000
              ? lastAssistantText.slice(0, 4000) + "\n... [truncated]"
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
          // Also route any @mentions inside the auto-posted summary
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

      // Drain any mentions that arrived while this worker was busy!
      const refreshed = this.store.getSwarm(swarmId)?.members[memberName];
      if (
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
    };

    child.on("error", (err) => finalize(1, null, err));
    child.on("close", (code, signal) => finalize(code, signal));
  }
}

function extractTextFromCodexEvent(evt: Record<string, unknown>): string | null {
  // Handle common Codex CLI JSONL event formats:
  // 1. { type: "item.completed", item: { type: "agent_message", text: "..." } }
  if (evt.type === "item.completed" && evt.item && typeof evt.item === "object") {
    const item = evt.item as Record<string, unknown>;
    if (
      (item.type === "agent_message" || item.type === "message" || item.type === "assistant_message") &&
      typeof item.text === "string"
    ) {
      return item.text;
    }
    if (Array.isArray(item.content)) {
      const parts = item.content
        .map((c) => (c && typeof c === "object" && typeof (c as Record<string, unknown>).text === "string" ? (c as Record<string, unknown>).text : ""))
        .filter(Boolean);
      if (parts.length > 0) return parts.join("\n");
    }
  }
  // 2. { type: "agent_message", text / message: "..." }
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
  if (evt.item && typeof evt.item === "object") {
    const item = evt.item as Record<string, unknown>;
    const itemType = typeof item.type === "string" ? item.type : "item";
    if (typeof item.command === "string") {
      return `${type} [${itemType}]: ${item.command}`;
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
