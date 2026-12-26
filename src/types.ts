export type WorkspaceMode = "inherit" | "share" | "branch";

export type WorkerState = "waiting" | "working" | "stopped" | "killed";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "inherit";

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export function emptyTokenUsage(): TokenUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
  };
}

export interface SwarmBudgetConfig {
  /** Maximum workers running `codex exec` concurrently (`null` = unlimited). */
  maxConcurrency: number | null;
  /** Default reasoning effort for newly spawned workers (default: "medium"). */
  defaultReasoningEffort: ReasoningEffort;
  /** Auto-compaction threshold passed via `-c model_auto_compact_token_limit` (default: 160000). */
  defaultCompactTokenLimit: number;
  /** Default max turns per worker before requiring explicit coordinator override (default: 6). */
  defaultMaxTurns: number;
  /** Optional hard cap on cumulative swarm output tokens (null = unlimited). */
  maxSwarmOutputTokens: number | null;
  /** Optional hard cap on cumulative swarm non-cached input tokens (null = unlimited). */
  maxSwarmUncachedInputTokens: number | null;
}

export function defaultSwarmBudgetConfig(): SwarmBudgetConfig {
  const envConc = Number(process.env.CODEX_SWARM_MAX_CONCURRENCY);
  const envCompact = Number(process.env.CODEX_SWARM_COMPACT_LIMIT);
  const envTurns = Number(process.env.CODEX_SWARM_MAX_TURNS);
  const envEffort = process.env.CODEX_SWARM_DEFAULT_EFFORT as ReasoningEffort | undefined;
  const validEfforts: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max", "inherit"];
  return {
    maxConcurrency: Number.isFinite(envConc) && envConc >= 1 ? Math.floor(envConc) : null,
    defaultReasoningEffort:
      envEffort && validEfforts.includes(envEffort) ? envEffort : "medium",
    defaultCompactTokenLimit:
      Number.isFinite(envCompact) && envCompact >= 32_000 ? Math.floor(envCompact) : 160_000,
    defaultMaxTurns: Number.isFinite(envTurns) && envTurns >= 1 ? Math.floor(envTurns) : 6,
    maxSwarmOutputTokens: null,
    maxSwarmUncachedInputTokens: null,
  };
}

export interface MemberRecord {
  name: string;
  role: "coordinator" | "worker";
  spawnedBy: string | null;
  state: WorkerState;
  model: string | null;
  reasoningEffort: ReasoningEffort;
  compactTokenLimit: number;
  maxTurns: number;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  baseCommit: string | null;
  gitBranch: string | null;
  sessionId: string | null;
  forkedFrom: string | null;
  brief: string;
  taskSlice: string | null;
  sandbox: SandboxMode;
  turnCount: number;
  usage: TokenUsage;
  pendingMentions: number[]; // board message IDs queued while working/throttled
  lastReadMessageId: number;
  lastError: string | null;
  lastSummary: string | null;
  pid: number | null;
  createdAt: string;
  updatedAt: string;
  killedAt: string | null;
}

export interface BoardMessage {
  id: number;
  swarmId: string;
  author: string;
  content: string;
  mentions: string[]; // parsed @names (including "all")
  kind: "brief" | "post" | "system" | "auto_report" | "model_switch";
  createdAt: string;
}

export interface SwarmState {
  id: string;
  title: string;
  rootCwd: string;
  gitRoot: string | null;
  createdAt: string;
  updatedAt: string;
  budget: SwarmBudgetConfig;
  usage: TokenUsage;
  members: Record<string, MemberRecord>;
  nextMessageId: number;
}

export interface WorkerLogEntry {
  timestamp: string;
  member: string;
  stream: "stdout" | "stderr" | "event" | "system";
  type?: string;
  text: string;
  raw?: unknown;
}

export interface CodexModelInfo {
  slug: string;
  displayName: string;
  description: string;
  visibility: string;
  priority: number;
  defaultReasoningLevel?: string;
  supportedReasoningLevels?: string[];
  suggested: boolean;
}

export interface HubInfo {
  pid: number;
  port: number;
  url: string;
  startedAt: string;
  version: string;
}

export interface SwarmEvent {
  type:
    | "swarm_updated"
    | "member_updated"
    | "board_message"
    | "worker_log"
    | "swarm_created";
  swarmId: string;
  timestamp: string;
  payload: unknown;
}

export interface WorkspaceDiffResult {
  member: string;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  gitBranch: string | null;
  baseCommit: string | null;
  isGitRepo: boolean;
  statusShort: string;
  diffStat: string;
  diffPatch: string;
  commitsAhead: string[];
  dirtyFilesCount: number;
}

export interface MergeWorkspaceResult {
  member: string;
  strategy: "merge" | "patch";
  applied: boolean;
  dryRun: boolean;
  summary: string;
  conflicts: string[];
  details: string;
}

const WORKER_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,23}$/;

export function validateWorkerName(name: string): { ok: true } | { ok: false; error: string } {
  if (!name || typeof name !== "string") {
    return { ok: false, error: "Worker name is required." };
  }
  if (!WORKER_NAME_REGEX.test(name)) {
    return {
      ok: false,
      error: `Invalid worker name "${name}". Must be lowercase, start with a-z or 0-9, and contain at most 24 characters of a-z, 0-9, -, _.`,
    };
  }
  if (name === "all" || name === "coordinator" || name.startsWith("coordinator-")) {
    return {
      ok: false,
      error: `Reserved worker name "${name}". Cannot be "all", "coordinator", or "coordinator-*".`,
    };
  }
  return { ok: true };
}

export function extractMentions(content: string): string[] {
  const found = new Set<string>();
  const regex = /(?:^|[^a-zA-Z0-9._-])@([a-z0-9][a-z0-9_-]{0,23})\b/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    found.add(match[1]);
  }
  return Array.from(found);
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function formatUsageSummary(u: TokenUsage): string {
  const uncached = Math.max(0, u.inputTokens - u.cachedInputTokens);
  const cachePct = u.inputTokens > 0 ? Math.round((u.cachedInputTokens / u.inputTokens) * 100) : 0;
  return `in=${formatTokenCount(u.inputTokens)} (uncached=${formatTokenCount(uncached)}, cache=${cachePct}%), out=${formatTokenCount(u.outputTokens)} (reasoning=${formatTokenCount(u.reasoningOutputTokens)})`;
}
