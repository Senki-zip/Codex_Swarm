#!/usr/bin/env node
import { execFile } from "node:child_process";
import fs from "node:fs";
import { SwarmHubClient } from "./hub/client.js";
import { getHubInfoPath } from "./paths.js";
import { BoardMessage, formatTokenCount, formatUsageSummary, HubInfo, SwarmState } from "./types.js";

function openUrl(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? "/usr/bin/open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  execFile(cmd, args, () => {});
}

async function watchSwarms(client: SwarmHubClient, targetSwarmId?: string): Promise<void> {
  const url = await client.getHubUrl();
  const render = async () => {
    const { swarms } = await client.rpc<{ swarms: SwarmState[] }>(
      "listSwarms",
      { member: "coordinator", cwd: process.cwd() },
      {},
    );
    const active = targetSwarmId
      ? swarms.find((s) => s.id === targetSwarmId)
      : swarms[0];

    process.stdout.write("\x1bc");
    console.log(`Codex Swarm Live Watch  |  Web UI: ${url}/${active ? `?swarm=${active.id}` : ""}`);
    console.log("=".repeat(78));
    if (!active) {
      console.log("No active swarms yet. Waiting...");
      return;
    }
    console.log(`Swarm: ${active.title} (${active.id})`);
    console.log(`Root : ${active.rootCwd}`);
    if (active.usage) {
      console.log(`Usage: ${formatUsageSummary(active.usage)}`);
    }
    console.log("-".repeat(78));
    console.log("ROSTER:");
    for (const m of Object.values(active.members)) {
      const badge =
        m.state === "working"
          ? "\x1b[32m[working]\x1b[0m"
          : m.state === "waiting"
            ? "\x1b[36m[waiting]\x1b[0m"
            : m.state === "stopped"
              ? "\x1b[33m[stopped]\x1b[0m"
              : "\x1b[31m[killed]\x1b[0m";
      const tokStr =
        m.usage && (m.usage.inputTokens > 0 || m.usage.outputTokens > 0)
          ? `  tok(in=${formatTokenCount(m.usage.inputTokens)},out=${formatTokenCount(m.usage.outputTokens)})`
          : "";
      console.log(
        `  @${m.name.padEnd(16)} ${badge}  ${m.model || "default"}(${m.reasoningEffort || "medium"})  ws=${m.workspaceMode}  turns=${m.turnCount}${tokStr}`,
      );
    }

    const board = await client.rpc<{ messages: BoardMessage[] }>(
      "read",
      { swarmId: active.id, member: "coordinator", cwd: active.rootCwd },
      { limit: 8 },
    );
    console.log("-".repeat(78));
    console.log(`RECENT BOARD MESSAGES (latest ${board.messages.length}):`);
    for (const msg of board.messages) {
      const preview = msg.content.replace(/\s+/g, " ").slice(0, 120);
      console.log(`  [#${msg.id}] @${msg.author} (${msg.kind}): ${preview}${msg.content.length > 120 ? "..." : ""}`);
    }
    console.log("-".repeat(78));
    console.log("Press Ctrl+C to exit. Refreshing every 2s...");
  };

  await render();
  setInterval(() => void render(), 2000);
}

async function main(): Promise<void> {
  const cmd = process.argv[2] || "status";
  const client = new SwarmHubClient();

  if (cmd === "stop-hub") {
    const infoPath = getHubInfoPath();
    if (!fs.existsSync(infoPath)) {
      console.log("No running codex-swarm hub found.");
      return;
    }
    const info = JSON.parse(fs.readFileSync(infoPath, "utf8")) as HubInfo;
    try {
      process.kill(info.pid, "SIGTERM");
      console.log(`Stopped codex-swarm hub (pid ${info.pid}).`);
    } catch {
      fs.unlinkSync(infoPath);
      console.log("Removed stale hub.json.");
    }
    return;
  }

  if (cmd === "dashboard" || cmd === "ui") {
    const url = await client.getHubUrl();
    const { swarms } = await client.rpc<{ swarms: SwarmState[] }>(
      "listSwarms",
      { member: "coordinator", cwd: process.cwd() },
      {},
    );
    const fullUrl = swarms[0]
      ? `${url}/?swarm=${encodeURIComponent(swarms[0].id)}`
      : `${url}/`;
    console.log(`Codex Swarm Dashboard: ${fullUrl}`);
    if (!process.argv.includes("--no-open")) {
      openUrl(fullUrl);
    }
    return;
  }

  if (cmd === "watch") {
    await watchSwarms(client, process.argv[3]);
    return;
  }

  if (cmd === "status" || cmd === "list") {
    const url = await client.getHubUrl();
    const { swarms } = await client.rpc<{ swarms: SwarmState[] }>(
      "listSwarms",
      { member: "coordinator", cwd: process.cwd() },
      {},
    );
    console.log(`Hub: ${url}/`);
    if (swarms.length === 0) {
      console.log("No swarms recorded yet.");
      return;
    }
    for (const s of swarms) {
      const workers = Object.values(s.members).filter((m) => m.role === "worker");
      const summary = workers.map((w) => `@${w.name}[${w.state}]`).join(", ") || "(no workers)";
      console.log(`- ${s.id} | "${s.title}" | ${s.rootCwd}`);
      console.log(`  dashboard: ${url}/?swarm=${encodeURIComponent(s.id)}`);
      console.log(`  workers  : ${summary}`);
    }
    return;
  }

  console.log(`Usage: codex-swarm <status|watch [swarmId]|dashboard [--no-open]|stop-hub>`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
