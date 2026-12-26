import http from "node:http";
import { URL } from "node:url";
import { SwarmEngine } from "../engine.js";
import { WorkerRuntimeManager } from "../runner.js";
import { SwarmStore } from "../store.js";
import { HubInfo, SwarmEvent } from "../types.js";
import { renderDashboardHtml } from "../dashboard/ui.js";

const VERSION = "1.0.0";

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export interface SwarmHubHandle {
  server: http.Server;
  info: HubInfo;
  store: SwarmStore;
  runtime: WorkerRuntimeManager;
  engine: SwarmEngine;
  close: () => Promise<void>;
}

export async function startSwarmHub(options?: {
  port?: number;
  host?: string;
}): Promise<SwarmHubHandle> {
  const host = options?.host || "127.0.0.1";
  const requestedPort = options?.port ?? 0;

  const store = new SwarmStore();
  const runtime = new WorkerRuntimeManager(store);
  const engine = new SwarmEngine(store, runtime);

  const sseClients = new Set<http.ServerResponse>();

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", `http://${host}`);
      const pathname = parsedUrl.pathname;

      // Dashboard HTML
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = renderDashboardHtml();
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      // Health check
      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: VERSION,
          swarmsCount: store.listSwarms().length,
        });
        return;
      }

      // List all swarms
      if (req.method === "GET" && pathname === "/api/swarms") {
        const swarms = store.listSwarms().map((s) => ({
          ...s,
          messagesCount: store.readMessages(s.id).length,
        }));
        sendJson(res, 200, { ok: true, swarms });
        return;
      }

      // Get specific swarm detail + messages
      const swarmDetailMatch = pathname.match(/^\/api\/swarms\/([^/]+)$/);
      if (req.method === "GET" && swarmDetailMatch) {
        const swarmId = decodeURIComponent(swarmDetailMatch[1]);
        const swarm = store.getSwarm(swarmId);
        if (!swarm) {
          sendJson(res, 404, { ok: false, error: `Swarm "${swarmId}" not found.` });
          return;
        }
        const messages = store.readMessages(swarmId);
        sendJson(res, 200, { ok: true, swarm, messages });
        return;
      }

      // Live SSE stream for a swarm (or all swarms via /api/events)
      const sseMatch = pathname.match(/^\/api\/swarms\/([^/]+)\/events$/);
      if (req.method === "GET" && (sseMatch || pathname === "/api/events")) {
        const filterSwarmId = sseMatch ? decodeURIComponent(sseMatch[1]) : null;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);

        const listener = (evt: SwarmEvent) => {
          if (filterSwarmId && evt.swarmId !== filterSwarmId) return;
          try {
            res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
          } catch {
            // client disconnected
          }
        };
        const heartbeat = setInterval(() => {
          try {
            res.write(`: ping\n\n`);
          } catch {
            // ignore
          }
        }, 15_000);
        heartbeat.unref();

        store.on("event", listener);
        req.on("close", () => {
          clearInterval(heartbeat);
          store.off("event", listener);
          sseClients.delete(res);
        });
        return;
      }

      // Worker logs
      const logsMatch = pathname.match(/^\/api\/swarms\/([^/]+)\/members\/([^/]+)\/logs$/);
      if (req.method === "GET" && logsMatch) {
        const swarmId = decodeURIComponent(logsMatch[1]);
        const memberName = decodeURIComponent(logsMatch[2]);
        const limit = Number(parsedUrl.searchParams.get("limit") || "120");
        const logs = store.readLogs(swarmId, memberName, Number.isFinite(limit) ? limit : 120);
        sendJson(res, 200, { ok: true, logs });
        return;
      }

      // Worker workspace diff
      const diffMatch = pathname.match(/^\/api\/swarms\/([^/]+)\/members\/([^/]+)\/diff$/);
      if (req.method === "GET" && diffMatch) {
        const swarmId = decodeURIComponent(diffMatch[1]);
        const memberName = decodeURIComponent(diffMatch[2]);
        const swarm = store.getSwarm(swarmId);
        if (!swarm) {
          sendJson(res, 404, { ok: false, error: `Swarm "${swarmId}" not found.` });
          return;
        }
        const diff = await engine.inspectDiff(
          { swarmId, member: "coordinator", cwd: swarm.rootCwd },
          memberName,
        );
        sendJson(res, 200, { ok: true, diff });
        return;
      }

      // Unified JSON RPC endpoint for MCP clients & Dashboard actions
      if (req.method === "POST" && pathname === "/api/rpc") {
        const body = await readJsonBody(req);
        const method = String(body.method || "");
        const ctx = (body.ctx || {}) as {
          swarmId?: string;
          member?: string;
          cwd?: string;
        };
        const params = (body.params || {}) as Record<string, unknown>;
        const callerCtx = {
          swarmId: typeof ctx.swarmId === "string" && ctx.swarmId ? ctx.swarmId : undefined,
          member: typeof ctx.member === "string" && ctx.member ? ctx.member : "coordinator",
          cwd: typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd(),
        };

        let result: unknown;
        switch (method) {
          case "title":
            result = await engine.setTitle(
              callerCtx,
              String(params.title || ""),
              Boolean(params.forceNew),
            );
            break;
          case "status":
            result = await engine.getStatus(callerCtx);
            break;
          case "models":
            result = engine.listModels(Boolean(params.all));
            break;
          case "config":
            result = await engine.configureBudget(callerCtx, {
              maxConcurrency:
                params.maxConcurrency === null || typeof params.maxConcurrency === "number"
                  ? (params.maxConcurrency as number | null)
                  : undefined,
              defaultReasoningEffort: params.defaultReasoningEffort as
                | "low"
                | "medium"
                | "high"
                | "xhigh"
                | "max"
                | "inherit"
                | undefined,
              defaultCompactTokenLimit:
                typeof params.defaultCompactTokenLimit === "number"
                  ? params.defaultCompactTokenLimit
                  : undefined,
              defaultMaxTurns:
                typeof params.defaultMaxTurns === "number" ? params.defaultMaxTurns : undefined,
              maxSwarmOutputTokens:
                params.maxSwarmOutputTokens === null || typeof params.maxSwarmOutputTokens === "number"
                  ? (params.maxSwarmOutputTokens as number | null)
                  : undefined,
              maxSwarmUncachedInputTokens:
                params.maxSwarmUncachedInputTokens === null ||
                typeof params.maxSwarmUncachedInputTokens === "number"
                  ? (params.maxSwarmUncachedInputTokens as number | null)
                  : undefined,
            });
            break;
          case "add":
            result = await engine.addWorkers(callerCtx, {
              name: String(params.name || ""),
              brief: String(params.brief || ""),
              model: typeof params.model === "string" ? params.model : undefined,
              reasoningEffort: params.reasoningEffort as
                | "low"
                | "medium"
                | "high"
                | "xhigh"
                | "max"
                | "inherit"
                | undefined,
              compactTokenLimit:
                typeof params.compactTokenLimit === "number" ? params.compactTokenLimit : undefined,
              maxTurns: typeof params.maxTurns === "number" ? params.maxTurns : undefined,
              workspace: params.workspace as "inherit" | "share" | "branch" | undefined,
              fork: typeof params.fork === "string" ? params.fork : undefined,
              n: typeof params.n === "number" ? params.n : undefined,
              tasks: Array.isArray(params.tasks) ? params.tasks.map(String) : undefined,
              sandbox: params.sandbox as
                | "read-only"
                | "workspace-write"
                | "danger-full-access"
                | undefined,
            });
            break;
          case "model":
            result = await engine.switchModel(callerCtx, {
              name: typeof params.name === "string" ? params.name : undefined,
              model: String(params.model || ""),
              reason: typeof params.reason === "string" ? params.reason : undefined,
            });
            break;
          case "kill":
            result = await engine.killWorker(callerCtx, String(params.name || ""));
            break;
          case "post":
            result = await engine.postToBoard(callerCtx, String(params.content || ""), {
              freshSession: Boolean(params.freshSession),
            });
            break;
          case "read":
            result = await engine.readBoard(callerCtx, {
              sinceId: typeof params.sinceId === "number" ? params.sinceId : undefined,
              limit: typeof params.limit === "number" ? params.limit : undefined,
              mentionsOnly: Boolean(params.mentionsOnly),
            });
            break;
          case "wait":
            result = await engine.waitBoard(callerCtx, {
              sinceId: typeof params.sinceId === "number" ? params.sinceId : undefined,
              timeoutSec: typeof params.timeoutSec === "number" ? params.timeoutSec : undefined,
              mentionsOnly: Boolean(params.mentionsOnly),
              waitForWorkers: Array.isArray(params.waitForWorkers)
                ? params.waitForWorkers.map(String)
                : undefined,
              waitForAllIdle: Boolean(params.waitForAllIdle),
            });
            break;
          case "diff":
            result = await engine.inspectDiff(callerCtx, String(params.name || ""));
            break;
          case "merge":
            result = await engine.mergeWorkspace(
              callerCtx,
              String(params.name || ""),
              Boolean(params.dryRun),
            );
            break;
          case "logs":
            result = await engine.readWorkerLogs(
              callerCtx,
              String(params.name || ""),
              typeof params.limit === "number" ? params.limit : 80,
            );
            break;
          case "listSwarms":
            result = { swarms: store.listSwarms() };
            break;
          default:
            sendJson(res, 400, { ok: false, error: `Unknown RPC method "${method}".` });
            return;
        }
        sendJson(res, 200, { ok: true, result });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { ok: false, error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const url = `http://${host}:${actualPort}`;
  runtime.setHubUrl(url);

  const info: HubInfo = {
    pid: process.pid,
    port: actualPort,
    url,
    startedAt: new Date().toISOString(),
    version: VERSION,
  };

  return {
    server,
    info,
    store,
    runtime,
    engine,
    close: async () => {
      runtime.stopAll();
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
