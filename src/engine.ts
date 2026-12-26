import {
  detectDefaultCodexModel,
  findLatestCodexSessionId,
  loadCodexModels,
  resolveModelSlug,
} from "./models.js";
import { WorkerRuntimeManager } from "./runner.js";
import { SwarmStore } from "./store.js";
import {
  BoardMessage,
  CodexModelInfo,
  emptyTokenUsage,
  MemberRecord,
  MergeWorkspaceResult,
  ReasoningEffort,
  SandboxMode,
  SwarmBudgetConfig,
  SwarmEvent,
  SwarmState,
  validateWorkerName,
  WorkerLogEntry,
  WorkspaceDiffResult,
  WorkspaceMode,
} from "./types.js";
import {
  cleanupWorkspace,
  detectGitRoot,
  inspectWorkspaceDiff,
  mergeWorkerWorkspace,
  prepareWorkspace,
} from "./workspace.js";

export interface CallerContext {
  swarmId?: string;
  member: string;
  cwd: string;
}

export interface AddWorkerInput {
  name: string;
  brief: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  compactTokenLimit?: number;
  maxTurns?: number;
  workspace?: WorkspaceMode;
  fork?: string;
  n?: number;
  tasks?: string[];
  sandbox?: SandboxMode;
}

export interface ConfigureBudgetInput {
  maxConcurrency?: number | null;
  defaultReasoningEffort?: ReasoningEffort;
  defaultCompactTokenLimit?: number;
  defaultMaxTurns?: number;
  maxSwarmOutputTokens?: number | null;
  maxSwarmUncachedInputTokens?: number | null;
}

export interface SwitchModelInput {
  name?: string;
  model: string;
  reason?: string;
}

export interface WaitBoardInput {
  sinceId?: number;
  timeoutSec?: number;
  mentionsOnly?: boolean;
  waitForWorkers?: string[];
  waitForAllIdle?: boolean;
}

export class SwarmEngine {
  constructor(
    public readonly store: SwarmStore,
    public readonly runtime: WorkerRuntimeManager,
  ) {}

  public async resolveSwarm(
    ctx: CallerContext,
    options?: { createIfMissing?: boolean; title?: string; forceNew?: boolean },
  ): Promise<SwarmState> {
    if (ctx.swarmId) {
      const existing = this.store.getSwarm(ctx.swarmId);
      if (existing) return existing;
      if (!options?.createIfMissing) {
        throw new Error(`Swarm "${ctx.swarmId}" does not exist.`);
      }
    }
    if (!options?.forceNew) {
      const byCwd = this.store.findActiveSwarmByCwd(ctx.cwd);
      if (byCwd) return byCwd;
    }
    if (!options?.createIfMissing) {
      throw new Error(
        `No active swarm found for "${ctx.cwd}". Start one with swarm(action="title", ...) or swarm(action="add", ...).`,
      );
    }
    const gitRoot = await detectGitRoot(ctx.cwd);
    const defaultModel = detectDefaultCodexModel();
    return this.store.getOrCreateSwarm({
      swarmId: ctx.swarmId,
      rootCwd: ctx.cwd,
      gitRoot,
      title: options.title,
      coordinatorModel: defaultModel,
      forceNew: options.forceNew,
    });
  }

  public async setTitle(
    ctx: CallerContext,
    title: string,
    forceNew = false,
  ): Promise<SwarmState> {
    if (ctx.member !== "coordinator") {
      throw new Error(
        `Permission denied: only "coordinator" may set the swarm title (caller is "${ctx.member}").`,
      );
    }
    if (!title || !title.trim()) {
      throw new Error("Title must be a non-empty string.");
    }
    const swarm = await this.resolveSwarm(ctx, {
      createIfMissing: true,
      title: title.trim(),
      forceNew,
    });
    return this.store.setTitle(swarm.id, title.trim());
  }

  public async configureBudget(
    ctx: CallerContext,
    input: ConfigureBudgetInput,
  ): Promise<SwarmState> {
    if (ctx.member !== "coordinator") {
      throw new Error(
        `Permission denied: only "coordinator" may configure swarm budget/concurrency (caller is "${ctx.member}").`,
      );
    }
    const swarm = await this.resolveSwarm(ctx, { createIfMissing: true });
    const patch: Partial<SwarmBudgetConfig> = {};
    if (input.maxConcurrency !== undefined) {
      if (input.maxConcurrency === null || input.maxConcurrency === 0) {
        patch.maxConcurrency = null;
      } else if (!Number.isInteger(input.maxConcurrency) || input.maxConcurrency < 1) {
        throw new Error("`maxConcurrency` must be an integer >= 1, 0, or null (unlimited).");
      } else {
        patch.maxConcurrency = input.maxConcurrency;
      }
    }
    if (input.defaultReasoningEffort !== undefined) {
      patch.defaultReasoningEffort = input.defaultReasoningEffort;
    }
    if (input.defaultCompactTokenLimit !== undefined) {
      if (!Number.isInteger(input.defaultCompactTokenLimit) || input.defaultCompactTokenLimit < 32_000) {
        throw new Error("`defaultCompactTokenLimit` must be an integer >= 32000.");
      }
      patch.defaultCompactTokenLimit = input.defaultCompactTokenLimit;
    }
    if (input.defaultMaxTurns !== undefined) {
      if (!Number.isInteger(input.defaultMaxTurns) || input.defaultMaxTurns < 0) {
        throw new Error("`defaultMaxTurns` must be an integer >= 0 (0 = unlimited).");
      }
      patch.defaultMaxTurns = input.defaultMaxTurns;
    }
    if (input.maxSwarmOutputTokens !== undefined) {
      patch.maxSwarmOutputTokens = input.maxSwarmOutputTokens;
    }
    if (input.maxSwarmUncachedInputTokens !== undefined) {
      patch.maxSwarmUncachedInputTokens = input.maxSwarmUncachedInputTokens;
    }
    return this.store.updateBudget(swarm.id, patch);
  }

  public listModels(all = false): {
    defaultModel: string | null;
    models: CodexModelInfo[];
  } {
    return {
      defaultModel: detectDefaultCodexModel(),
      models: loadCodexModels(all),
    };
  }

  public async getStatus(ctx: CallerContext): Promise<{
    swarm: SwarmState | null;
    recentMessagesCount: number;
    latestMessageId: number;
  }> {
    let swarm: SwarmState | undefined;
    if (ctx.swarmId) {
      swarm = this.store.getSwarm(ctx.swarmId);
    } else {
      swarm = this.store.findActiveSwarmByCwd(ctx.cwd);
    }
    if (!swarm) {
      return { swarm: null, recentMessagesCount: 0, latestMessageId: 0 };
    }
    const messages = this.store.readMessages(swarm.id);
    return {
      swarm,
      recentMessagesCount: messages.length,
      latestMessageId: messages.length ? messages[messages.length - 1].id : 0,
    };
  }

  public async addWorkers(
    ctx: CallerContext,
    input: AddWorkerInput,
  ): Promise<{
    swarm: SwarmState;
    added: MemberRecord[];
    messages: BoardMessage[];
  }> {
    if (!input.brief || !input.brief.trim()) {
      throw new Error("A non-empty `brief` is required when adding a worker.");
    }
    if (input.n !== undefined && input.tasks !== undefined && input.tasks.length > 0) {
      throw new Error("Specify either `n` or `tasks`, not both.");
    }
    if (input.n !== undefined && (!Number.isInteger(input.n) || input.n < 1 || input.n > 32)) {
      throw new Error("`n` must be an integer between 1 and 32.");
    }
    if (input.tasks !== undefined && input.tasks.length === 0) {
      throw new Error("`tasks` must be a non-empty array when provided.");
    }

    const swarm = await this.resolveSwarm(ctx, {
      createIfMissing: ctx.member === "coordinator",
    });

    const callerMember = swarm.members[ctx.member];
    if (!callerMember) {
      throw new Error(`Caller "${ctx.member}" is not a registered member of swarm ${swarm.id}.`);
    }
    if (callerMember.state === "killed") {
      throw new Error(`Caller "${ctx.member}" is killed and cannot add workers.`);
    }

    // Build target worker descriptors
    const targets: Array<{ name: string; taskSlice: string | null }> = [];
    if (input.tasks && input.tasks.length > 0) {
      for (let i = 0; i < input.tasks.length; i++) {
        targets.push({
          name: `${input.name}-${i + 1}`,
          taskSlice: input.tasks[i],
        });
      }
    } else if (input.n && input.n > 1) {
      for (let i = 1; i <= input.n; i++) {
        targets.push({
          name: `${input.name}-${i}`,
          taskSlice: null,
        });
      }
    } else {
      targets.push({ name: input.name, taskSlice: null });
    }

    // Atomic pre-validation of all names
    for (const t of targets) {
      const check = validateWorkerName(t.name);
      if (!check.ok) {
        throw new Error(check.error);
      }
      if (swarm.members[t.name]) {
        const existingState = swarm.members[t.name].state;
        throw new Error(
          `Worker "${t.name}" already exists (state: ${existingState}). Killed workers cannot be revived under the same name — pick a new name.`,
        );
      }
    }

    // Resolve model
    let resolvedModel: string | null = callerMember.model ?? null;
    if (input.model && input.model.trim()) {
      resolvedModel = resolveModelSlug(input.model).slug;
    }

    // Resolve fork session
    let forkSessionId: string | null = null;
    if (input.fork && input.fork.trim()) {
      const forkName = input.fork.trim();
      if (forkName === "coordinator") {
        forkSessionId =
          swarm.members.coordinator?.sessionId ?? findLatestCodexSessionId();
        if (!forkSessionId) {
          throw new Error(
            'Cannot fork from "coordinator": no persisted Codex session ID was found.',
          );
        }
      } else {
        const source = swarm.members[forkName];
        if (!source) {
          throw new Error(`Cannot fork from unknown member "${forkName}".`);
        }
        if (!source.sessionId) {
          throw new Error(
            `Cannot fork from "${forkName}": member does not have a Codex session ID yet (wait for it to start its first turn).`,
          );
        }
        forkSessionId = source.sessionId;
      }
    }

    const mode: WorkspaceMode = input.workspace ?? "inherit";
    const sandbox: SandboxMode = input.sandbox ?? "workspace-write";
    const reasoningEffort: ReasoningEffort =
      input.reasoningEffort ?? swarm.budget.defaultReasoningEffort;
    const compactTokenLimit =
      input.compactTokenLimit && input.compactTokenLimit >= 32_000
        ? Math.floor(input.compactTokenLimit)
        : swarm.budget.defaultCompactTokenLimit;
    const maxTurns =
      input.maxTurns !== undefined && input.maxTurns >= 0
        ? Math.floor(input.maxTurns)
        : swarm.budget.defaultMaxTurns;
    const added: MemberRecord[] = [];
    const postedMessages: BoardMessage[] = [];

    for (const t of targets) {
      const prepared = await prepareWorkspace({
        swarmId: swarm.id,
        workerName: t.name,
        mode,
        sourceWorkspacePath: callerMember.workspacePath,
      });

      const now = new Date().toISOString();
      const record: MemberRecord = {
        name: t.name,
        role: "worker",
        spawnedBy: ctx.member,
        state: "waiting",
        model: resolvedModel,
        reasoningEffort,
        compactTokenLimit,
        maxTurns,
        workspaceMode: mode,
        workspacePath: prepared.workspacePath,
        baseCommit: prepared.baseCommit,
        gitBranch: prepared.gitBranch,
        sessionId: null,
        forkedFrom: input.fork?.trim() || null,
        brief: input.brief.trim(),
        taskSlice: t.taskSlice,
        sandbox,
        turnCount: 0,
        usage: emptyTokenUsage(),
        pendingMentions: [],
        lastReadMessageId: this.store.getLatestMessageId(swarm.id),
        lastError: null,
        lastSummary: null,
        pid: null,
        createdAt: now,
        updatedAt: now,
        killedAt: null,
      };

      this.store.addMember(swarm.id, record);
      added.push(record);

      const briefText = t.taskSlice
        ? `@${t.name} ${input.brief.trim()}\n\nAssigned slice: ${t.taskSlice}`
        : `@${t.name} ${input.brief.trim()}`;

      const msg = this.store.postMessage(swarm.id, {
        author: ctx.member,
        content: briefText,
        kind: "brief",
        extraMentions: [t.name],
      });
      postedMessages.push(msg);

      // Launch worker asynchronously
      this.runtime.launchTurn({
        swarmId: swarm.id,
        memberName: t.name,
        hubUrl: "",
        trigger: {
          kind: "initial",
          briefMessage: msg,
          forkSessionId,
        },
      });
    }

    return {
      swarm: this.store.requireSwarm(swarm.id),
      added: added.map((m) => this.store.requireSwarm(swarm.id).members[m.name]),
      messages: postedMessages,
    };
  }

  public async switchModel(
    ctx: CallerContext,
    input: SwitchModelInput,
  ): Promise<{
    member: MemberRecord;
    message: BoardMessage;
  }> {
    if (!input.model || !input.model.trim()) {
      throw new Error("A target `model` must be provided.");
    }
    const swarm = await this.resolveSwarm(ctx, { createIfMissing: false });
    const targetName = input.name?.trim() || ctx.member;
    const target = swarm.members[targetName];
    if (!target) {
      throw new Error(`Unknown member "${targetName}" in swarm ${swarm.id}.`);
    }

    // Permission check: coordinator can switch anyone; worker can switch itself or helpers it added
    if (ctx.member !== "coordinator") {
      const isSelf = targetName === ctx.member;
      const isOwnHelper = target.spawnedBy === ctx.member;
      if (!isSelf && !isOwnHelper) {
        throw new Error(
          `Permission denied: worker "${ctx.member}" may only switch model for itself or workers it added (target "${targetName}" was spawned by "${target.spawnedBy}").`,
        );
      }
    }

    if (target.state === "killed") {
      throw new Error(`Cannot switch model for killed worker "${targetName}".`);
    }
    if (target.role === "worker" && target.state === "working") {
      throw new Error(
        `Worker "${targetName}" is currently "working". Wait until it reaches "waiting" state before switching its model.`,
      );
    }

    const resolved = resolveModelSlug(input.model);
    const oldModel = target.model || "(default)";
    const updated = this.store.updateMember(swarm.id, targetName, {
      model: resolved.slug,
    });

    const reasonText = input.reason?.trim() ? ` Reason: ${input.reason.trim()}` : "";
    const msg = this.store.postMessage(swarm.id, {
      author: ctx.member,
      kind: "model_switch",
      content: `@${targetName} switched model from \`${oldModel}\` to \`${resolved.slug}\`.${reasonText}`,
      extraMentions: target.role === "worker" ? [targetName] : [],
    });

    if (target.role === "worker" && targetName !== ctx.member) {
      const unread = this.store.readMessages(swarm.id, {
        sinceId: updated.lastReadMessageId,
      });
      this.runtime.launchTurn({
        swarmId: swarm.id,
        memberName: targetName,
        hubUrl: "",
        trigger: {
          kind: "model_switch",
          newModel: resolved.slug,
          reason: input.reason?.trim(),
          messages: unread,
        },
      });
    }

    return {
      member: this.store.requireSwarm(swarm.id).members[targetName],
      message: msg,
    };
  }

  public async killWorker(
    ctx: CallerContext,
    name: string,
  ): Promise<{
    member: MemberRecord;
    message: BoardMessage;
    cleanedWorkspace: boolean;
  }> {
    if (!name || !name.trim()) {
      throw new Error("Worker `name` is required for kill.");
    }
    const swarm = await this.resolveSwarm(ctx, { createIfMissing: false });
    const target = swarm.members[name];
    if (!target) {
      throw new Error(`Unknown member "${name}" in swarm ${swarm.id}.`);
    }
    if (target.role === "coordinator") {
      throw new Error('Cannot kill "coordinator".');
    }

    // Permission check: coordinator may kill any worker; worker may kill ONLY workers it added
    if (ctx.member !== "coordinator" && target.spawnedBy !== ctx.member) {
      throw new Error(
        `Permission denied: worker "${ctx.member}" may only kill workers it added (target "${name}" was spawned by "${target.spawnedBy}").`,
      );
    }

    if (target.state === "killed") {
      throw new Error(`Worker "${name}" is already killed.`);
    }

    this.runtime.stopProcess(swarm.id, name);

    const now = new Date().toISOString();
    const updated = this.store.updateMember(swarm.id, name, {
      state: "killed",
      pid: null,
      pendingMentions: [],
      killedAt: now,
    });

    let cleanedWorkspace = false;
    if (target.workspaceMode !== "inherit") {
      await cleanupWorkspace({
        swarmId: swarm.id,
        mode: target.workspaceMode,
        workspacePath: target.workspacePath,
        gitRoot: swarm.gitRoot,
        gitBranch: target.gitBranch,
      });
      cleanedWorkspace = true;
    }

    const msg = this.store.postMessage(swarm.id, {
      author: "system",
      kind: "system",
      content: `Worker @${name} was permanently killed by @${ctx.member}${cleanedWorkspace ? ` (${target.workspaceMode} workspace removed)` : ""}.`,
    });

    return { member: updated, message: msg, cleanedWorkspace };
  }

  public async postToBoard(
    ctx: CallerContext,
    content: string,
    options?: { freshSession?: boolean },
  ): Promise<{
    message: BoardMessage;
    wokenWorkers: string[];
    queuedWorkers: string[];
  }> {
    if (!content || !content.trim()) {
      throw new Error("Board message `content` must not be empty.");
    }
    const swarm = await this.resolveSwarm(ctx, {
      createIfMissing: ctx.member === "coordinator",
    });

    const msg = this.store.postMessage(swarm.id, {
      author: ctx.member,
      content: content.trim(),
      kind: "post",
    });

    if (swarm.members[ctx.member]) {
      this.store.updateMember(swarm.id, ctx.member, {
        lastReadMessageId: msg.id,
      });
    }

    const targets = this.store.resolveWakeupTargets(
      swarm.id,
      ctx.member,
      msg.mentions,
    );
    const wokenWorkers: string[] = [];
    const queuedWorkers: string[] = [];

    for (const targetName of targets) {
      const m = this.store.requireSwarm(swarm.id).members[targetName];
      const wasBusy =
        m.state === "working" ||
        this.runtime.isRunning(swarm.id, targetName) ||
        this.runtime.isQueued(swarm.id, targetName);
      this.runtime.enqueueOrWakeWorker(swarm.id, targetName, msg.id, {
        freshSession: options?.freshSession,
      });
      if (wasBusy || this.runtime.isQueued(swarm.id, targetName)) {
        queuedWorkers.push(targetName);
      } else {
        wokenWorkers.push(targetName);
      }
    }

    return { message: msg, wokenWorkers, queuedWorkers };
  }

  public async readBoard(
    ctx: CallerContext,
    options?: { sinceId?: number; limit?: number; mentionsOnly?: boolean },
  ): Promise<{
    swarmId: string;
    messages: BoardMessage[];
    latestMessageId: number;
  }> {
    const swarm = await this.resolveSwarm(ctx, { createIfMissing: false });
    const messages = this.store.readMessages(swarm.id, {
      sinceId: options?.sinceId,
      limit: options?.limit,
      mentionFor: options?.mentionsOnly ? ctx.member : undefined,
    });
    const latestMessageId = this.store.getLatestMessageId(swarm.id);
    if (swarm.members[ctx.member] && latestMessageId > swarm.members[ctx.member].lastReadMessageId) {
      this.store.updateMember(swarm.id, ctx.member, {
        lastReadMessageId: latestMessageId,
      });
    }
    return { swarmId: swarm.id, messages, latestMessageId };
  }

  public async waitBoard(
    ctx: CallerContext,
    input: WaitBoardInput,
  ): Promise<{
    swarmId: string;
    wokeBy: "message" | "workers_idle" | "timeout";
    messages: BoardMessage[];
    latestMessageId: number;
    members: MemberRecord[];
  }> {
    const swarm = await this.resolveSwarm(ctx, { createIfMissing: false });
    const callerRecord = swarm.members[ctx.member];
    const sinceId =
      input.sinceId !== undefined
        ? input.sinceId
        : callerRecord?.lastReadMessageId ?? this.store.getLatestMessageId(swarm.id);
    const timeoutMs =
      Math.max(1, Math.min(300, input.timeoutSec ?? 60)) * 1000;

    const checkCondition = (): "message" | "workers_idle" | null => {
      const unread = this.store
        .readMessages(swarm.id, {
          sinceId,
          mentionFor: input.mentionsOnly ? ctx.member : undefined,
        })
        .filter((m) => m.author !== ctx.member);

      if (unread.length > 0 && !input.waitForAllIdle && !input.waitForWorkers?.length) {
        return "message";
      }

      const currentSwarm = this.store.requireSwarm(swarm.id);
      const isIdle = (name: string) => {
        const m = currentSwarm.members[name];
        if (!m) return true;
        return m.state !== "working" && !this.runtime.isQueued(swarm.id, name);
      };
      if (input.waitForWorkers && input.waitForWorkers.length > 0) {
        const allIdle = input.waitForWorkers.every((name) => isIdle(name));
        if (allIdle) return "workers_idle";
      } else if (input.waitForAllIdle) {
        const workers = Object.values(currentSwarm.members).filter(
          (m) => m.role === "worker" && m.state !== "killed",
        );
        if (workers.length > 0 && workers.every((m) => isIdle(m.name))) {
          return "workers_idle";
        }
      }

      if (unread.length > 0 && input.mentionsOnly) {
        return "message";
      }
      return null;
    };

    const immediate = checkCondition();
    if (immediate) {
      return this.buildWaitResult(swarm.id, ctx.member, sinceId, immediate);
    }

    return await new Promise((resolve) => {
      let settled = false;
      const onEvent = (evt: SwarmEvent) => {
        if (settled) return;
        if (evt.type !== "board_message" && evt.type !== "member_updated") return;
        const hit = checkCondition();
        if (hit) {
          settled = true;
          clearTimeout(timer);
          this.store.off(`swarm:${swarm.id}`, onEvent);
          resolve(this.buildWaitResult(swarm.id, ctx.member, sinceId, hit));
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.store.off(`swarm:${swarm.id}`, onEvent);
        resolve(this.buildWaitResult(swarm.id, ctx.member, sinceId, "timeout"));
      }, timeoutMs);

      this.store.on(`swarm:${swarm.id}`, onEvent);
    });
  }

  private buildWaitResult(
    swarmId: string,
    caller: string,
    sinceId: number,
    wokeBy: "message" | "workers_idle" | "timeout",
  ) {
    const swarm = this.store.requireSwarm(swarmId);
    const messages = this.store.readMessages(swarmId, { sinceId });
    const latestMessageId = this.store.getLatestMessageId(swarmId);
    if (swarm.members[caller] && latestMessageId > swarm.members[caller].lastReadMessageId) {
      this.store.updateMember(swarmId, caller, {
        lastReadMessageId: latestMessageId,
      });
    }
    return {
      swarmId,
      wokeBy,
      messages,
      latestMessageId,
      members: Object.values(swarm.members),
    };
  }

  public async inspectDiff(
    ctx: CallerContext,
    memberName: string,
  ): Promise<WorkspaceDiffResult> {
    const swarm = await this.resolveSwarm(ctx, { createIfMissing: false });
    const member = swarm.members[memberName];
    if (!member) {
      throw new Error(`Unknown member "${memberName}" in swarm ${swarm.id}.`);
    }
    return await inspectWorkspaceDiff(member);
  }

  public async mergeWorkspace(
    ctx: CallerContext,
    memberName: string,
    dryRun = false,
  ): Promise<MergeWorkspaceResult> {
    const swarm = await this.resolveSwarm(ctx, { createIfMissing: false });
    const target = swarm.members[memberName];
    if (!target) {
      throw new Error(`Unknown member "${memberName}" in swarm ${swarm.id}.`);
    }
    const callerMember = swarm.members[ctx.member];
    if (!callerMember) {
      throw new Error(`Unknown caller "${ctx.member}".`);
    }
    if (ctx.member !== "coordinator" && target.spawnedBy !== ctx.member) {
      throw new Error(
        `Permission denied: "${ctx.member}" may only merge workspaces of workers it added.`,
      );
    }
    return await mergeWorkerWorkspace({
      member: target,
      targetCwd: callerMember.workspacePath,
      dryRun,
    });
  }

  public async readWorkerLogs(
    ctx: CallerContext,
    memberName: string,
    limit = 80,
  ): Promise<WorkerLogEntry[]> {
    const swarm = await this.resolveSwarm(ctx, { createIfMissing: false });
    if (!swarm.members[memberName]) {
      throw new Error(`Unknown member "${memberName}" in swarm ${swarm.id}.`);
    }
    return this.store.readLogs(swarm.id, memberName, limit);
  }
}
