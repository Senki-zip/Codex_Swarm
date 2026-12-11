import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import {
  getBoardPath,
  getLogsDir,
  getMemberLogPath,
  getStateRoot,
  getSwarmDir,
  getSwarmsDir,
  getSwarmStatePath,
  getWorkspacesDir,
} from "./paths.js";
import {
  BoardMessage,
  defaultSwarmBudgetConfig,
  emptyTokenUsage,
  extractMentions,
  MemberRecord,
  SwarmBudgetConfig,
  SwarmEvent,
  SwarmState,
  TokenUsage,
  WorkerLogEntry,
} from "./types.js";

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

function appendJsonLine(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(data) + "\n", "utf8");
}

function readJsonLines<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const out: T[] = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // Skip corrupted trailing line on unclean shutdown
    }
  }
  return out;
}

export class SwarmStore extends EventEmitter {
  private swarms = new Map<string, SwarmState>();
  private boards = new Map<string, BoardMessage[]>();

  constructor() {
    super();
    this.setMaxListeners(200);
    fs.mkdirSync(getStateRoot(), { recursive: true });
    fs.mkdirSync(getSwarmsDir(), { recursive: true });
    this.loadAllFromDisk();
  }

  private emitEvent(event: SwarmEvent): void {
    this.emit("event", event);
    this.emit(`swarm:${event.swarmId}`, event);
  }

  private loadAllFromDisk(): void {
    const swarmsDir = getSwarmsDir();
    if (!fs.existsSync(swarmsDir)) return;
    for (const entry of fs.readdirSync(swarmsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const swarmId = entry.name;
      const statePath = getSwarmStatePath(swarmId);
      if (!fs.existsSync(statePath)) continue;
      try {
        const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as SwarmState;
        let dirty = false;
        // Backfill new budget/usage fields for swarms created by earlier versions
        if (!state.budget) {
          state.budget = defaultSwarmBudgetConfig();
          dirty = true;
        }
        if (!state.usage) {
          state.usage = emptyTokenUsage();
          dirty = true;
        }
        // Any worker that was 'working' before hub restart is now 'stopped' (revivable on mention)
        for (const member of Object.values(state.members)) {
          if (!member.usage) {
            member.usage = emptyTokenUsage();
            dirty = true;
          }
          if (!member.reasoningEffort) {
            member.reasoningEffort = state.budget.defaultReasoningEffort;
            dirty = true;
          }
          if (!member.compactTokenLimit) {
            member.compactTokenLimit = state.budget.defaultCompactTokenLimit;
            dirty = true;
          }
          if (!member.maxTurns) {
            member.maxTurns = state.budget.defaultMaxTurns;
            dirty = true;
          }
          if (member.role === "worker" && (member.state === "working" || member.pid !== null)) {
            member.state = "stopped";
            member.pid = null;
            member.updatedAt = new Date().toISOString();
            dirty = true;
          }
        }
        const messages = readJsonLines<BoardMessage>(getBoardPath(swarmId));
        if (messages.length > 0) {
          const maxId = Math.max(...messages.map((m) => m.id));
          if (state.nextMessageId <= maxId) {
            state.nextMessageId = maxId + 1;
            dirty = true;
          }
        }
        this.swarms.set(swarmId, state);
        this.boards.set(swarmId, messages);
        if (dirty) {
          atomicWriteJson(statePath, state);
        }
      } catch {
        // Ignore corrupt swarm directory
      }
    }
  }

  public listSwarms(): SwarmState[] {
    return Array.from(this.swarms.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  public getSwarm(swarmId: string): SwarmState | undefined {
    return this.swarms.get(swarmId);
  }

  public findActiveSwarmByCwd(rootCwd: string): SwarmState | undefined {
    const normalized = path.resolve(rootCwd);
    const matching = this.listSwarms().filter(
      (s) =>
        path.resolve(s.rootCwd) === normalized ||
        (s.gitRoot && path.resolve(s.gitRoot) === normalized),
    );
    return matching[0];
  }

  public createSwarm(params: {
    rootCwd: string;
    gitRoot: string | null;
    title?: string;
    coordinatorModel?: string | null;
    swarmId?: string;
  }): SwarmState {
    const now = new Date().toISOString();
    const shortRand = crypto.randomBytes(4).toString("hex");
    const id = params.swarmId || `swarm-${Date.now().toString(36)}-${shortRand}`;
    const resolvedCwd = path.resolve(params.rootCwd);
    const budget = defaultSwarmBudgetConfig();
    const coordinator: MemberRecord = {
      name: "coordinator",
      role: "coordinator",
      spawnedBy: null,
      state: "waiting",
      model: params.coordinatorModel ?? null,
      reasoningEffort: "inherit",
      compactTokenLimit: budget.defaultCompactTokenLimit,
      maxTurns: 0,
      workspaceMode: "inherit",
      workspacePath: resolvedCwd,
      baseCommit: null,
      gitBranch: null,
      sessionId: null,
      forkedFrom: null,
      brief: "Swarm coordinator",
      taskSlice: null,
      sandbox: "workspace-write",
      turnCount: 0,
      usage: emptyTokenUsage(),
      pendingMentions: [],
      lastReadMessageId: 0,
      lastError: null,
      lastSummary: null,
      pid: null,
      createdAt: now,
      updatedAt: now,
      killedAt: null,
    };

    const state: SwarmState = {
      id,
      title: params.title?.trim() || `Swarm (${path.basename(resolvedCwd)})`,
      rootCwd: resolvedCwd,
      gitRoot: params.gitRoot ? path.resolve(params.gitRoot) : null,
      createdAt: now,
      updatedAt: now,
      budget,
      usage: emptyTokenUsage(),
      members: { coordinator },
      nextMessageId: 1,
    };

    fs.mkdirSync(getSwarmDir(id), { recursive: true });
    fs.mkdirSync(getLogsDir(id), { recursive: true });
    fs.mkdirSync(getWorkspacesDir(id), { recursive: true });

    this.swarms.set(id, state);
    this.boards.set(id, []);
    this.persistState(id);
    this.emitEvent({
      type: "swarm_created",
      swarmId: id,
      timestamp: now,
      payload: state,
    });
    return state;
  }

  public getOrCreateSwarm(params: {
    swarmId?: string;
    rootCwd: string;
    gitRoot: string | null;
    title?: string;
    coordinatorModel?: string | null;
    forceNew?: boolean;
  }): SwarmState {
    if (params.swarmId) {
      const existing = this.swarms.get(params.swarmId);
      if (existing) return existing;
    }
    if (!params.forceNew && !params.swarmId) {
      const existingByCwd = this.findActiveSwarmByCwd(params.rootCwd);
      if (existingByCwd) return existingByCwd;
    }
    return this.createSwarm({
      rootCwd: params.rootCwd,
      gitRoot: params.gitRoot,
      title: params.title,
      coordinatorModel: params.coordinatorModel,
      swarmId: params.swarmId,
    });
  }

  public persistState(swarmId: string): void {
    const state = this.swarms.get(swarmId);
    if (!state) return;
    atomicWriteJson(getSwarmStatePath(swarmId), state);
  }

  public setTitle(swarmId: string, title: string): SwarmState {
    const state = this.requireSwarm(swarmId);
    state.title = title.trim();
    state.updatedAt = new Date().toISOString();
    this.persistState(swarmId);
    this.emitEvent({
      type: "swarm_updated",
      swarmId,
      timestamp: state.updatedAt,
      payload: { title: state.title },
    });
    return state;
  }

  public updateBudget(
    swarmId: string,
    patch: Partial<SwarmBudgetConfig>,
  ): SwarmState {
    const state = this.requireSwarm(swarmId);
    state.budget = { ...state.budget, ...patch };
    state.updatedAt = new Date().toISOString();
    this.persistState(swarmId);
    this.emitEvent({
      type: "swarm_updated",
      swarmId,
      timestamp: state.updatedAt,
      payload: { budget: state.budget },
    });
    return state;
  }

  public recordUsage(swarmId: string, memberName: string, delta: Partial<TokenUsage>): void {
    const state = this.swarms.get(swarmId);
    if (!state) return;
    const member = state.members[memberName];
    if (!member) return;

    const addIn = Math.max(0, delta.inputTokens ?? 0);
    const addCached = Math.max(0, delta.cachedInputTokens ?? 0);
    const addOut = Math.max(0, delta.outputTokens ?? 0);
    const addReason = Math.max(0, delta.reasoningOutputTokens ?? 0);
    if (addIn === 0 && addCached === 0 && addOut === 0 && addReason === 0) return;

    member.usage.inputTokens += addIn;
    member.usage.cachedInputTokens += addCached;
    member.usage.outputTokens += addOut;
    member.usage.reasoningOutputTokens += addReason;

    state.usage.inputTokens += addIn;
    state.usage.cachedInputTokens += addCached;
    state.usage.outputTokens += addOut;
    state.usage.reasoningOutputTokens += addReason;

    const now = new Date().toISOString();
    member.updatedAt = now;
    state.updatedAt = now;
    this.persistState(swarmId);
    this.emitEvent({
      type: "member_updated",
      swarmId,
      timestamp: now,
      payload: member,
    });
    this.emitEvent({
      type: "swarm_updated",
      swarmId,
      timestamp: now,
      payload: { usage: state.usage },
    });
  }

  public addMember(swarmId: string, member: MemberRecord): MemberRecord {
    const state = this.requireSwarm(swarmId);
    if (state.members[member.name]) {
      throw new Error(`Member "${member.name}" already exists in swarm ${swarmId}.`);
    }
    state.members[member.name] = member;
    state.updatedAt = new Date().toISOString();
    this.persistState(swarmId);
    this.emitEvent({
      type: "member_updated",
      swarmId,
      timestamp: state.updatedAt,
      payload: member,
    });
    return member;
  }

  public updateMember(
    swarmId: string,
    name: string,
    patch: Partial<MemberRecord>,
  ): MemberRecord {
    const state = this.requireSwarm(swarmId);
    const existing = state.members[name];
    if (!existing) {
      throw new Error(`Unknown member "${name}" in swarm ${swarmId}.`);
    }
    const updated: MemberRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    state.members[name] = updated;
    state.updatedAt = updated.updatedAt;
    this.persistState(swarmId);
    this.emitEvent({
      type: "member_updated",
      swarmId,
      timestamp: updated.updatedAt,
      payload: updated,
    });
    return updated;
  }

  public postMessage(
    swarmId: string,
    params: {
      author: string;
      content: string;
      kind?: BoardMessage["kind"];
      extraMentions?: string[];
    },
  ): BoardMessage {
    const state = this.requireSwarm(swarmId);
    const now = new Date().toISOString();
    const parsed = new Set<string>(extractMentions(params.content));
    for (const extra of params.extraMentions ?? []) {
      parsed.add(extra);
    }

    const message: BoardMessage = {
      id: state.nextMessageId++,
      swarmId,
      author: params.author,
      content: params.content,
      mentions: Array.from(parsed),
      kind: params.kind ?? "post",
      createdAt: now,
    };

    const list = this.boards.get(swarmId) ?? [];
    list.push(message);
    this.boards.set(swarmId, list);
    state.updatedAt = now;

    appendJsonLine(getBoardPath(swarmId), message);
    this.persistState(swarmId);

    this.emitEvent({
      type: "board_message",
      swarmId,
      timestamp: now,
      payload: message,
    });
    return message;
  }

  public readMessages(
    swarmId: string,
    options?: {
      sinceId?: number;
      limit?: number;
      mentionFor?: string;
    },
  ): BoardMessage[] {
    const all = this.boards.get(swarmId) ?? [];
    let filtered = all;
    if (options?.sinceId !== undefined && options.sinceId > 0) {
      filtered = filtered.filter((m) => m.id > options.sinceId!);
    }
    if (options?.mentionFor) {
      const target = options.mentionFor;
      filtered = filtered.filter(
        (m) => m.mentions.includes(target) || m.mentions.includes("all"),
      );
    }
    if (options?.limit !== undefined && options.limit > 0 && filtered.length > options.limit) {
      filtered = filtered.slice(filtered.length - options.limit);
    }
    return filtered;
  }

  public getLatestMessageId(swarmId: string): number {
    const list = this.boards.get(swarmId) ?? [];
    return list.length === 0 ? 0 : list[list.length - 1].id;
  }

  public resolveWakeupTargets(
    swarmId: string,
    author: string,
    mentions: string[],
  ): string[] {
    const state = this.requireSwarm(swarmId);
    const targets = new Set<string>();
    const includeAll = mentions.includes("all");

    for (const member of Object.values(state.members)) {
      if (member.role !== "worker") continue;
      if (member.state === "killed") continue;
      if (member.name === author) continue;
      if (includeAll || mentions.includes(member.name)) {
        targets.add(member.name);
      }
    }
    return Array.from(targets);
  }

  public appendLog(swarmId: string, entry: WorkerLogEntry): void {
    appendJsonLine(getMemberLogPath(swarmId, entry.member), entry);
    this.emitEvent({
      type: "worker_log",
      swarmId,
      timestamp: entry.timestamp,
      payload: entry,
    });
  }

  public readLogs(swarmId: string, member: string, limit = 100): WorkerLogEntry[] {
    const entries = readJsonLines<WorkerLogEntry>(getMemberLogPath(swarmId, member));
    if (limit > 0 && entries.length > limit) {
      return entries.slice(entries.length - limit);
    }
    return entries;
  }

  public requireSwarm(swarmId: string): SwarmState {
    const state = this.swarms.get(swarmId);
    if (!state) {
      throw new Error(`Swarm "${swarmId}" not found.`);
    }
    return state;
  }
}
