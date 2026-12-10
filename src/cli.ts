#!/usr/bin/env node
import { execFile } from "node:child_process";
import fs from "node:fs";
import { SwarmHubClient } from "./hub/client.js";
import { getHubInfoPath } from "./paths.js";
import { HubInfo, SwarmState } from "./types.js";

function openUrl(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  execFile(cmd, args, () => {});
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
    console.log(`Codex Swarm Dashboard: ${url}/`);
    if (!process.argv.includes("--no-open")) {
      openUrl(`${url}/`);
    }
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
      console.log(`  workers: ${summary}`);
    }
    return;
  }

  console.log(`Usage: codex-swarm <status|dashboard|stop-hub>`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
