import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getWorkspacesDir } from "./paths.js";
import {
  MemberRecord,
  MergeWorkspaceResult,
  WorkspaceDiffResult,
  WorkspaceMode,
} from "./types.js";

const execFileAsync = promisify(execFile);

const MAX_PATCH_BYTES = 60_000;

async function runGit(
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? (err instanceof Error ? err.message : String(err)),
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

export async function detectGitRoot(cwd: string): Promise<string | null> {
  const resolved = path.resolve(cwd);
  if (!fs.existsSync(resolved)) return null;
  const res = await runGit(["rev-parse", "--show-toplevel"], resolved);
  if (res.exitCode !== 0) return null;
  const root = res.stdout.trim();
  return root.length > 0 ? root : null;
}

export async function getHeadCommit(repoPath: string): Promise<string | null> {
  const res = await runGit(["rev-parse", "--verify", "HEAD"], repoPath);
  if (res.exitCode !== 0) return null;
  return res.stdout.trim() || null;
}

export interface PreparedWorkspace {
  workspacePath: string;
  baseCommit: string | null;
  gitBranch: string | null;
}

export async function prepareWorkspace(params: {
  swarmId: string;
  workerName: string;
  mode: WorkspaceMode;
  sourceWorkspacePath: string;
}): Promise<PreparedWorkspace> {
  const sourceResolved = path.resolve(params.sourceWorkspacePath);

  if (params.mode === "inherit") {
    const gitRoot = await detectGitRoot(sourceResolved);
    const baseCommit = gitRoot ? await getHeadCommit(sourceResolved) : null;
    return {
      workspacePath: sourceResolved,
      baseCommit,
      gitBranch: null,
    };
  }

  const gitRoot = await detectGitRoot(sourceResolved);
  if (!gitRoot) {
    throw new Error(
      `workspace="${params.mode}" requires a Git repository, but "${sourceResolved}" is not inside a Git repo. Use workspace="inherit" or initialize Git first.`,
    );
  }

  const baseCommit = await getHeadCommit(sourceResolved);
  if (!baseCommit) {
    throw new Error(
      `workspace="${params.mode}" requires at least one commit in Git repo "${gitRoot}" (HEAD is unborn). Make an initial commit or use workspace="inherit".`,
    );
  }

  const workspacesDir = getWorkspacesDir(params.swarmId);
  fs.mkdirSync(workspacesDir, { recursive: true });
  const targetPath = path.join(workspacesDir, params.workerName);
  if (fs.existsSync(targetPath)) {
    fs.rmSync(targetPath, { recursive: true, force: true });
  }

  const shortSwarm = params.swarmId.replace(/^swarm-/, "").slice(0, 10);
  const branchName = `swarm/${shortSwarm}/${params.workerName}`;

  if (params.mode === "share") {
    // Delete stale local branch of the exact same swarm-scoped name if it exists
    await runGit(["branch", "-D", branchName], gitRoot);
    const addRes = await runGit(
      ["worktree", "add", "-b", branchName, targetPath, baseCommit],
      gitRoot,
    );
    if (addRes.exitCode !== 0) {
      throw new Error(
        `Failed to create git worktree at "${targetPath}": ${addRes.stderr.trim() || addRes.stdout.trim()}`,
      );
    }
    return {
      workspacePath: targetPath,
      baseCommit,
      gitBranch: branchName,
    };
  }

  // mode === "branch": completely isolated clone
  const cloneRes = await runGit(
    ["clone", "--no-hardlinks", gitRoot, targetPath],
    workspacesDir,
  );
  if (cloneRes.exitCode !== 0) {
    throw new Error(
      `Failed to clone git repo to "${targetPath}": ${cloneRes.stderr.trim() || cloneRes.stdout.trim()}`,
    );
  }
  const checkoutRes = await runGit(
    ["checkout", "-b", branchName, baseCommit],
    targetPath,
  );
  if (checkoutRes.exitCode !== 0) {
    // Fallback if baseCommit isn't reachable via default clone ref
    const fallback = await runGit(["checkout", "-b", branchName], targetPath);
    if (fallback.exitCode !== 0) {
      throw new Error(
        `Failed to create branch "${branchName}" in clone: ${fallback.stderr.trim()}`,
      );
    }
  }
  const cloneHead = await getHeadCommit(targetPath);
  return {
    workspacePath: targetPath,
    baseCommit: cloneHead ?? baseCommit,
    gitBranch: branchName,
  };
}

export async function cleanupWorkspace(params: {
  swarmId: string;
  mode: WorkspaceMode;
  workspacePath: string;
  gitRoot: string | null;
  gitBranch: string | null;
}): Promise<void> {
  if (params.mode === "inherit") {
    // Never delete the inherited main workspace
    return;
  }

  const expectedPrefix = path.resolve(getWorkspacesDir(params.swarmId)) + path.sep;
  const resolvedTarget = path.resolve(params.workspacePath);
  if (!resolvedTarget.startsWith(expectedPrefix)) {
    throw new Error(
      `Refusing to delete workspace outside swarm directory: "${resolvedTarget}"`,
    );
  }

  if (params.mode === "share" && params.gitRoot && fs.existsSync(params.gitRoot)) {
    await runGit(["worktree", "remove", "--force", resolvedTarget], params.gitRoot);
    await runGit(["worktree", "prune"], params.gitRoot);
    if (params.gitBranch && params.gitBranch.startsWith("swarm/")) {
      await runGit(["branch", "-D", params.gitBranch], params.gitRoot);
    }
  }

  if (fs.existsSync(resolvedTarget)) {
    fs.rmSync(resolvedTarget, { recursive: true, force: true });
  }
}

export async function inspectWorkspaceDiff(
  member: MemberRecord,
): Promise<WorkspaceDiffResult> {
  if (!fs.existsSync(member.workspacePath)) {
    return {
      member: member.name,
      workspaceMode: member.workspaceMode,
      workspacePath: member.workspacePath,
      gitBranch: member.gitBranch,
      baseCommit: member.baseCommit,
      isGitRepo: false,
      statusShort: "(workspace no longer exists on disk)",
      diffStat: "",
      diffPatch: "",
      commitsAhead: [],
      dirtyFilesCount: 0,
    };
  }

  const gitRoot = await detectGitRoot(member.workspacePath);
  if (!gitRoot) {
    return {
      member: member.name,
      workspaceMode: member.workspaceMode,
      workspacePath: member.workspacePath,
      gitBranch: member.gitBranch,
      baseCommit: member.baseCommit,
      isGitRepo: false,
      statusShort: "(not a git repository)",
      diffStat: "",
      diffPatch: "",
      commitsAhead: [],
      dirtyFilesCount: 0,
    };
  }

  const statusRes = await runGit(["status", "--short"], member.workspacePath);
  const statusShort = statusRes.stdout.trim();
  const dirtyFilesCount = statusShort ? statusShort.split("\n").length : 0;

  let commitsAhead: string[] = [];
  if (member.baseCommit) {
    const logRes = await runGit(
      ["log", "--oneline", `${member.baseCommit}..HEAD`],
      member.workspacePath,
    );
    if (logRes.exitCode === 0 && logRes.stdout.trim()) {
      commitsAhead = logRes.stdout.trim().split("\n");
    }
  }

  const diffTarget = member.baseCommit ?? "HEAD";
  const statRes = await runGit(["diff", "--stat", diffTarget], member.workspacePath);
  const patchRes = await runGit(["diff", diffTarget], member.workspacePath);

  let diffPatch = patchRes.stdout;
  if (Buffer.byteLength(diffPatch, "utf8") > MAX_PATCH_BYTES) {
    diffPatch =
      diffPatch.slice(0, MAX_PATCH_BYTES) +
      `\n... [diff truncated at ${MAX_PATCH_BYTES} bytes]`;
  }

  return {
    member: member.name,
    workspaceMode: member.workspaceMode,
    workspacePath: member.workspacePath,
    gitBranch: member.gitBranch,
    baseCommit: member.baseCommit,
    isGitRepo: true,
    statusShort,
    diffStat: statRes.stdout.trim(),
    diffPatch,
    commitsAhead,
    dirtyFilesCount,
  };
}

export async function mergeWorkerWorkspace(params: {
  member: MemberRecord;
  targetCwd: string;
  dryRun?: boolean;
}): Promise<MergeWorkspaceResult> {
  const { member, targetCwd, dryRun = false } = params;
  if (member.workspaceMode === "inherit") {
    return {
      member: member.name,
      strategy: "patch",
      applied: false,
      dryRun,
      summary: `Worker "${member.name}" uses workspace="inherit" and edits the main workspace directly; no merge needed.`,
      conflicts: [],
      details: "",
    };
  }

  if (!fs.existsSync(member.workspacePath)) {
    throw new Error(`Workspace for "${member.name}" does not exist: ${member.workspacePath}`);
  }

  const diffTarget = member.baseCommit ?? "HEAD";
  const statusRes = await runGit(["status", "--short"], member.workspacePath);
  const hasDirty = statusRes.stdout.trim().length > 0;
  const logRes = member.baseCommit
    ? await runGit(["log", "--oneline", `${member.baseCommit}..HEAD`], member.workspacePath)
    : { stdout: "", exitCode: 0 };
  const hasCommits = logRes.stdout.trim().length > 0;

  // Prefer git merge when share worktree has clean commits and no uncommitted changes
  if (member.workspaceMode === "share" && member.gitBranch && hasCommits && !hasDirty) {
    if (dryRun) {
      const checkRes = await runGit(
        ["merge-tree", "--write-tree", "HEAD", member.gitBranch],
        targetCwd,
      );
      if (checkRes.exitCode === 0) {
        return {
          member: member.name,
          strategy: "merge",
          applied: false,
          dryRun: true,
          summary: `Dry-run clean: branch "${member.gitBranch}" can merge cleanly into "${targetCwd}".`,
          conflicts: [],
          details: logRes.stdout.trim(),
        };
      }
      return {
        member: member.name,
        strategy: "merge",
        applied: false,
        dryRun: true,
        summary: `Dry-run detected merge conflicts for branch "${member.gitBranch}".`,
        conflicts: (checkRes.stdout + "\n" + checkRes.stderr)
          .split("\n")
          .filter((l) => l.includes("CONFLICT") || l.trim().length > 0)
          .slice(0, 20),
        details: checkRes.stdout + checkRes.stderr,
      };
    }

    const mergeRes = await runGit(
      ["merge", "--no-edit", member.gitBranch],
      targetCwd,
    );
    if (mergeRes.exitCode !== 0) {
      return {
        member: member.name,
        strategy: "merge",
        applied: false,
        dryRun: false,
        summary: `Merge of "${member.gitBranch}" had conflicts or failed.`,
        conflicts: (mergeRes.stdout + "\n" + mergeRes.stderr)
          .split("\n")
          .filter((l) => l.includes("CONFLICT")),
        details: (mergeRes.stdout + "\n" + mergeRes.stderr).trim(),
      };
    }
    return {
      member: member.name,
      strategy: "merge",
      applied: true,
      dryRun: false,
      summary: `Merged branch "${member.gitBranch}" cleanly into "${targetCwd}".`,
      conflicts: [],
      details: mergeRes.stdout.trim(),
    };
  }

  // Fallback / general strategy: generate unified patch from baseCommit (plus untracked files check)
  // Stage untracked files temporarily using git diff --no-index or note untracked files
  const untrackedRes = await runGit(
    ["ls-files", "--others", "--exclude-standard"],
    member.workspacePath,
  );
  const untrackedFiles = untrackedRes.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  const patchRes = await runGit(["diff", "--binary", diffTarget], member.workspacePath);
  const patchText = patchRes.stdout;

  if (!patchText.trim() && untrackedFiles.length === 0) {
    return {
      member: member.name,
      strategy: "patch",
      applied: false,
      dryRun,
      summary: `No file changes detected in "${member.name}"'s workspace.`,
      conflicts: [],
      details: "",
    };
  }

  const tmpPatch = path.join(
    getWorkspacesDir("tmp-patches"),
    `merge-${member.name}-${Date.now()}.patch`,
  );
  fs.mkdirSync(path.dirname(tmpPatch), { recursive: true });
  fs.writeFileSync(tmpPatch, patchText, "utf8");

  try {
    if (patchText.trim()) {
      const checkArgs = ["apply", "--check", "--3way", tmpPatch];
      const checkRes = await runGit(checkArgs, targetCwd);
      if (checkRes.exitCode !== 0) {
        return {
          member: member.name,
          strategy: "patch",
          applied: false,
          dryRun,
          summary: `Patch check failed for "${member.name}". Resolve conflicts manually or commit cleanly on the branch.`,
          conflicts: [checkRes.stderr.trim()],
          details: checkRes.stderr.trim(),
        };
      }
      if (!dryRun) {
        const applyRes = await runGit(["apply", "--3way", tmpPatch], targetCwd);
        if (applyRes.exitCode !== 0) {
          return {
            member: member.name,
            strategy: "patch",
            applied: false,
            dryRun: false,
            summary: `Patch apply failed for "${member.name}".`,
            conflicts: [applyRes.stderr.trim()],
            details: applyRes.stderr.trim(),
          };
        }
      }
    }

    // Copy untracked files if not dryRun
    const copiedUntracked: string[] = [];
    for (const relPath of untrackedFiles) {
      const src = path.join(member.workspacePath, relPath);
      const dst = path.join(targetCwd, relPath);
      if (!dryRun) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
      copiedUntracked.push(relPath);
    }

    return {
      member: member.name,
      strategy: "patch",
      applied: !dryRun,
      dryRun,
      summary: dryRun
        ? `Dry-run clean: patch applies cleanly${copiedUntracked.length ? ` + ${copiedUntracked.length} new untracked file(s)` : ""}.`
        : `Applied changes from "${member.name}" into "${targetCwd}"${copiedUntracked.length ? ` (including ${copiedUntracked.length} new file(s))` : ""}.`,
      conflicts: [],
      details: copiedUntracked.length
        ? `New files: ${copiedUntracked.join(", ")}`
        : "Tracked patch applied cleanly.",
    };
  } finally {
    if (fs.existsSync(tmpPatch)) {
      fs.unlinkSync(tmpPatch);
    }
  }
}
