import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startSwarmHub, SwarmHubHandle } from "../hub/server.js";
import { extractMentions, validateWorkerName } from "../types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo Repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir });
}

function createMockCodexBin(dir: string, invocationsLog: string): string {
  const scriptPath = path.join(dir, "mock-codex.mjs");
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");

let outFile = null;
let model = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-o" && args[i + 1]) outFile = args[i + 1];
  if (args[i] === "-m" && args[i + 1]) model = args[i + 1];
}

const subMode = args[1] === "resume" ? "resume" : args[1] === "fork" ? "fork" : "exec";
const member = process.env.CODEX_SWARM_MEMBER || "unknown";
const cwd = process.env.CODEX_SWARM_CWD || process.cwd();

fs.appendFileSync(
  ${JSON.stringify(invocationsLog)},
  JSON.stringify({ member, subMode, model, args, cwd, stdinLen: stdin.length, stdinPreview: stdin.slice(0, 200) }) + "\\n",
  "utf8",
);

const sessionId = subMode === "resume" ? args[args.length - 2] : "sess-" + member + "-" + Date.now();
console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));

const assignmentSection = stdin.split("## Your Assignment")[1] || stdin;

// If brief instructs creating a file & committing, do it to test real git worktree/clone workflows
if (assignmentSection.includes("MAKE_SHARE_COMMIT")) {
  fs.writeFileSync(path.join(cwd, "feature-share.txt"), "hello from share worktree\\n", "utf8");
  execFileSync("git", ["add", "feature-share.txt"], { cwd });
  execFileSync("git", ["commit", "-m", "feat: add share file"], { cwd });
}
if (assignmentSection.includes("MAKE_BRANCH_EDIT")) {
  fs.writeFileSync(path.join(cwd, "feature-branch.txt"), "hello from branch clone\\n", "utf8");
}

if (assignmentSection.includes("SIMULATE_FAIL")) {
  console.error("simulated websocket disconnect");
  process.exit(1);
}

const reply = \`Completed \${subMode} turn for @\${member} using model=\${model || "default"}\`;
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: reply } }));
console.log(JSON.stringify({
  type: "turn.completed",
  usage: {
    input_tokens: 12000,
    cached_input_tokens: 8000,
    output_tokens: 500,
    reasoning_output_tokens: 120,
  },
}));
if (outFile) {
  fs.writeFileSync(outFile, reply, "utf8");
}
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

describe("codex-swarm types & mention parser", () => {
  it("validates AGY worker naming rules", () => {
    assert.equal(validateWorkerName("backend").ok, true);
    assert.equal(validateWorkerName("worker-1").ok, true);
    assert.equal(validateWorkerName("a_b-9").ok, true);
    assert.equal(validateWorkerName("a".repeat(24)).ok, true);
    assert.equal(validateWorkerName("a".repeat(25)).ok, false);
    assert.equal(validateWorkerName("Backend").ok, false);
    assert.equal(validateWorkerName("-bad").ok, false);
    assert.equal(validateWorkerName("all").ok, false);
    assert.equal(validateWorkerName("coordinator").ok, false);
    assert.equal(validateWorkerName("coordinator-1").ok, false);
  });

  it("extracts @mentions while ignoring email addresses", () => {
    const m = extractMentions(
      "Hi @backend and @reviewer-1, email test@example.com or notify @all!",
    );
    assert.deepEqual(m.sort(), ["all", "backend", "reviewer-1"]);
  });
});

describe("codex-swarm end-to-end orchestration, git isolation, permissions & MCP", () => {
  let tmpRoot: string;
  let stateRoot: string;
  let repoDir: string;
  let invocationsLog: string;
  let hub: SwarmHubHandle;
  const prevSwarmHome = process.env.CODEX_SWARM_HOME;
  const prevCodexBin = process.env.CODEX_SWARM_CODEX_BIN;

  before(async () => {
    tmpRoot = makeTempDir("codex-swarm-test-");
    stateRoot = path.join(tmpRoot, "state");
    repoDir = path.join(tmpRoot, "repo");
    invocationsLog = path.join(tmpRoot, "invocations.jsonl");
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const mockBin = createMockCodexBin(tmpRoot, invocationsLog);
    process.env.CODEX_SWARM_HOME = stateRoot;
    process.env.CODEX_SWARM_CODEX_BIN = mockBin;

    hub = await startSwarmHub({ port: 0, host: "127.0.0.1" });
  });

  after(async () => {
    await hub.close();
    if (prevSwarmHome === undefined) delete process.env.CODEX_SWARM_HOME;
    else process.env.CODEX_SWARM_HOME = prevSwarmHome;
    if (prevCodexBin === undefined) delete process.env.CODEX_SWARM_CODEX_BIN;
    else process.env.CODEX_SWARM_CODEX_BIN = prevCodexBin;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function readInvocations() {
    if (!fs.existsSync(invocationsLog)) return [];
    return fs
      .readFileSync(invocationsLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { member: string; subMode: string; model: string | null; args: string[] });
  }

  it("runs full share worktree + merge + kill + resume + fork + model switch + helper permissions", async () => {
    const coordCtx = { member: "coordinator", cwd: repoDir };

    // 1. Title
    const swarm = await hub.engine.setTitle(coordCtx, "Integration Test Swarm");
    assert.equal(swarm.title, "Integration Test Swarm");
    assert.equal(swarm.gitRoot, fs.realpathSync(repoDir));

    // 2. Spawn share-mode worker that creates a commit
    const addRes = await hub.engine.addWorkers(coordCtx, {
      name: "builder",
      brief: "MAKE_SHARE_COMMIT implement feature in share worktree",
      workspace: "share",
      model: "gpt-6.2-sol",
    });
    assert.equal(addRes.added.length, 1);
    assert.equal(addRes.added[0].workspaceMode, "share");

    // Wait for builder to finish turn
    const wait1 = await hub.engine.waitBoard(coordCtx, {
      sinceId: 0,
      waitForWorkers: ["builder"],
      timeoutSec: 15,
    });
    assert.equal(wait1.wokeBy, "workers_idle");

    const builderAfter = hub.store.requireSwarm(swarm.id).members.builder;
    assert.equal(builderAfter.state, "waiting");
    assert.ok(builderAfter.sessionId?.startsWith("sess-builder-"));
    // Auto-report landed on board
    const boardMsgs = hub.store.readMessages(swarm.id);
    assert.ok(boardMsgs.some((m) => m.author === "builder" && m.kind === "auto_report"));

    // 3. Inspect diff & dry-run + real merge into main repo
    const diff = await hub.engine.inspectDiff(coordCtx, "builder");
    assert.equal(diff.commitsAhead.length, 1);
    assert.ok(diff.diffPatch.includes("hello from share worktree"));

    const dry = await hub.engine.mergeWorkspace(coordCtx, "builder", true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.conflicts.length, 0);

    const merged = await hub.engine.mergeWorkspace(coordCtx, "builder", false);
    assert.equal(merged.applied, true);
    assert.equal(
      fs.readFileSync(path.join(repoDir, "feature-share.txt"), "utf8").trim(),
      "hello from share worktree",
    );

    // 4. Wake builder via @mention -> must use `codex exec resume`
    const postRes = await hub.engine.postToBoard(coordCtx, "@builder please double check edge cases");
    assert.deepEqual(postRes.wokenWorkers, ["builder"]);
    await hub.engine.waitBoard(coordCtx, { waitForWorkers: ["builder"], timeoutSec: 15 });

    const invAfterResume = readInvocations().filter((i) => i.member === "builder");
    assert.equal(invAfterResume.length, 2);
    assert.equal(invAfterResume[0].subMode, "exec");
    assert.equal(invAfterResume[1].subMode, "resume");

    // 5. Fork a new worker from builder -> must use `codex exec fork`
    await hub.engine.addWorkers(coordCtx, {
      name: "reviewer",
      brief: "Review builder's work",
      fork: "builder",
      workspace: "inherit",
    });
    await hub.engine.waitBoard(coordCtx, { waitForWorkers: ["reviewer"], timeoutSec: 15 });
    const revInv = readInvocations().filter((i) => i.member === "reviewer");
    assert.equal(revInv[0].subMode, "fork");

    // 6. Hot-switch builder's model while waiting -> keeps sessionId and resumes on new model
    const swRes = await hub.engine.switchModel(coordCtx, {
      name: "builder",
      model: "gpt-6.2-astra",
      reason: "need higher reasoning",
    });
    assert.equal(swRes.member.model, "gpt-6.2-astra");
    await hub.engine.waitBoard(coordCtx, { waitForWorkers: ["builder"], timeoutSec: 15 });
    const builderInvs = readInvocations().filter((i) => i.member === "builder");
    assert.equal(builderInvs[2].subMode, "resume");
    assert.equal(builderInvs[2].model, "gpt-6.2-astra");

    // 7. Helper spawning & AGY permission enforcement
    const builderCtx = { swarmId: swarm.id, member: "builder", cwd: builderAfter.workspacePath };
    const reviewerCtx = { swarmId: swarm.id, member: "reviewer", cwd: repoDir };

    // Worker cannot set title
    await assert.rejects(() => hub.engine.setTitle(builderCtx, "Hijack"), /Permission denied/);

    // Builder spawns a helper
    await hub.engine.addWorkers(builderCtx, {
      name: "helper",
      brief: "Help builder with unit test",
      workspace: "inherit",
    });
    await hub.engine.waitBoard(coordCtx, { waitForWorkers: ["helper"], timeoutSec: 15 });

    // Reviewer cannot kill builder's helper
    await assert.rejects(() => hub.engine.killWorker(reviewerCtx, "helper"), /Permission denied/);

    // Coordinator kills builder -> deletes builder's share worktree, does NOT kill builder's helper!
    const builderWsPath = builderAfter.workspacePath;
    const killRes = await hub.engine.killWorker(coordCtx, "builder");
    assert.equal(killRes.cleanedWorkspace, true);
    assert.equal(fs.existsSync(builderWsPath), false);
    assert.equal(hub.store.requireSwarm(swarm.id).members.builder.state, "killed");
    assert.equal(hub.store.requireSwarm(swarm.id).members.helper.state, "waiting");

    // 8. Branch clone workspace + sharded tasks
    await hub.engine.addWorkers(coordCtx, {
      name: "shard",
      brief: "MAKE_BRANCH_EDIT handle slice",
      workspace: "branch",
      tasks: ["part-a", "part-b"],
    });
    await hub.engine.waitBoard(coordCtx, {
      waitForWorkers: ["shard-1", "shard-2"],
      timeoutSec: 15,
    });
    const shard1 = hub.store.requireSwarm(swarm.id).members["shard-1"];
    assert.equal(shard1.taskSlice, "part-a");
    assert.equal(shard1.workspaceMode, "branch");
    const mergeBranch = await hub.engine.mergeWorkspace(coordCtx, "shard-1", false);
    assert.equal(mergeBranch.applied, true);
    assert.equal(
      fs.readFileSync(path.join(repoDir, "feature-branch.txt"), "utf8").trim(),
      "hello from branch clone",
    );
    await hub.engine.killWorker(coordCtx, "shard-1");
    await hub.engine.killWorker(coordCtx, "shard-2");
    assert.equal(fs.existsSync(shard1.workspacePath), false);
  });

  it("serves live Dashboard HTML and API endpoints", async () => {
    const htmlRes = await fetch(`${hub.info.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("Codex Swarm"));

    const healthRes = await fetch(`${hub.info.url}/api/health`);
    const health = (await healthRes.json()) as { ok: boolean };
    assert.equal(health.ok, true);
  });

  it("exposes all 4 MCP tools cleanly over stdio transport", async () => {
    const mcpEntry = path.resolve(process.cwd(), "dist/mcp/index.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpEntry],
      env: {
        ...process.env,
        CODEX_SWARM_HUB_URL: hub.info.url,
        CODEX_SWARM_HOME: stateRoot,
        CODEX_SWARM_CWD: repoDir,
        CODEX_SWARM_AUTO_OPEN: "0",
      },
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      assert.deepEqual(names, ["swarm", "swarm_board", "swarm_dashboard", "swarm_workspace"]);

      const statusRes = await client.callTool({
        name: "swarm",
        arguments: { action: "status", cwd: repoDir },
      });
      const text = (statusRes.content as Array<{ text?: string }>)[0]?.text || "";
      assert.ok(text.includes("Integration Test Swarm"));
      assert.ok(text.includes(hub.info.url));

      const dashRes = await client.callTool({
        name: "swarm_dashboard",
        arguments: { cwd: repoDir, open: false },
      });
      const dashText = (dashRes.content as Array<{ text?: string }>)[0]?.text || "";
      assert.ok(dashText.includes(hub.info.url));
    } finally {
      await client.close();
    }
  });

  it("enforces reasoning effort, compact limit, fresh_session, concurrency queue, budget caps, and error stop", async () => {
    const coordCtx = { member: "coordinator", cwd: repoDir };
    const swarm = await hub.engine.setTitle(coordCtx, "Quota Guard Test", true);
    const sCtx = { swarmId: swarm.id, member: "coordinator", cwd: repoDir };

    // Configure tight concurrency=1 and budget cap
    await hub.engine.configureBudget(sCtx, {
      maxConcurrency: 1,
      defaultReasoningEffort: "low",
      defaultCompactTokenLimit: 96_000,
      defaultMaxTurns: 3,
      maxSwarmOutputTokens: 1500,
    });

    // Spawn 2 workers under concurrency=1 (second queues then drains)
    await hub.engine.addWorkers(sCtx, {
      name: "opt",
      brief: "Audit slice efficiently",
      tasks: ["s1", "s2"],
    });
    await hub.engine.waitBoard(sCtx, {
      waitForWorkers: ["opt-1", "opt-2"],
      timeoutSec: 15,
    });

    const opt1Inv = readInvocations().find((i) => i.member === "opt-1");
    assert.ok(opt1Inv);
    assert.ok(opt1Inv.args.includes('model_reasoning_effort="low"'));
    assert.ok(opt1Inv.args.includes("model_auto_compact_token_limit=96000"));

    // Verify token telemetry recorded on both member and swarm
    const refreshed = hub.store.requireSwarm(swarm.id);
    assert.equal(refreshed.members["opt-1"].usage.inputTokens, 12000);
    assert.equal(refreshed.members["opt-1"].usage.outputTokens, 500);
    assert.equal(refreshed.usage.outputTokens, 1000); // 2 workers * 500

    // Wake opt-1 with freshSession=true -> must invoke `exec` rather than `resume`
    await hub.engine.postToBoard(sCtx, "@opt-1 start phase 2 cleanly", { freshSession: true });
    await hub.engine.waitBoard(sCtx, { waitForWorkers: ["opt-1"], timeoutSec: 15 });
    const opt1Invs = readInvocations().filter((i) => i.member === "opt-1");
    assert.equal(opt1Invs.length, 2);
    assert.equal(opt1Invs[1].subMode, "exec");

    // Swarm output is now 1500 === maxSwarmOutputTokens (1500) -> next wakeup must be paused by budget guard
    await hub.engine.postToBoard(sCtx, "@opt-2 try one more turn");
    const opt2After = hub.store.requireSwarm(swarm.id).members["opt-2"];
    assert.equal(opt2After.state, "stopped");
    assert.ok(opt2After.lastError?.includes("Swarm output token budget reached"));

    // Clear budget cap and verify error does NOT auto-retry loop
    await hub.engine.configureBudget(sCtx, { maxSwarmOutputTokens: null });
    await hub.engine.addWorkers(sCtx, {
      name: "flaky",
      brief: "SIMULATE_FAIL trigger error exit",
    });
    await hub.engine.waitBoard(sCtx, { waitForWorkers: ["flaky"], timeoutSec: 15 });
    const flaky = hub.store.requireSwarm(swarm.id).members.flaky;
    assert.equal(flaky.state, "stopped");
    assert.equal(flaky.turnCount, 1);
  });
});
