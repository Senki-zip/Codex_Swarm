import os from "node:os";
import path from "node:path";

export function getStateRoot(): string {
  return process.env.CODEX_SWARM_HOME || path.join(os.homedir(), ".codex-swarm");
}

export function getHubInfoPath(): string {
  return path.join(getStateRoot(), "hub.json");
}

export function getHubLogPath(): string {
  return path.join(getStateRoot(), "hub.log");
}

export function getSwarmsDir(): string {
  return path.join(getStateRoot(), "swarms");
}

export function getSwarmDir(swarmId: string): string {
  return path.join(getSwarmsDir(), swarmId);
}

export function getSwarmStatePath(swarmId: string): string {
  return path.join(getSwarmDir(swarmId), "state.json");
}

export function getBoardPath(swarmId: string): string {
  return path.join(getSwarmDir(swarmId), "board.jsonl");
}

export function getLogsDir(swarmId: string): string {
  return path.join(getSwarmDir(swarmId), "logs");
}

export function getMemberLogPath(swarmId: string, member: string): string {
  return path.join(getLogsDir(swarmId), `${member}.jsonl`);
}

export function getWorkspacesDir(swarmId: string): string {
  return path.join(getSwarmDir(swarmId), "workspaces");
}

export function getCodexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}
