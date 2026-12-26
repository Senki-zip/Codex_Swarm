export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Codex Swarm — Live Mission Control</title>
  <style>
    :root {
      --bg: #0b0e14;
      --panel: #121722;
      --panel-2: #171e2d;
      --border: #252f45;
      --text: #e6edf7;
      --muted: #8b9bb4;
      --accent: #60a5fa;
      --green: #34d399;
      --amber: #fbbf24;
      --red: #f87171;
      --purple: #c084fc;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      height: 100vh;
      display: grid;
      grid-template-rows: 52px 1fr;
      overflow: hidden;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      gap: 12px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 600;
      font-size: 14px;
    }
    .dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--green);
      box-shadow: 0 0 8px var(--green);
    }
    .dot.disconnected { background: var(--red); box-shadow: none; }
    .header-meta {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 12px;
      color: var(--muted);
    }
    select, input, textarea, button {
      font-family: inherit;
      font-size: 13px;
      color: var(--text);
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 10px;
    }
    button {
      cursor: pointer;
      transition: background 0.15s, border-color 0.15s;
    }
    button:hover { background: #1e283b; border-color: #3a4a6b; }
    button.primary {
      background: #2563eb;
      border-color: #3b82f6;
      color: #fff;
      font-weight: 500;
    }
    button.primary:hover { background: #1d4ed8; }
    button.danger {
      background: rgba(248,113,113,0.12);
      border-color: rgba(248,113,113,0.35);
      color: var(--red);
    }
    button.danger:hover { background: rgba(248,113,113,0.22); }
    main {
      display: grid;
      grid-template-columns: 290px 1fr 420px;
      height: calc(100vh - 52px);
      overflow: hidden;
    }
    @media (max-width: 1180px) {
      main { grid-template-columns: 250px 1fr; }
      #inspector { display: none; }
    }
    .col {
      display: flex;
      flex-direction: column;
      border-right: 1px solid var(--border);
      min-height: 0;
      overflow: hidden;
    }
    .col:last-child { border-right: none; }
    .col-header {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      background: rgba(18, 23, 34, 0.7);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .scroll {
      flex: 1;
      overflow-y: auto;
      padding: 12px;
    }
    .member-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      margin-bottom: 8px;
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    .member-card:hover { border-color: #3b4b6b; }
    .member-card.selected { border-color: var(--accent); background: #151f33; }
    .member-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 5px;
    }
    .member-name {
      font-family: var(--mono);
      font-weight: 600;
      font-size: 13px;
    }
    .pill {
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 999px;
      font-weight: 600;
      text-transform: lowercase;
    }
    .pill.working { background: rgba(52,211,153,0.16); color: var(--green); border: 1px solid rgba(52,211,153,0.4); }
    .pill.waiting { background: rgba(96,165,250,0.14); color: var(--accent); border: 1px solid rgba(96,165,250,0.35); }
    .pill.stopped { background: rgba(251,191,36,0.15); color: var(--amber); border: 1px solid rgba(251,191,36,0.35); }
    .pill.killed { background: rgba(248,113,113,0.14); color: var(--red); border: 1px solid rgba(248,113,113,0.35); }
    .member-meta {
      font-size: 11px;
      color: var(--muted);
      line-height: 1.5;
      font-family: var(--mono);
      word-break: break-all;
    }
    .member-actions {
      margin-top: 8px;
      display: flex;
      gap: 6px;
    }
    .member-actions button { padding: 3px 8px; font-size: 11px; }
    .msg {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      margin-bottom: 10px;
    }
    .msg.brief { border-left: 3px solid var(--purple); }
    .msg.system { border-left: 3px solid var(--amber); opacity: 0.9; }
    .msg.auto_report { border-left: 3px solid var(--green); }
    .msg-head {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      margin-bottom: 6px;
      color: var(--muted);
    }
    .msg-author {
      font-family: var(--mono);
      font-weight: 600;
      color: var(--accent);
    }
    .msg-kind {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      text-transform: uppercase;
    }
    .msg-body {
      font-size: 13px;
      line-height: 1.55;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .mention {
      color: #93c5fd;
      background: rgba(59,130,246,0.18);
      padding: 0 4px;
      border-radius: 4px;
      font-family: var(--mono);
      font-size: 12px;
    }
    .composer {
      border-top: 1px solid var(--border);
      padding: 10px 12px;
      background: var(--panel);
      display: flex;
      gap: 8px;
      align-items: flex-end;
    }
    .composer textarea {
      flex: 1;
      resize: none;
      min-height: 40px;
      max-height: 120px;
    }
    .tabs {
      display: flex;
      gap: 6px;
    }
    .tab {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 4px 8px;
      font-size: 11px;
    }
    .tab.active {
      background: var(--panel-2);
      border-color: var(--border);
      color: var(--text);
    }
    .log-line {
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.5;
      padding: 3px 0;
      border-bottom: 1px dashed rgba(37,47,69,0.5);
      white-space: pre-wrap;
      word-break: break-word;
    }
    .log-line.stderr { color: var(--red); }
    .log-line.system { color: var(--amber); }
    .log-ts { color: var(--muted); margin-right: 6px; }
    pre.diff {
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.45;
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .diff-add { color: var(--green); }
    .diff-del { color: var(--red); }
    .diff-hunk { color: var(--accent); }
    .empty {
      color: var(--muted);
      font-size: 13px;
      text-align: center;
      padding: 32px 16px;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span id="connDot" class="dot"></span>
      <span>Codex Swarm</span>
      <select id="swarmSelect"></select>
    </div>
    <div class="header-meta">
      <span id="usageBadge" style="font-family:var(--mono);color:var(--green)"></span>
      <span id="rootCwd"></span>
      <button id="refreshBtn">Refresh</button>
    </div>
  </header>

  <main>
    <section class="col">
      <div class="col-header">
        <span>Roster</span>
        <span id="rosterCount">0</span>
      </div>
      <div id="rosterList" class="scroll"></div>
    </section>

    <section class="col">
      <div class="col-header">
        <span id="boardTitle">Message Board</span>
        <span id="msgCount">0 msgs</span>
      </div>
      <div id="boardList" class="scroll"></div>
      <div class="composer">
        <textarea id="postInput" placeholder="Post to board as @coordinator (use @worker-name or @all to wake workers)..."></textarea>
        <button id="postBtn" class="primary">Post</button>
      </div>
    </section>

    <section id="inspector" class="col">
      <div class="col-header">
        <span id="inspectorTitle">Inspector</span>
        <div class="tabs">
          <button id="tabLogs" class="tab active">Logs</button>
          <button id="tabDiff" class="tab">Diff</button>
        </div>
      </div>
      <div id="inspectorBody" class="scroll">
        <div class="empty">Select a worker from the roster to view live logs or git diff.</div>
      </div>
    </section>
  </main>

  <script>
    const state = {
      swarms: [],
      swarmId: new URLSearchParams(location.search).get("swarm") || "",
      swarm: null,
      messages: [],
      selectedMember: null,
      inspectorTab: "logs",
      logs: [],
      diff: null,
      sse: null,
    };

    const $ = (id) => document.getElementById(id);

    function esc(s) {
      return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    }

    function highlightMentions(text) {
      return esc(text).replace(/(^|[^a-zA-Z0-9._-])(@[a-z0-9][a-z0-9_-]{0,23})\\b/g, '$1<span class="mention">$2</span>');
    }

    function shortTime(iso) {
      if (!iso) return "";
      try { return new Date(iso).toLocaleTimeString(); } catch { return iso; }
    }

    async function api(path, opts) {
      const res = await fetch(path, opts);
      return await res.json();
    }

    async function loadSwarms() {
      const data = await api("/api/swarms");
      state.swarms = data.swarms || [];
      const sel = $("swarmSelect");
      sel.innerHTML = "";
      if (state.swarms.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "(No swarms yet)";
        sel.appendChild(opt);
        state.swarmId = "";
        state.swarm = null;
        state.messages = [];
        renderAll();
        return;
      }
      if (!state.swarmId || !state.swarms.find((s) => s.id === state.swarmId)) {
        state.swarmId = state.swarms[0].id;
      }
      for (const s of state.swarms) {
        const opt = document.createElement("option");
        opt.value = s.id;
        const working = Object.values(s.members || {}).filter((m) => m.state === "working").length;
        opt.textContent = s.title + (working ? " (" + working + " working)" : "");
        if (s.id === state.swarmId) opt.selected = true;
        sel.appendChild(opt);
      }
      await loadSwarmDetail(state.swarmId);
      connectSSE(state.swarmId);
    }

    async function loadSwarmDetail(swarmId) {
      if (!swarmId) return;
      const data = await api("/api/swarms/" + encodeURIComponent(swarmId));
      if (!data.ok) return;
      state.swarm = data.swarm;
      state.messages = data.messages || [];
      renderAll();
      if (state.selectedMember) {
        await loadInspector();
      }
    }

    function connectSSE(swarmId) {
      if (state.sse) { state.sse.close(); state.sse = null; }
      if (!swarmId) return;
      const es = new EventSource("/api/swarms/" + encodeURIComponent(swarmId) + "/events");
      state.sse = es;
      es.onopen = () => $("connDot").classList.remove("disconnected");
      es.onerror = () => $("connDot").classList.add("disconnected");
      es.addEventListener("board_message", (e) => {
        const evt = JSON.parse(e.data);
        if (!state.messages.find((m) => m.id === evt.payload.id)) {
          state.messages.push(evt.payload);
          renderBoard(true);
        }
      });
      es.addEventListener("member_updated", (e) => {
        const evt = JSON.parse(e.data);
        if (state.swarm) {
          state.swarm.members[evt.payload.name] = evt.payload;
          renderRoster();
        }
      });
      es.addEventListener("swarm_updated", (e) => {
        const evt = JSON.parse(e.data);
        if (state.swarm) {
          if (evt.payload.title) state.swarm.title = evt.payload.title;
          if (evt.payload.usage) state.swarm.usage = evt.payload.usage;
          if (evt.payload.budget) state.swarm.budget = evt.payload.budget;
          renderHeader();
        }
      });
      es.addEventListener("worker_log", (e) => {
        const evt = JSON.parse(e.data);
        if (state.inspectorTab === "logs" && state.selectedMember === evt.payload.member) {
          state.logs.push(evt.payload);
          if (state.logs.length > 300) state.logs.shift();
          renderInspector();
        }
      });
    }

    function fmtTok(n) {
      n = Number(n || 0);
      if (n >= 1000000) return (n / 1000000).toFixed(2) + "M";
      if (n >= 1000) return (n / 1000).toFixed(1) + "K";
      return String(n);
    }

    function fmtUsage(u) {
      if (!u) return "";
      const inp = Number(u.inputTokens || 0);
      const cached = Number(u.cachedInputTokens || 0);
      const out = Number(u.outputTokens || 0);
      if (inp === 0 && out === 0) return "";
      const pct = inp > 0 ? Math.round((cached / inp) * 100) : 0;
      return "in " + fmtTok(inp) + " (" + pct + "% cached) · out " + fmtTok(out);
    }

    function renderHeader() {
      if (!state.swarm) {
        $("rootCwd").textContent = "";
        $("usageBadge").textContent = "";
        $("boardTitle").textContent = "Message Board";
        return;
      }
      $("rootCwd").textContent = state.swarm.rootCwd;
      const uTxt = fmtUsage(state.swarm.usage);
      const b = state.swarm.budget;
      $("usageBadge").textContent = (uTxt ? uTxt : "0 tokens") + (b ? " · cap:" + (b.maxConcurrency || "∞") + " eff:" + b.defaultReasoningEffort : "");
      $("boardTitle").textContent = state.swarm.title + " · " + state.swarm.id;
    }

    function renderRoster() {
      const container = $("rosterList");
      if (!state.swarm) {
        $("rosterCount").textContent = "0";
        container.innerHTML = '<div class="empty">Start a swarm from Codex using the swarm MCP tool.</div>';
        return;
      }
      const members = Object.values(state.swarm.members || {});
      $("rosterCount").textContent = String(members.length);
      container.innerHTML = members.map((m) => {
        const sel = state.selectedMember === m.name ? " selected" : "";
        const canKill = m.role === "worker" && m.state !== "killed";
        return '<div class="member-card' + sel + '" data-member="' + esc(m.name) + '">' +
          '<div class="member-top">' +
            '<span class="member-name">@' + esc(m.name) + '</span>' +
            '<span class="pill ' + esc(m.state) + '">' + esc(m.state) + '</span>' +
          '</div>' +
          '<div class="member-meta">' +
            'model: ' + esc(m.model || "default") + (m.reasoningEffort ? ' (' + esc(m.reasoningEffort) + ')' : '') + '<br/>' +
            'ws: ' + esc(m.workspaceMode) + (m.gitBranch ? ' (' + esc(m.gitBranch) + ')' : '') + '<br/>' +
            'turns: ' + esc(m.turnCount) + (m.maxTurns ? '/' + esc(m.maxTurns) : '') + (m.spawnedBy ? ' · by @' + esc(m.spawnedBy) : '') +
            (fmtUsage(m.usage) ? '<br/><span style="color:var(--green)">' + esc(fmtUsage(m.usage)) + '</span>' : '') +
          '</div>' +
          (m.lastError ? '<div class="member-meta" style="color:var(--red);margin-top:4px">' + esc(m.lastError.slice(0, 140)) + '</div>' : '') +
          (m.role === "worker" ? '<div class="member-actions">' +
            '<button data-action="logs" data-name="' + esc(m.name) + '">Logs</button>' +
            '<button data-action="diff" data-name="' + esc(m.name) + '">Diff</button>' +
            (canKill ? '<button class="danger" data-action="kill" data-name="' + esc(m.name) + '">Kill</button>' : '') +
          '</div>' : '') +
        '</div>';
      }).join("");

      container.querySelectorAll(".member-card").forEach((el) => {
        el.addEventListener("click", (e) => {
          const btn = e.target.closest("button");
          const name = el.getAttribute("data-member");
          if (btn) {
            e.stopPropagation();
            const act = btn.getAttribute("data-action");
            if (act === "kill") return handleKill(name);
            state.selectedMember = name;
            state.inspectorTab = act === "diff" ? "diff" : "logs";
            syncTabs();
            renderRoster();
            loadInspector();
            return;
          }
          state.selectedMember = name;
          renderRoster();
          loadInspector();
        });
      });
    }

    function renderBoard(autoScroll = false) {
      const container = $("boardList");
      $("msgCount").textContent = state.messages.length + " msgs";
      if (state.messages.length === 0) {
        container.innerHTML = '<div class="empty">No messages on the board yet.</div>';
        return;
      }
      container.innerHTML = state.messages.map((m) =>
        '<div class="msg ' + esc(m.kind) + '">' +
          '<div class="msg-head">' +
            '<span class="msg-author">@' + esc(m.author) + '</span>' +
            '<span class="msg-kind">' + esc(m.kind) + '</span>' +
            '<span>#' + esc(m.id) + '</span>' +
            '<span style="margin-left:auto">' + esc(shortTime(m.createdAt)) + '</span>' +
          '</div>' +
          '<div class="msg-body">' + highlightMentions(m.content) + '</div>' +
        '</div>'
      ).join("");
      if (autoScroll) container.scrollTop = container.scrollHeight;
    }

    async function loadInspector() {
      if (!state.swarmId || !state.selectedMember) return;
      $("inspectorTitle").textContent = "@" + state.selectedMember;
      if (state.inspectorTab === "logs") {
        const data = await api("/api/swarms/" + encodeURIComponent(state.swarmId) + "/members/" + encodeURIComponent(state.selectedMember) + "/logs?limit=200");
        state.logs = data.logs || [];
      } else {
        const data = await api("/api/swarms/" + encodeURIComponent(state.swarmId) + "/members/" + encodeURIComponent(state.selectedMember) + "/diff");
        state.diff = data.diff || null;
      }
      renderInspector();
    }

    function colorizeDiff(patch) {
      if (!patch) return "(no tracked diff)";
      return patch.split("\\n").map((line) => {
        if (line.startsWith("+") && !line.startsWith("+++")) return '<span class="diff-add">' + esc(line) + '</span>';
        if (line.startsWith("-") && !line.startsWith("---")) return '<span class="diff-del">' + esc(line) + '</span>';
        if (line.startsWith("@@")) return '<span class="diff-hunk">' + esc(line) + '</span>';
        return esc(line);
      }).join("\\n");
    }

    function renderInspector() {
      const body = $("inspectorBody");
      if (!state.selectedMember) {
        body.innerHTML = '<div class="empty">Select a worker from the roster to view live logs or git diff.</div>';
        return;
      }
      if (state.inspectorTab === "logs") {
        if (state.logs.length === 0) {
          body.innerHTML = '<div class="empty">No logs yet for @' + esc(state.selectedMember) + '.</div>';
          return;
        }
        body.innerHTML = state.logs.map((l) =>
          '<div class="log-line ' + esc(l.stream) + '">' +
            '<span class="log-ts">' + esc(shortTime(l.timestamp)) + '</span>' +
            '[' + esc(l.type || l.stream) + '] ' + esc(l.text) +
          '</div>'
        ).join("");
        body.scrollTop = body.scrollHeight;
      } else {
        const d = state.diff;
        if (!d) {
          body.innerHTML = '<div class="empty">Loading diff...</div>';
          return;
        }
        body.innerHTML =
          '<div style="display:flex;gap:8px;margin-bottom:10px">' +
            '<button id="btnDryMerge">Dry-Run Merge</button>' +
            '<button id="btnMerge" class="primary">Merge to Main</button>' +
            '<button id="btnReloadDiff">Reload</button>' +
          '</div>' +
          '<div id="mergeStatus" class="member-meta" style="margin-bottom:8px"></div>' +
          '<div class="member-meta" style="margin-bottom:8px">' +
            'path: ' + esc(d.workspacePath) + '<br/>' +
            (d.gitBranch ? 'branch: ' + esc(d.gitBranch) + '<br/>' : '') +
            'status: ' + esc(d.statusShort || "(clean)") +
          '</div>' +
          (d.commitsAhead && d.commitsAhead.length ? '<div class="member-meta" style="margin-bottom:8px">commits:<br/>' + esc(d.commitsAhead.join("\\n")) + '</div>' : '') +
          '<pre class="diff">' + colorizeDiff(d.diffPatch) + '</pre>';
        $("btnReloadDiff").onclick = () => loadInspector();
        $("btnDryMerge").onclick = () => handleMerge(state.selectedMember, true);
        $("btnMerge").onclick = () => handleMerge(state.selectedMember, false);
      }
    }

    async function handleMerge(name, dryRun) {
      if (!dryRun && !confirm("Merge @" + name + "'s workspace changes into the main workspace?")) return;
      const res = await api("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: "merge",
          ctx: { swarmId: state.swarmId, member: "coordinator", cwd: state.swarm.rootCwd },
          params: { name, dryRun },
        }),
      });
      const el = $("mergeStatus");
      if (el) {
        el.style.color = res.ok ? "var(--green)" : "var(--red)";
        el.textContent = res.ok ? res.result.summary : res.error;
      }
    }

    async function handleKill(name) {
      if (!confirm("Permanently kill @" + name + " and delete its isolated workspace?")) return;
      const res = await api("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: "kill",
          ctx: { swarmId: state.swarmId, member: "coordinator", cwd: state.swarm.rootCwd },
          params: { name },
        }),
      });
      if (!res.ok) alert(res.error);
      await loadSwarmDetail(state.swarmId);
    }

    async function handlePost() {
      const text = $("postInput").value.trim();
      if (!text || !state.swarmId) return;
      $("postInput").value = "";
      const res = await api("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: "post",
          ctx: { swarmId: state.swarmId, member: "coordinator", cwd: state.swarm.rootCwd },
          params: { content: text },
        }),
      });
      if (!res.ok) alert(res.error);
    }

    function syncTabs() {
      $("tabLogs").classList.toggle("active", state.inspectorTab === "logs");
      $("tabDiff").classList.toggle("active", state.inspectorTab === "diff");
    }

    function renderAll() {
      renderHeader();
      renderRoster();
      renderBoard(true);
      renderInspector();
    }

    $("swarmSelect").addEventListener("change", async (e) => {
      state.swarmId = e.target.value;
      state.selectedMember = null;
      history.replaceState(null, "", "/?swarm=" + encodeURIComponent(state.swarmId));
      await loadSwarmDetail(state.swarmId);
      connectSSE(state.swarmId);
    });
    $("refreshBtn").addEventListener("click", () => loadSwarms());
    $("postBtn").addEventListener("click", () => handlePost());
    $("postInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) handlePost();
    });
    $("tabLogs").addEventListener("click", () => {
      state.inspectorTab = "logs";
      syncTabs();
      loadInspector();
    });
    $("tabDiff").addEventListener("click", () => {
      state.inspectorTab = "diff";
      syncTabs();
      loadInspector();
    });

    loadSwarms();
  </script>
</body>
</html>`;
}
