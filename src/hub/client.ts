import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHubInfoPath, getHubLogPath, getStateRoot } from "../paths.js";
import { HubInfo } from "../types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function isHubHealthy(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`${url}/api/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean };
    return data.ok === true;
  } catch {
    return false;
  }
}

function readHubInfo(): HubInfo | null {
  const infoPath = getHubInfoPath();
  if (!fs.existsSync(infoPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(infoPath, "utf8")) as HubInfo;
  } catch {
    return null;
  }
}

export async function ensureHubUrl(): Promise<string> {
  // 1. Explicit env var (always set for spawned workers)
  if (process.env.CODEX_SWARM_HUB_URL) {
    if (await isHubHealthy(process.env.CODEX_SWARM_HUB_URL)) {
      return process.env.CODEX_SWARM_HUB_URL;
    }
  }

  // 2. Existing hub.json from a running local hub
  const existing = readHubInfo();
  if (existing?.url && (await isHubHealthy(existing.url))) {
    return existing.url;
  }

  // 3. Spawn a detached local Hub daemon
  fs.mkdirSync(getStateRoot(), { recursive: true });
  const hubCliPath = path.resolve(__dirname, "cli.js");
  const logFd = fs.openSync(getHubLogPath(), "a");

  const child = spawn(process.execPath, [hubCliPath], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env },
  });
  child.unref();
  fs.closeSync(logFd);

  // Poll until hub.json appears and responds healthy (up to 6s)
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    const info = readHubInfo();
    if (info?.url && (await isHubHealthy(info.url))) {
      return info.url;
    }
  }

  throw new Error(
    `Failed to start codex-swarm local Hub daemon within 6s. Check logs at ${getHubLogPath()}.`,
  );
}

export class SwarmHubClient {
  private cachedUrl: string | null = null;

  public async getHubUrl(): Promise<string> {
    if (this.cachedUrl && (await isHubHealthy(this.cachedUrl))) {
      return this.cachedUrl;
    }
    this.cachedUrl = await ensureHubUrl();
    return this.cachedUrl;
  }

  public async rpc<T>(
    method: string,
    ctx: { swarmId?: string; member: string; cwd: string },
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const url = await this.getHubUrl();
    const res = await fetch(`${url}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, ctx, params }),
    });
    const data = (await res.json()) as { ok?: boolean; result?: T; error?: string };
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Hub RPC "${method}" failed with status ${res.status}`);
    }
    return data.result as T;
  }
}
