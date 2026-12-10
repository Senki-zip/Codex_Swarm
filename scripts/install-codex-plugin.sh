#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(which node)"
MCP_ENTRY="${ROOT_DIR}/dist/mcp/index.js"
MCP_JSON="${ROOT_DIR}/plugins/codex-swarm/.mcp.json"

echo "[1/4] Building codex-swarm..."
cd "${ROOT_DIR}"
npm run build

echo "[2/4] Writing resolved paths into ${MCP_JSON}..."
cat > "${MCP_JSON}" <<EOF
{
  "mcpServers": {
    "swarm": {
      "command": "${NODE_BIN}",
      "args": [
        "${MCP_ENTRY}"
      ],
      "enabled": true,
      "default_tools_approval_mode": "approve",
      "env_vars": [
        "CODEX_SWARM_HUB_URL",
        "CODEX_SWARM_ID",
        "CODEX_SWARM_MEMBER",
        "CODEX_SWARM_CWD",
        "CODEX_SWARM_ROOT_CWD",
        "CODEX_SWARM_HOME",
        "CODEX_SWARM_CODEX_BIN",
        "CODEX_HOME",
        "CODEX_CLI_PATH",
        "HOME",
        "PATH"
      ],
      "startup_timeout_sec": 15,
      "tool_timeout_sec": 3600
    }
  }
}
EOF

echo "[3/4] Registering local marketplace 'local-codex-swarm'..."
codex plugin marketplace remove local-codex-swarm >/dev/null 2>&1 || true
codex plugin marketplace add "${ROOT_DIR}"

echo "[4/4] Installing plugin 'codex-swarm@local-codex-swarm'..."
codex plugin remove codex-swarm@local-codex-swarm >/dev/null 2>&1 || true
codex plugin add codex-swarm@local-codex-swarm

echo "Done! Verify with: codex plugin list && codex mcp list"
