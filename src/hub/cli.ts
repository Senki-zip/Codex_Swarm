#!/usr/bin/env node
import fs from "node:fs";
import { getHubInfoPath, getStateRoot } from "../paths.js";
import { startSwarmHub, SwarmHubHandle } from "./server.js";

const DEFAULT_HUB_PORT = 17381;

async function startWithPreferredPort(): Promise<SwarmHubHandle> {
  const portEnv = process.env.CODEX_SWARM_HUB_PORT;
  if (portEnv !== undefined && portEnv.trim() !== "") {
    const parsed = Number(portEnv);
    return await startSwarmHub({
      port: Number.isFinite(parsed) ? parsed : 0,
      host: "127.0.0.1",
    });
  }

  // Prefer a stable bookmarkable local port first; fall back to ephemeral port if occupied.
  try {
    return await startSwarmHub({ port: DEFAULT_HUB_PORT, host: "127.0.0.1" });
  } catch {
    return await startSwarmHub({ port: 0, host: "127.0.0.1" });
  }
}

async function main(): Promise<void> {
  const hub = await startWithPreferredPort();

  fs.mkdirSync(getStateRoot(), { recursive: true });
  const infoPath = getHubInfoPath();
  const tmpPath = `${infoPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(hub.info, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, infoPath);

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
  process.stderr.write(
    `codex-swarm-hub fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
