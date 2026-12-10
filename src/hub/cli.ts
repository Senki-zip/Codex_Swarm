#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { getHubInfoPath, getStateRoot } from "../paths.js";
import { startSwarmHub } from "./server.js";

async function main(): Promise<void> {
  const portEnv = process.env.CODEX_SWARM_HUB_PORT;
  const requestedPort = portEnv ? Number(portEnv) : 0;

  const hub = await startSwarmHub({
    port: Number.isFinite(requestedPort) ? requestedPort : 0,
    host: "127.0.0.1",
  });

  fs.mkdirSync(getStateRoot(), { recursive: true });
  const infoPath = getHubInfoPath();
  const tmpPath = `${infoPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(hub.info, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, infoPath);

  // Print URL for supervisor / user
  process.stdout.write(JSON.stringify(hub.info) + "\n");

  const cleanup = async () => {
    try {
      if (fs.existsSync(infoPath)) {
        const current = JSON.parse(fs.readFileSync(infoPath, "utf8")) as { pid?: number };
        if (current.pid === process.pid) {
          fs.unlinkSync(infoPath);
        }
      }
    } catch {
      // ignore
    }
    await hub.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void cleanup());
  process.on("SIGTERM", () => void cleanup());
}

main().catch((err) => {
  process.stderr.write(`codex-swarm-hub fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
