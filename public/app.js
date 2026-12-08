(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.escapeHtml(String(s ?? ""));
  const runs = new Map();
  let cfg = { maxIdeaChars: 4000, defaultBudgetUsd: 5, maxBudgetUsd: 25 };
  let es = null;
  let filter = "all";
  let drawer = null; // { kind: "task" | "run", runId, taskId?, tab }

  const STAGES = [
    { id: "pm", name: "Product Manager", short: "PM" },
    { id: "engineer", name: "Engineer", short: "Eng" },
    { id: "qa", name: "QA", short: "QA" },
    { id: "sre", name: "SRE", short: "SRE" },
  ];
  const STAGE = Object.fromEntries(STAGES.map((s) => [s.id, s]));
  const RUN_STATUS = {
    queued: ["Queued", "idle"],
    running: ["Running", "live"],
    awaiting_approval: ["Needs your approval", "rework"],
    deployed: ["Live", "go"],
    deployed_simulated: ["Released (simulated)", "go"],
    blocked: ["Blocked", "stop"],
    failed: ["Failed", "stop"],
    interrupted: ["Interrupted", "rework"],
  };
  const TASK = {
    running: ["●", "Working"],
    awaiting_approval: ["!", "Needs your approval"],
    passed: ["✓", "Gate passed"],
    rejected: ["↺", "Sent back"],
    error: ["✕", "Error"],
  };
  const FILTERS = [
    { id: "all", label: "All", test: () => true },
    { id: "needs", label: "Needs you", test: (r) => r.status === "awaiting_approval" },
    { id: "active", label: "In progress", test: (r) => ["queued", "running"].includes(r.status) },
    { id: "released", label: "Released", test: (r) => ["deployed", "deployed_simulated"].includes(r.status) },
    { id: "stopped", label: "Stopped", test: (r) => ["blocked", "failed", "interrupted"].includes(r.status) },
  ];
  const EXAMPLES = [
    "An ecommerce site where small shops list products with a SKU and customers check out",
    "A to-do list app with due dates and a filter for overdue tasks",
    "A URL shortener where an admin can delete links",
  ];
  const money = (n) => `$${Number(n || 0).toFixed(2)}`;
  const pill = ([label, tone]) => `<span class="status ${tone}">${esc(label)}</span>`;
  const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  function ago(iso) {
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return new Date(iso).toLocaleDateString();
  }

  // ---------------- API ----------------
  async function api(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) }, credentials: "same-origin" });
    const body = res.headers.get("content-type")?.includes("json") ? await res.json().catch(() => ({})) : await res.text();
    if (res.status === 401 && !path.startsWith("/api/auth")) {
      showAuth();
      throw new Error("Sign in to continue.");
    }
    if (!res.ok) throw new Error((body && body.error) || `Request failed (${res.status}).`);
    return body;
  }
  const post = (path, data) => api(path, { method: "POST", body: JSON.stringify(data || {}) });

  let toastTimer = null;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3500);
  }

  // ---------------- sign-in ----------------
  let signupMode = false;
  function setAuthMode(signup, open) {
    signupMode = signup;
    $("auth-title").textContent = signup ? "Create your account" : "Sign in";
    $("auth-submit").textContent = signup ? "Create account" : "Sign in";
    $("password").autocomplete = signup ? "new-password" : "current-password";
    $("pw-hint").hidden = !signup;
    $("auth-switch").innerHTML = signup
      ? `Already have an account? <a href="#" id="to-login">Sign in</a>`
      : open
        ? `New here? <a href="#" id="to-signup">Create an account</a>`
        : "";
  }
  function showAuth() {
    if (es) es.close();
    $("app").hidden = true;
    $("logout").hidden = $("who").hidden = $("mode").hidden = true;
    $("auth").hidden = false;
    $("email").focus();
  }
  $("auth").addEventListener("click", (e) => {
    if (e.target.id === "to-signup") (e.preventDefault(), setAuthMode(true, true));
    if (e.target.id === "to-login") (e.preventDefault(), setAuthMode(false, true));
  });
  $("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("auth-error").hidden = true;
    try {
      const { user } = await post(signupMode ? "/api/auth/signup" : "/api/auth/login", { email: $("email").value, password: $("password").value });
      $("password").value = "";
      startApp(user);
    } catch (ex) {
      $("auth-error").textContent = ex.message;
      $("auth-error").hidden = false;
    }
  });
  $("logout").addEventListener("click", async () => {
    await post("/api/auth/logout").catch(() => {});
    runs.clear();
    const me = await api("/api/auth/me");
    setAuthMode(false, me.signupOpen);
    showAuth();
  });

  // ---------------- board ----------------
  function stationState(r, stage) {
    const ts = r.tasks.filter((t) => t.stage === stage);
    const main = ts.filter((t) => t.mode !== "prep");
    const last = main[main.length - 1];
    if (ts.some((t) => t.status === "running")) return "active";
    if (last?.status === "awaiting_approval") return "waiting";
    if (last?.status === "passed") return "done";
    if (last?.status === "error" && ["failed", "blocked", "interrupted"].includes(r.status)) return "failed";
    return "";
  }

  function chip(r, t) {
    const [ico, label] = TASK[t.status] || ["·", t.status];
    const name = t.mode === "prep" ? "Early tests" : `#${t.attempt}`;
    const extra = t.verdict === "REJECT" ? " reject" : "";
    const title = `${STAGE[t.stage].name} ${t.mode === "prep" ? "(writing tests early)" : `attempt ${t.attempt}`}: ${label}${t.error ? ` (${t.error})` : ""}`;
    return `<button class="chip ${t.status}${t.mode === "prep" ? " prep" : ""}" data-run="${r.id}" data-task="${t.id}" title="${esc(title)}" aria-label="${esc(title)}">
      <span class="ico" aria-hidden="true">${ico}</span><span class="label">${esc(name)}${esc(extra)}</span>${t.costUsd ? `<span class="cost">${money(t.costUsd)}</span>` : ""}
    </button>`;
  }

  function lane(r) {
    const states = STAGES.map((s) => stationState(r, s.id));
    const released = ["deployed", "deployed_simulated"].includes(r.status);
    const stations = STAGES.map((s, i) => {
      const st = states[i];
      const prevDone = i > 0 && states[i - 1] === "done";
      const cls = ["station", i === 0 ? "first" : "", st, st !== "done" && prevDone ? "reached" : ""].filter(Boolean).join(" ");
      const ts = r.tasks.filter((t) => t.stage === s.id);
      const running = ts.find((t) => t.status === "running");
      return `<div class="${cls}">
        <span class="dot" aria-hidden="true"></span>
        <span class="stage-name">${s.short}</span>
        <div class="chips">${ts.map((t) => chip(r, t)).join("")}</div>
        ${running && running.lastStep ? `<div class="live-step" title="${esc(running.lastStep.detail)}">${esc(running.lastStep.detail)}</div>` : ""}
      </div>`;
    });
    const sreDone = states[3] === "done";
    const live = r.deployment && !r.deployment.stoppedAt;
    const relCls = ["station", "last", released ? "done" : "", sreDone && !released ? "reached" : ""].filter(Boolean).join(" ");
    const relBody = live
      ? `<a href="${esc(r.deployment.url)}" target="_blank" rel="noopener">Open app</a>`
      : released
        ? "Released"
        : ["blocked", "failed"].includes(r.status)
          ? `<span class="hint">Stopped</span>`
          : r.status === "interrupted"
            ? `<span class="hint">Interrupted</span>`
            : "";
    const dl = r.hasCode ? `<a class="dl" href="/api/runs/${r.id}/download.zip" download>Download code</a>` : "";
    stations.push(`<div class="${relCls}"><span class="dot" aria-hidden="true"></span><span class="stage-name">Live</span><div class="release">${relBody}${dl}</div></div>`);
    const rework = (r.reworkCycles?.qa || 0) + (r.reworkCycles?.sre || 0) + (r.reworkCycles?.pm || 0);
    const note = released
      ? rework
        ? `Released after ${rework} rework loop${rework > 1 ? "s" : ""}.`
        : "Released with no rework."
      : ["blocked", "failed", "interrupted"].includes(r.status)
        ? r.lastEvent?.message
        : r.lastEvent?.message;
    return `<div class="lane grid${r.status === "awaiting_approval" ? " needs" : ""}">
      <button class="lane-run" data-run="${r.id}">
        <div class="lane-title">${esc(r.idea)}</div>
        <div class="lane-meta">${pill(RUN_STATUS[r.status] || [r.status, "idle"])}<span>${esc(ago(r.createdAt))}</span>${r.mode === "mock" ? "<span>simulated agents</span>" : ""}</div>
        <div class="spend"><meter min="0" max="${r.budgetUsd}" high="${r.budgetUsd * 0.8}" value="${Math.min(r.costUsd, r.budgetUsd)}" aria-label="Spend"></meter>${money(r.costUsd)} of ${money(r.budgetUsd)}</div>
        ${note ? `<div class="lane-note">${esc(note)}</div>` : ""}
      </button>
      ${stations.join("")}
    </div>`;
  }

  function render() {
    const list = [...runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const f = FILTERS.find((x) => x.id === filter) || FILTERS[0];
    const shown = list.filter(f.test);

    $("filters").innerHTML = FILTERS.map((x) => {
      const n = list.filter(x.test).length;
      return `<button class="tab${x.id === "needs" && n ? " needs" : ""}" role="tab" aria-selected="${x.id === filter}" data-filter="${x.id}">${x.label}<span class="n">${n}</span></button>`;
    }).join("");

    const waiting = list.filter((r) => r.status === "awaiting_approval" && r.pendingApproval);
    $("attention").hidden = !waiting.length;
    $("attention").innerHTML = waiting
      .map((r) => {
        const t = r.tasks.find((x) => x.id === r.pendingApproval.taskId);
        return `<div class="attention-item"><p><strong>${esc(STAGE[r.pendingApproval.stage].name)}</strong> finished on “${esc(r.idea.slice(0, 80))}${r.idea.length > 80 ? "…" : ""}”. Approve it, send it back, or edit it.</p>
          <button class="btn quiet small" data-run="${r.id}" data-task="${t ? t.id : ""}">Review</button></div>`;
      })
      .join("");

    if (!list.length) {
      $("board").innerHTML = `<div class="empty-board"><strong>No runs yet</strong>Describe an idea above, or pick an example, and press Start run. The board shows each agent's work as it happens.</div>`;
      return;
    }
    const head = `<div class="board-head grid" aria-hidden="true"><div>Run</div>${STAGES.map((s) => `<div class="stage-h">${s.name}</div>`).join("")}<div class="stage-h">Live app</div></div>`;
    $("board").innerHTML = head + (shown.map(lane).join("") || `<div class="empty-board"><strong>Nothing here</strong>No runs match “${esc(f.label)}”.</div>`);
  }

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }
  setInterval(scheduleRender, 60_000); // keep "min ago" fresh

  // ---------------- drawer ----------------
  function openDrawer(kicker, title, tabs, body) {
    $("drawer-kicker").textContent = kicker;
    $("drawer-title").textContent = title;
    $("drawer-tabs").innerHTML = tabs.map((t) => `<button class="dtab" role="tab" aria-selected="${t.id === drawer.tab}" data-tab="${t.id}">${esc(t.label)}</button>`).join("");
    $("drawer-tabs").hidden = tabs.length < 2;
    $("drawer-body").innerHTML = body;
    if ($("drawer").hidden) {
      $("drawer").hidden = false;
      $("drawer-close").focus();
    }
  }
  function closeDrawer() {
    $("drawer").hidden = true;
    drawer = null;
  }

  function handoffHtml(h) {
    const ul = (xs) => (xs && xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : `<span class="hint">None</span>`);
    return `<div class="box handoff"><h3>Handoff packet</h3><dl>
      <dt>Stage completed</dt><dd>${esc(h.stageCompleted)}</dd>
      <dt>Key artifacts and decisions</dt><dd>${ul(h.keyArtifactsDecisions)}</dd>
      <dt>Assumptions and constraints</dt><dd>${ul(h.assumptionsConstraints)}</dd>
      <dt>Open risks and edge cases</dt><dd>${ul(h.openRisksEdgeCases)}</dd>
      <dt>Next owner and action</dt><dd>${esc(h.nextOwnerRequiredAction)}</dd>
    </dl></div>`;
  }

  function decisionHtml(t) {
    if (t.status !== "awaiting_approval") return "";
    return `<div class="box decision">
      <p><strong>The ${esc(STAGE[t.stage].name)} gate passed.</strong> Approve to hand off to the next agent, send it back with a note, or edit the output and approve.</p>
      <textarea id="decision-note" rows="2" placeholder="Note for the agent (required to send back)"></textarea>
      <div class="row">
        <button class="btn go" data-act="approve">Approve</button>
        <button class="btn quiet" data-act="send_back">Send back</button>
        <button class="btn quiet" data-act="edit-open">Edit output</button>
      </div>
      <div id="edit-box" hidden>
        <textarea id="edit-md" rows="14">${esc(t.output ? t.output.artifactMarkdown : "")}</textarea>
        <div class="row"><button class="btn go" data-act="edit">Save and approve</button></div>
      </div>
    </div>`;
  }

  async function showTask(runId, taskId, tab) {
    const { run } = await api(`/api/runs/${runId}`);
    const t = run.tasks.find((x) => x.id === taskId);
    if (!t) return;
    const o = t.output;
    const tabs = [
      { id: "result", label: "Result" },
      { id: "log", label: `Work log (${t.steps.length})` },
      ...(t.exec.length ? [{ id: "runs", label: `Real runs (${t.exec.length})` }] : []),
      ...(o ? [{ id: "output", label: t.stage === "pm" ? "Spec" : t.stage === "engineer" ? "Notes" : t.stage === "qa" ? "Report" : "Release plan" }] : []),
    ];
    drawer = { kind: "task", runId, taskId, tab: tabs.some((x) => x.id === tab) ? tab : "result" };
    let body = "";
    if (drawer.tab === "result") {
      const tokens = t.usage ? (t.usage.inputTokens + t.usage.outputTokens + t.usage.cacheReadTokens + t.usage.cacheWriteTokens).toLocaleString() : null;
      body += decisionHtml(t);
      body += `<dl class="facts">
        <dt>Status</dt><dd>${esc((TASK[t.status] || ["", t.status])[1])}${o?.verdict ? `, verdict ${esc(o.verdict)}` : ""}${o?.releaseStatus ? `, ${esc(o.releaseStatus.replace(/_/g, " ").toLowerCase())}` : ""}</dd>
        <dt>Supervisor asked</dt><dd>${esc(t.reason)}</dd>
        <dt>Model</dt><dd>${esc(t.simulated ? "simulated agent" : t.model)}</dd>
        ${tokens ? `<dt>Usage</dt><dd>${tokens} tokens, ${money(t.costUsd)}</dd>` : ""}
        ${t.userNote ? `<dt>Your note</dt><dd>${esc(t.userNote)}</dd>` : ""}
      </dl>`;
      if (t.error) body += `<p class="error">${esc(t.error)}</p>`;
      if (o?.findings?.length) {
        body += `<h3>Findings</h3><ul class="plain">${o.findings.map((f) => `<li><span class="tag ${f.severity === "Minor" ? "assumed" : "fail"}">${esc(f.severity)}</span> <strong>${esc(f.title)}</strong>${f.reproductionSteps ? `<br><span class="hint">Reproduce: ${esc(f.reproductionSteps)}</span>` : ""}<br><span class="hint">Fix: ${esc(f.requiredFix)}</span></li>`).join("")}</ul>`;
      }
      if (o) {
        body += `<h3>Exit gate</h3><ul class="plain gate">${o.gateChecklist.map((c) => `<li><span class="tag ${c.status}">${esc(c.status)}</span><span>${esc(c.item)} <span class="hint">${esc(c.note)}</span></span></li>`).join("")}</ul>`;
        body += handoffHtml(o.handoff);
      }
    } else if (drawer.tab === "log") {
      body = t.steps.length
        ? `<ol class="log">${t.steps.map((s) => `<li class="${s.kind}${s.ok ? "" : " refused"}"><span class="t">${time(s.at)}</span><span class="k">${esc(s.kind === "tool" ? (s.ok ? "tool" : "refused") : s.kind)}</span><span>${esc(s.detail)}</span></li>`).join("")}</ol>`
        : `<p class="hint">No steps yet.</p>`;
    } else if (drawer.tab === "runs") {
      body = t.exec
        .map((e) => `<details class="exec ${e.passed ? "" : "bad"}"><summary>${e.passed ? "Passed" : "Failed"}: ${esc(e.label)} <span class="hint">${(e.durationMs / 1000).toFixed(1)} s</span></summary><pre>$ ${esc(e.command)}\n${esc(e.output)}</pre></details>`)
        .join("");
    } else if (drawer.tab === "output") {
      body = `<article class="md">${window.renderMarkdown(o.artifactMarkdown)}</article>`;
    }
    const where = t.mode === "prep" ? "writing tests early" : `attempt ${t.attempt}`;
    openDrawer(`${STAGE[t.stage].name}, ${where}`, run.idea, tabs, body);
  }

  async function showRun(runId, tab) {
    const { run } = await api(`/api/runs/${runId}`);
    const tabs = [
      { id: "overview", label: "Overview" },
      { id: "decisions", label: `Supervisor (${run.decisions.length})` },
      { id: "messages", label: `Messages (${run.messages.length})` },
      { id: "files", label: "Files" },
      { id: "trace", label: "Trace" },
      { id: "timeline", label: "Timeline" },
    ];
    drawer = { kind: "run", runId, tab: tabs.some((x) => x.id === tab) ? tab : "overview" };
    let body = "";
    if (drawer.tab === "overview") {
      const d = run.deployment;
      const m = run.models || {};
      if (d && !d.stoppedAt) {
        body += `<div class="box live-app"><p><strong>The app is running.</strong> <a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.url)}</a></p>
          ${d.adminToken ? `<p class="hint">Admin token for its admin actions: <button class="btn quiet small" data-act="reveal">Show</button> <code id="admin-token" hidden>${esc(d.adminToken)}</code></p>` : ""}
          <div class="row"><button class="btn danger small" data-act="stop-deploy">Stop the app</button></div></div>`;
      }
      if (["queued", "running", "awaiting_approval"].includes(run.status)) body += `<div class="row"><button class="btn danger small" data-act="cancel">Cancel run</button></div>`;
      if (["interrupted", "failed", "blocked"].includes(run.status)) {
        body += `<div class="box"><p>This run stopped. Resume picks up from the last approved stage.</p>
          <div class="row"><label class="budget">Add to spend cap $<input type="number" id="extra-budget" min="0" step="0.5" value="${run.costUsd >= run.budgetUsd ? 2 : 0}"></label><button class="btn primary small" data-act="resume">Resume run</button></div></div>`;
      }
      body += `<dl class="facts">
        <dt>Status</dt><dd>${pill(RUN_STATUS[run.status] || [run.status, "idle"])}</dd>
        <dt>Spend</dt><dd>${money(run.costUsd)} of ${money(run.budgetUsd)} (supervisor ${money(run.supervisorCostUsd)})</dd>
        <dt>Models</dt><dd>${run.mode === "mock" ? "simulated agents" : `supervisor ${esc(m.supervisor)}, PM ${esc(m.pm)}, Engineer ${esc(m.engineer)}, QA ${esc(m.qa)}, SRE ${esc(m.sre)}`}</dd>
        <dt>Code execution</dt><dd>${run.execution === "docker" ? "real, in Docker" : "off (results are simulated)"}</dd>
        <dt>Approvals</dt><dd>${run.approvalMode === "manual" ? "you approve each stage" : "automatic"}</dd>
        <dt>Started</dt><dd>${esc(new Date(run.createdAt).toLocaleString())}</dd>
      </dl>`;
      body += `<h3>Idea</h3><p>${esc(run.idea)}</p>`;
      if (run.finalSummary) body += `<h3>Summary</h3><p>${esc(run.finalSummary)}</p>`;
      body += `<p><a href="/api/runs/${run.id}/report.md" target="_blank" rel="noopener">Open the full report (Markdown)</a></p>`;
      if ((run.blackboard?.codeVersion || 0) > 0) body += `<p><a class="btn quiet small" href="/api/runs/${run.id}/download.zip" download>Download code (.zip)</a> <span class="hint">Every file the agents wrote, plus the Dockerfile, run report and how to run it.</span></p>`;
    } else if (drawer.tab === "decisions") {
      body = run.decisions.length
        ? `<p class="hint">Every move the supervisor proposed, and whether the pipeline rules allowed it.</p><ol class="log">${run.decisions.map((d) => `<li class="${d.allowed ? "" : "refused"}"><span class="t">${time(d.at)}</span><span class="k">${d.allowed ? "allowed" : "refused"}</span><span><strong>${esc(d.action)}</strong> ${esc(d.detail)}${d.reason ? `<br>${esc(d.reason)}` : ""}</span></li>`).join("")}</ol>`
        : `<p class="hint">No decisions yet.</p>`;
    } else if (drawer.tab === "messages") {
      const notes = (run.blackboard && run.blackboard.notes) || [];
      body = run.messages.length
        ? `<ol class="log">${run.messages.map((x) => `<li class="message"><span class="t">${time(x.at)}</span><span class="k">${esc(x.from)} → ${esc(x.to)}</span><span>${esc(x.text)}</span></li>`).join("")}</ol>`
        : `<p class="hint">The agents haven't messaged each other yet.</p>`;
      if (notes.length) body += `<h3>Shared notes</h3><ul class="plain">${notes.map((n) => `<li><strong>${esc(n.from)}</strong>: ${esc(n.text)}</li>`).join("")}</ul>`;
    } else if (drawer.tab === "files") {
      const { files } = await api(`/api/runs/${runId}/files`);
      body = files.length
        ? `<p><a class="btn quiet small" href="/api/runs/${runId}/download.zip" download>Download all as .zip</a></p><ul class="files">${files.map((f) => `<li><a href="#" data-file="${esc(f.path)}">${esc(f.path)}</a> <span class="size">${(f.size / 1024).toFixed(1)} KB</span></li>`).join("")}</ul><div id="file-view"></div>`
        : `<p class="hint">No files yet. The Engineer writes them.</p>`;
    } else if (drawer.tab === "trace") {
      body = await traceHtml(runId);
    } else if (drawer.tab === "timeline") {
      body = `<ol class="log">${run.events.map((e) => `<li class="${e.kind === "error" ? "refused" : e.kind === "gate" ? "guardrail" : ""}"><span class="t">${time(e.at)}</span><span class="k">${esc(e.kind)}</span><span>${esc(e.message)}</span></li>`).join("")}</ol>`;
    }
    openDrawer("Run", run.idea, tabs, body);
  }

  async function traceHtml(runId) {
    const { spans, exporting } = await api(`/api/runs/${runId}/trace`);
    if (!spans.length) return `<p class="hint">No trace yet.</p>`;
    const byParent = new Map();
    for (const sp of spans) {
      const k = sp.parentId || "root";
      if (!byParent.has(k)) byParent.set(k, []);
      byParent.get(k).push(sp);
    }
    const ids = new Set(spans.map((sp) => sp.spanId));
    const t0 = Math.min(...spans.map((sp) => sp.startMs));
    const rows = [];
    const walk = (sp, depth) => {
      const a = sp.attrs || {};
      const ms = sp.endMs - sp.startMs;
      const extra =
        sp.kind === "llm"
          ? `, ${a["gen_ai.usage.input_tokens"] || 0} in / ${a["gen_ai.usage.output_tokens"] || 0} out, ${money(a["llm.cost_usd"])}${a["llm.tool_calls"] ? `, called ${a["llm.tool_calls"]}` : ""}`
          : sp.kind === "exec"
            ? `, exit ${a["exec.exit_code"]}`
            : "";
      const detail =
        sp.kind === "llm"
          ? `${a["input.value"] || ""}\n---\n${a["output.value"] || ""}`
          : sp.kind === "tool"
            ? `${a["tool.args"] || ""}\n---\n${a["tool.result"] || ""}`
            : sp.kind === "exec"
              ? `${a["exec.command"] || ""}\n${a["exec.output"] || ""}`
              : JSON.stringify(a, null, 2);
      rows.push(`<li class="${sp.kind} ${sp.status}" data-depth="${Math.min(depth, 6)}"><details><summary><span class="kind">${esc(sp.kind)}</span>${esc(sp.name)} <span class="muted">at ${((sp.startMs - t0) / 1000).toFixed(1)} s, took ${ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s"}${esc(extra)}</span></summary><pre>${esc(detail)}</pre></details></li>`);
      for (const c of byParent.get(sp.spanId) || []) walk(c, depth + 1);
    };
    for (const sp of spans.filter((x) => !x.parentId || !ids.has(x.parentId))) walk(sp, 0);
    const llm = spans.filter((x) => x.kind === "llm");
    const tokens = llm.reduce((n, x) => n + (x.attrs["gen_ai.usage.input_tokens"] || 0) + (x.attrs["gen_ai.usage.output_tokens"] || 0), 0);
    return `<p class="hint">${llm.length} model calls, ${tokens.toLocaleString()} tokens, ${spans.filter((x) => x.kind === "tool").length} tool calls, ${spans.filter((x) => x.kind === "exec").length} sandbox commands. External export ${exporting ? "on" : "off"}.</p><ol class="trace">${rows.join("")}</ol>`;
  }

  function reopen(tab) {
    if (!drawer) return Promise.resolve();
    return drawer.kind === "task" ? showTask(drawer.runId, drawer.taskId, tab ?? drawer.tab) : showRun(drawer.runId, tab ?? drawer.tab);
  }
  const fail = (err) => toast(err.message);

  document.addEventListener("click", (e) => {
    const tab = e.target.closest("[data-filter]");
    if (tab) {
      filter = tab.dataset.filter;
      return render();
    }
    const opener = e.target.closest("[data-run]");
    if (opener && !e.target.closest("#drawer")) {
      e.preventDefault();
      const p = opener.dataset.task ? showTask(opener.dataset.run, opener.dataset.task, "result") : showRun(opener.dataset.run, "overview");
      return p.catch(fail);
    }
    const ex = e.target.closest("[data-example]");
    if (ex) {
      $("idea").value = ex.dataset.example;
      updateCount();
      return $("idea").focus();
    }
  });

  $("drawer").addEventListener("click", async (e) => {
    if (e.target.id === "drawer") return closeDrawer();
    const dtab = e.target.closest("[data-tab]");
    if (dtab) return reopen(dtab.dataset.tab).catch(fail);
    const file = e.target.closest("[data-file]");
    if (file) {
      e.preventDefault();
      const text = await api(`/api/runs/${drawer.runId}/file?path=${encodeURIComponent(file.dataset.file)}`).catch(fail);
      if (typeof text === "string") $("file-view").innerHTML = `<h3>${esc(file.dataset.file)}</h3><pre class="file">${esc(text)}</pre>`;
      return;
    }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act || !drawer) return;
    const runId = drawer.runId;
    try {
      if (act === "edit-open") return ($("edit-box").hidden = false);
      if (act === "reveal") return ($("admin-token").hidden = !$("admin-token").hidden);
      if (act === "approve") (await post(`/api/runs/${runId}/decision`, { action: "approve", note: $("decision-note").value }), toast("Approved. The next agent is starting."));
      if (act === "send_back") (await post(`/api/runs/${runId}/decision`, { action: "send_back", note: $("decision-note").value }), toast("Sent back with your note."));
      if (act === "edit") (await post(`/api/runs/${runId}/decision`, { action: "edit", artifactMarkdown: $("edit-md").value, note: $("decision-note").value }), toast("Saved your edit and approved."));
      if (act === "cancel") {
        if (!confirm("Cancel this run? Work done so far is kept, and you can resume it later.")) return;
        await post(`/api/runs/${runId}/cancel`);
        toast("Run cancelled.");
      }
      if (act === "resume") (await post(`/api/runs/${runId}/resume`, { extraBudgetUsd: Number($("extra-budget").value || 0) }), toast("Run resumed."));
      if (act === "stop-deploy") {
        if (!confirm("Stop the running app? Its URL will stop working.")) return;
        await post(`/api/runs/${runId}/deployment/stop`);
        toast("App stopped.");
      }
      await reopen();
    } catch (ex) {
      fail(ex);
    }
  });
  $("drawer-close").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("drawer").hidden) closeDrawer();
  });

  // ---------------- composer ----------------
  const ideaEl = $("idea");
  const updateCount = () => {
    const n = ideaEl.value.length;
    $("count").textContent = n > cfg.maxIdeaChars * 0.8 ? `${n} of ${cfg.maxIdeaChars} characters` : "";
  };
  ideaEl.addEventListener("input", updateCount);
  ideaEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("idea-form").requestSubmit();
  });
  $("examples").innerHTML = EXAMPLES.map((x) => `<button type="button" class="example" data-example="${esc(x)}">${esc(x)}</button>`).join("");

  $("idea-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("form-error").hidden = true;
    $("start").disabled = true;
    try {
      const { run } = await post("/api/runs", { idea: ideaEl.value, approvalMode: $("manual").checked ? "manual" : "auto", budgetUsd: Number($("budget").value) });
      runs.set(run.id, run);
      ideaEl.value = "";
      updateCount();
      filter = "all";
      render();
      toast("Run started. The supervisor is assigning the PM.");
    } catch (ex) {
      $("form-error").textContent = ex.message;
      $("form-error").hidden = false;
    } finally {
      $("start").disabled = false;
    }
  });

  // ---------------- live updates ----------------
  function connect() {
    if (es) es.close();
    es = new EventSource("/api/events");
    es.addEventListener("open", () => {
      $("conn").textContent = "Live";
      $("conn").className = "conn on";
    });
    es.addEventListener("error", () => {
      $("conn").textContent = "Reconnecting…";
      $("conn").className = "conn";
    });
    let drawerTimer = null;
    es.addEventListener("run", (ev) => {
      const r = JSON.parse(ev.data);
      runs.set(r.id, r);
      scheduleRender();
      const typing = document.activeElement && ["TEXTAREA", "INPUT"].includes(document.activeElement.tagName) && $("drawer").contains(document.activeElement);
      if (drawer && drawer.runId === r.id && !typing && drawer.tab !== "files") {
        clearTimeout(drawerTimer);
        drawerTimer = setTimeout(() => reopen().catch(() => {}), 500);
      }
    });
  }

  async function startApp(user) {
    $("auth").hidden = true;
    $("app").hidden = false;
    $("who").textContent = user.email;
    $("who").hidden = $("logout").hidden = $("mode").hidden = false;
    cfg = await api("/api/config");
    $("mode").textContent = cfg.mode === "live" ? `${cfg.provider === "claude" ? "Claude" : "Gemini"} agents, ${cfg.execution === "docker" ? "real Docker" : "no execution"}` : `Simulated agents, ${cfg.execution === "docker" ? "real Docker" : "no execution"}`;
    $("mode").className = `mode ${cfg.mode}`;
    if (cfg.models) $("mode").title = Object.entries(cfg.models).map(([k, v]) => `${k}: ${v}`).join("\n");
    ideaEl.maxLength = cfg.maxIdeaChars;
    $("budget").value = cfg.defaultBudgetUsd;
    $("budget").max = cfg.maxBudgetUsd;
    updateCount();
    const { runs: list } = await api("/api/runs");
    runs.clear();
    for (const r of list) runs.set(r.id, r);
    render();
    connect();
  }

  (async function init() {
    try {
      const me = await api("/api/auth/me");
      if (me.user) return startApp(me.user);
      setAuthMode(me.signupOpen, me.signupOpen);
      showAuth();
    } catch (ex) {
      toast(`Could not load the board: ${ex.message}`);
    }
  })();
})();
