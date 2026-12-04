(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.escapeHtml(String(s ?? ""));
  const runs = new Map();
  let cfg = { maxIdeaChars: 4000, defaultBudgetUsd: 5, maxBudgetUsd: 25 };
  let es = null;
  let drawerView = null; // { kind: "task" | "run", runId, taskId }

  const COLUMNS = [
    { id: "idea", title: "Ideas" },
    { id: "pm", title: "1 · Product Manager" },
    { id: "engineer", title: "2 · Engineer" },
    { id: "qa", title: "3 · QA" },
    { id: "sre", title: "4 · SRE" },
    { id: "done", title: "Released / Blocked" },
  ];
  const STAGE_NAME = { pm: "Product Manager", engineer: "Engineer", qa: "QA", sre: "SRE" };
  const RUN_STATUS = {
    queued: ["Queued", "muted"],
    running: ["Running", "info"],
    awaiting_approval: ["Needs your approval", "warn"],
    deployed: ["DEPLOYED", "ok"],
    deployed_simulated: ["DEPLOYED (Simulated)", "ok"],
    blocked: ["BLOCKED", "bad"],
    failed: ["FAILED", "bad"],
    interrupted: ["INTERRUPTED", "warn"],
  };
  const TASK_STATUS = {
    running: ["Working…", "info"],
    awaiting_approval: ["Needs your approval", "warn"],
    passed: ["Gate passed", "ok"],
    rejected: ["Sent back", "warn"],
    error: ["Error", "bad"],
  };
  const money = (n) => `$${Number(n || 0).toFixed(2)}`;

  async function api(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) }, credentials: "same-origin" });
    const body = res.headers.get("content-type")?.includes("json") ? await res.json().catch(() => ({})) : await res.text();
    if (res.status === 401 && !path.startsWith("/api/auth")) {
      showAuth();
      throw new Error("Please sign in.");
    }
    if (!res.ok) throw new Error((body && body.error) || `Request failed (${res.status})`);
    return body;
  }
  const post = (path, data) => api(path, { method: "POST", body: JSON.stringify(data || {}) });

  function shortIdea(s, n = 70) {
    const one = String(s).replace(/\s+/g, " ").trim();
    return one.length > n ? one.slice(0, n - 1) + "…" : one;
  }
  const pill = ([label, tone]) => `<span class="pill ${tone}">${esc(label)}</span>`;

  // ---------------- auth ----------------
  let signupMode = false;
  function setAuthMode(signup, open) {
    signupMode = signup;
    $("auth-title").textContent = signup ? "Create your account" : "Sign in";
    $("auth-submit").textContent = signup ? "Create account" : "Sign in";
    $("password").autocomplete = signup ? "new-password" : "current-password";
    $("auth-switch").innerHTML = signup
      ? `Already have an account? <a href="#" id="to-login">Sign in</a>`
      : open ? `New here? <a href="#" id="to-signup">Create an account</a>` : "";
  }
  function showAuth(open) {
    if (es) es.close();
    $("app").hidden = true;
    $("logout").hidden = $("who").hidden = $("mode").hidden = true;
    $("auth").hidden = false;
    if (open !== undefined) setAuthMode(signupMode && open, open);
    $("email").focus();
  }
  $("auth").addEventListener("click", (e) => {
    if (e.target.id === "to-signup") { e.preventDefault(); setAuthMode(true, true); }
    if (e.target.id === "to-login") { e.preventDefault(); setAuthMode(false, true); }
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
    showAuth(me.signupOpen);
  });

  // ---------------- board ----------------
  function render() {
    const filter = $("run-filter").value;
    const list = [...runs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const shown = filter ? list.filter((r) => r.id === filter) : list;
    const cols = Object.fromEntries(COLUMNS.map((c) => [c.id, []]));

    for (const r of shown) {
      const title = esc(shortIdea(r.idea));
      const budget = `<span class="muted">${money(r.costUsd)} / ${money(r.budgetUsd)}</span>`;
      cols.idea.push(`<button class="card run" data-run="${r.id}">
        <div class="card-title">${title}</div>
        <div class="card-meta">${pill(RUN_STATUS[r.status] || [r.status, "muted"])} ${budget}</div>
        ${r.lastDecision ? `<div class="card-note sup">🧭 ${esc(r.lastDecision.allowed ? r.lastDecision.action : `refused: ${r.lastDecision.action}`)}</div>` : ""}
        <meter class="meter" min="0" max="${r.budgetUsd}" high="${r.budgetUsd * 0.8}" value="${Math.min(r.costUsd, r.budgetUsd)}" aria-label="Budget used"></meter>
        ${r.lastEvent ? `<div class="card-note">${esc(r.lastEvent.message)}</div>` : ""}
      </button>`);
      for (const t of r.tasks) {
        const extra = [t.verdict ? t.verdict.replace(/_/g, " ") : null, t.toolCalls ? `${t.toolCalls} tools` : null, t.messages ? `${t.messages} msg` : null, t.execPassed + t.execFailed ? `${t.execPassed}✓ ${t.execFailed}✗ runs` : null, t.costUsd ? money(t.costUsd) : null].filter(Boolean).join(" · ");
        const note = t.status === "running" && t.lastStep ? `▸ ${t.lastStep.detail}` : t.error || t.reason;
        cols[t.stage].push(`<button class="card task ${t.status}${t.mode === "prep" ? " prep" : ""}" data-run="${r.id}" data-task="${t.id}">
          <div class="card-title">${title}</div>
          <div class="card-meta">${pill(TASK_STATUS[t.status] || [t.status, "muted"])} <span class="muted">${t.mode === "prep" ? "Prep (parallel)" : "#" + t.attempt}${extra ? " · " + esc(extra) : ""}</span></div>
          <div class="card-note">${esc(note)}${t.simulated ? " <em>[Simulated]</em>" : ""}</div>
          <div class="card-model muted">${esc(t.model || "")}</div>
        </button>`);
      }
      if (!["queued", "running", "awaiting_approval"].includes(r.status)) {
        const live = r.deployment && !r.deployment.stoppedAt;
        cols.done.push(`<button class="card run outcome" data-run="${r.id}">
          <div class="card-title">${title}</div>
          <div class="card-meta">${pill(RUN_STATUS[r.status] || [r.status, "muted"])} ${live ? `<span class="live">● live</span>` : ""}</div>
          <div class="card-note">${esc(r.finalSummary || "")}</div>
        </button>`);
      }
    }

    $("board").innerHTML = COLUMNS.map((c) => `<section class="column" aria-label="${esc(c.title)}">
      <h2>${esc(c.title)} <span class="count">${cols[c.id].length}</span></h2>
      <div class="cards">${cols[c.id].join("") || `<p class="empty">Nothing here yet</p>`}</div>
    </section>`).join("");

    const sel = $("run-filter");
    const current = sel.value;
    sel.innerHTML = `<option value="">All runs</option>` + list.slice().reverse().map((r) => `<option value="${r.id}">${esc(shortIdea(r.idea, 50))}</option>`).join("");
    sel.value = runs.has(current) ? current : "";
  }
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  // ---------------- drawer ----------------
  function openDrawer(title, html) {
    $("drawer-title").textContent = title;
    $("drawer-body").innerHTML = html;
    $("drawer").hidden = false;
  }
  function closeDrawer() { $("drawer").hidden = true; drawerView = null; }

  function handoffHtml(h) {
    const ul = (xs) => xs && xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : `<p class="muted">None</p>`;
    return `<div class="handoff"><h3>Handoff Packet</h3><dl>
      <dt>Stage Completed</dt><dd>${esc(h.stageCompleted)}</dd>
      <dt>Key Artifacts / Decisions</dt><dd>${ul(h.keyArtifactsDecisions)}</dd>
      <dt>Assumptions &amp; Constraints</dt><dd>${ul(h.assumptionsConstraints)}</dd>
      <dt>Open Risks or Edge Cases</dt><dd>${ul(h.openRisksEdgeCases)}</dd>
      <dt>Next Owner &amp; Required Action</dt><dd>${esc(h.nextOwnerRequiredAction)}</dd>
    </dl></div>`;
  }

  function execHtml(list) {
    if (!list.length) return "";
    return `<h3>Real execution</h3>${list.map((e) => `<details class="exec ${e.passed ? "ok" : "bad"}">
      <summary>${e.passed ? "✅" : "❌"} ${esc(e.label)} <span class="muted">${(e.durationMs / 1000).toFixed(1)} s</span></summary>
      <pre><code>$ ${esc(e.command)}\n${esc(e.output)}</code></pre></details>`).join("")}`;
  }

  function approvalHtml(run, t) {
    if (t.status !== "awaiting_approval") return "";
    return `<div class="approval">
      <h3>Your decision</h3>
      <p class="muted">The ${esc(STAGE_NAME[t.stage])} gate passed. Approve to hand off, send it back with a note, or edit the artifact before approving.</p>
      <textarea id="decision-note" rows="2" placeholder="Note (required to send back)"></textarea>
      <div class="row">
        <button data-act="approve">Approve</button>
        <button class="ghost" data-act="send_back">Send back</button>
        <button class="ghost" data-act="edit-open">Edit artifact</button>
      </div>
      <div id="edit-box" hidden>
        <textarea id="edit-md" rows="14">${esc(t.output ? t.output.artifactMarkdown : "")}</textarea>
        <div class="row"><button data-act="edit">Save edit and approve</button></div>
      </div>
      <p id="decision-error" class="error" hidden></p>
    </div>`;
  }

  async function showTask(runId, taskId) {
    drawerView = { kind: "task", runId, taskId };
    const { run } = await api(`/api/runs/${runId}`);
    const t = run.tasks.find((x) => x.id === taskId);
    if (!t) return openDrawer("Not found", "");
    const usage = t.usage ? `${(t.usage.inputTokens + t.usage.outputTokens + t.usage.cacheReadTokens + t.usage.cacheWriteTokens).toLocaleString()} tokens · ${money(t.costUsd)}` : t.simulated ? "[Simulated]" : "";
    let html = `<p>${pill(TASK_STATUS[t.status] || [t.status, "muted"])} <span class="muted">Attempt ${t.attempt} · ${esc(t.reason)}${usage ? ` · ${esc(usage)}` : ""}${t.model ? ` · ${esc(t.model)}` : ""}</span></p>`;
    if (t.userNote) html += `<p class="note">${esc(t.userNote)}</p>`;
    if (t.error) html += `<p class="error">${esc(t.error)}</p>`;
    html += approvalHtml(run, t);
    if (t.steps && t.steps.length) {
      html += `<h3>Agent steps (${t.steps.length})</h3><ol class="steps">${t.steps.map((st) => `<li class="${st.kind}${st.ok ? "" : " refused"}"><span class="muted">${new Date(st.at).toLocaleTimeString()}</span> <span class="kind">${esc(st.kind)}</span> ${esc(st.detail)}</li>`).join("")}</ol>`;
    }
    html += execHtml(t.exec);
    if (t.output) {
      const o = t.output;
      if (o.verdict) html += `<p><strong>Gate verdict:</strong> ${o.verdict === "PASS" ? "PASS" : "REJECT (Return to Engineer)"}</p>`;
      if (o.releaseStatus) html += `<p><strong>Release status:</strong> ${esc(o.releaseStatus.replace(/_/g, " "))}</p>`;
      if (o.findings && o.findings.length) {
        html += `<h3>Findings</h3><ul>${o.findings.map((f) => `<li><strong>${esc(f.severity)}</strong>: ${esc(f.title)}${f.reproductionSteps ? `<br><span class="muted">Repro: ${esc(f.reproductionSteps)}</span>` : ""}<br><span class="muted">Fix: ${esc(f.requiredFix)}</span></li>`).join("")}</ul>`;
      }
      html += `<h3>Exit gate</h3><ul class="gate">${o.gateChecklist.map((c) => `<li><span class="pill ${c.status === "pass" ? "ok" : c.status === "fail" ? "bad" : "warn"}">${esc(c.status)}</span> ${esc(c.item)} <span class="muted">${esc(c.note)}</span></li>`).join("")}</ul>`;
      html += handoffHtml(o.handoff);
      html += `<h3>Artifact</h3><article class="md">${window.renderMarkdown(o.artifactMarkdown)}</article>`;
    }
    openDrawer(`${STAGE_NAME[t.stage]}: ${shortIdea(run.idea, 50)}`, html);
  }

  async function showRun(runId) {
    drawerView = { kind: "run", runId };
    const [{ run }, { files }] = await Promise.all([api(`/api/runs/${runId}`), api(`/api/runs/${runId}/files`)]);
    const d = run.deployment;
    let html = `<p>${pill(RUN_STATUS[run.status] || [run.status, "muted"])} <span class="muted">${run.mode === "mock" ? "Simulated agents" : esc(run.model)} · execution ${run.execution === "docker" ? "real (Docker)" : "off"} · ${run.approvalMode === "manual" ? "you approve each stage" : "automatic"}</span></p>
      <p><strong>Spend:</strong> ${money(run.costUsd)} of ${money(run.budgetUsd)} <span class="muted">(supervisor ${money(run.supervisorCostUsd)})</span></p>
      <meter class="meter big" min="0" max="${run.budgetUsd}" high="${run.budgetUsd * 0.8}" value="${Math.min(run.costUsd, run.budgetUsd)}" aria-label="Budget used"></meter>`;
    if (d) {
      html += d.stoppedAt
        ? `<p class="muted">Deployment ${esc(d.containerName)} stopped.</p>`
        : `<div class="deploy"><strong>Live app:</strong> <a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.url)}</a> <span class="muted">(container ${esc(d.containerName)})</span> <button class="ghost danger-text" data-act="stop-deploy">Stop</button></div>`;
    }
    const actions = [];
    if (["queued", "running", "awaiting_approval"].includes(run.status)) actions.push(`<button class="danger" data-act="cancel">Cancel run</button>`);
    if (["interrupted", "failed", "blocked"].includes(run.status)) {
      actions.push(`<label class="inline">Add budget $ <input type="number" id="extra-budget" min="0" step="0.5" value="${run.costUsd >= run.budgetUsd ? 2 : 0}"></label> <button data-act="resume">Resume</button>`);
    }
    if (actions.length) html += `<div class="row">${actions.join(" ")}</div><p id="run-error" class="error" hidden></p>`;
    const m = run.models || {};
    html += `<p class="muted">Models: supervisor ${esc(m.supervisor)}, PM ${esc(m.pm)}, Engineer ${esc(m.engineer)}, QA ${esc(m.qa)}, SRE ${esc(m.sre)}</p>`;
    html += `<h3>Idea</h3><p>${esc(run.idea)}</p>`;
    if (run.decisions && run.decisions.length) {
      html += `<h3>Supervisor decisions (${run.decisions.length})</h3><ol class="steps">${run.decisions.map((d) => `<li class="${d.allowed ? "" : "refused"}"><span class="muted">${new Date(d.at).toLocaleTimeString()}</span> ${d.allowed ? "✅" : "⛔"} <strong>${esc(d.action)}</strong> ${esc(d.detail)}${d.reason ? `<br><span class="muted">Refused by the rules: ${esc(d.reason)}</span>` : ""}</li>`).join("")}</ol>`;
    }
    if (run.messages && run.messages.length) {
      html += `<h3>Agent messages (${run.messages.length})</h3><ol class="steps">${run.messages.map((x) => `<li><span class="muted">${new Date(x.at).toLocaleTimeString()}</span> <strong>${esc(x.from)} → ${esc(x.to)}</strong>: ${esc(x.text)}</li>`).join("")}</ol>`;
    }
    const notes = (run.blackboard && run.blackboard.notes) || [];
    if (notes.length) html += `<h3>Blackboard notes</h3><ul>${notes.map((n) => `<li><strong>${esc(n.from)}</strong>: ${esc(n.text)}</li>`).join("")}</ul>`;
    if (run.finalSummary) html += `<h3>Final summary</h3><p>${esc(run.finalSummary)}</p>`;
    html += `<p><a href="/api/runs/${run.id}/report.md" target="_blank" rel="noopener">Open full report (Markdown)</a> · <a href="#" data-trace="${run.id}">Open trace</a></p>`;
    if (files.length) html += `<h3>Project files (${files.length})</h3><ul class="files">${files.map((f) => `<li><a href="#" data-file="${esc(f.path)}" data-run="${run.id}">${esc(f.path)}</a> <span class="muted">${(f.size / 1024).toFixed(1)} KB</span></li>`).join("")}</ul>`;
    html += `<h3>Timeline</h3><ol class="timeline">${run.events.map((e) => `<li class="${e.kind}"><span class="muted">${new Date(e.at).toLocaleTimeString()}</span> ${esc(e.message)}</li>`).join("")}</ol>`;
    openDrawer(shortIdea(run.idea, 60), html);
  }

  async function showFile(runId, p) {
    const text = await api(`/api/runs/${runId}/file?path=${encodeURIComponent(p)}`);
    const back = drawerView;
    openDrawer(p, `<p><a href="#" id="file-back">← Back</a></p><pre class="file"><code>${esc(text)}</code></pre>`);
    drawerView = back;
  }

  async function showTrace(runId) {
    const { spans, exporting } = await api(`/api/runs/${runId}/trace`);
    const back = drawerView;
    const byParent = new Map();
    for (const sp of spans) {
      const k = sp.parentId || "root";
      if (!byParent.has(k)) byParent.set(k, []);
      byParent.get(k).push(sp);
    }
    const ids = new Set(spans.map((sp) => sp.spanId));
    const t0 = spans.length ? Math.min(...spans.map((sp) => sp.startMs)) : 0;
    const rows = [];
    const walk = (sp, depth) => {
      const a = sp.attrs || {};
      const ms = sp.endMs - sp.startMs;
      const extra = sp.kind === "llm"
        ? ` · ${a["gen_ai.usage.input_tokens"] || 0} in / ${a["gen_ai.usage.output_tokens"] || 0} out · ${money(a["llm.cost_usd"])}${a["llm.tool_calls"] ? ` · → ${a["llm.tool_calls"]}` : ""}`
        : sp.kind === "exec" ? ` · exit ${a["exec.exit_code"]}` : "";
      const detail = sp.kind === "llm" ? `${a["input.value"] || ""}\n---\n${a["output.value"] || ""}` : sp.kind === "tool" ? `${a["tool.args"] || ""}\n---\n${a["tool.result"] || ""}` : sp.kind === "exec" ? `${a["exec.command"] || ""}\n${a["exec.output"] || ""}` : JSON.stringify(a, null, 2);
      rows.push(`<li class="span ${sp.kind} ${sp.status}" data-depth="${Math.min(depth, 6)}"><details><summary><span class="kind">${esc(sp.kind)}</span> ${esc(sp.name)} <span class="muted">+${((sp.startMs - t0) / 1000).toFixed(1)}s · ${ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s"}${esc(extra)}</span></summary><pre><code>${esc(detail)}</code></pre></details></li>`);
      for (const c of byParent.get(sp.spanId) || []) walk(c, depth + 1);
    };
    for (const sp of spans.filter((x) => !x.parentId || !ids.has(x.parentId))) walk(sp, 0);
    const llm = spans.filter((x) => x.kind === "llm");
    const tokens = llm.reduce((n, x) => n + (x.attrs["gen_ai.usage.input_tokens"] || 0) + (x.attrs["gen_ai.usage.output_tokens"] || 0), 0);
    openDrawer("Trace", `<p><a href="#" id="file-back">← Back</a></p>
      <p class="muted">${spans.length} spans · ${llm.length} model calls · ${tokens.toLocaleString()} tokens · ${spans.filter((x) => x.kind === "tool").length} tool calls · ${spans.filter((x) => x.kind === "exec").length} sandbox commands · export ${exporting ? "on" : "off"}</p>
      <ol class="trace">${rows.join("") || "<li>No spans yet.</li>"}</ol>`);
    drawerView = back;
  }

  function refreshDrawer() {
    if (!drawerView || $("drawer").hidden) return;
    if (document.activeElement && ["TEXTAREA", "INPUT"].includes(document.activeElement.tagName) && $("drawer").contains(document.activeElement)) return;
    const p = drawerView.kind === "task" ? showTask(drawerView.runId, drawerView.taskId) : showRun(drawerView.runId);
    p.catch(() => {});
  }

  const fail = (id, ex) => { const el = $(id); if (el) { el.textContent = ex.message; el.hidden = false; } };

  $("board").addEventListener("click", (e) => {
    const card = e.target.closest(".card");
    if (!card) return;
    openDrawer("Loading…", "");
    const p = card.dataset.task ? showTask(card.dataset.run, card.dataset.task) : showRun(card.dataset.run);
    p.catch((err) => openDrawer("Error", `<p class="error">${esc(err.message)}</p>`));
  });

  $("drawer").addEventListener("click", async (e) => {
    if (e.target.id === "drawer") return closeDrawer();
    if (e.target.id === "file-back") { e.preventDefault(); return refreshDrawerForce(); }
    const tr = e.target.closest("[data-trace]");
    if (tr) { e.preventDefault(); return showTrace(tr.dataset.trace).catch((err) => openDrawer("Error", `<p class="error">${esc(err.message)}</p>`)); }
    const file = e.target.closest("[data-file]");
    if (file) { e.preventDefault(); return showFile(file.dataset.run, file.dataset.file).catch(() => {}); }
    const act = e.target.dataset.act;
    if (!act || !drawerView) return;
    const runId = drawerView.runId;
    try {
      if (act === "edit-open") { $("edit-box").hidden = false; return; }
      if (act === "approve" || act === "send_back") await post(`/api/runs/${runId}/decision`, { action: act, note: $("decision-note").value });
      if (act === "edit") await post(`/api/runs/${runId}/decision`, { action: "edit", artifactMarkdown: $("edit-md").value, note: $("decision-note").value });
      if (act === "cancel") await post(`/api/runs/${runId}/cancel`);
      if (act === "resume") await post(`/api/runs/${runId}/resume`, { extraBudgetUsd: Number($("extra-budget").value || 0) });
      if (act === "stop-deploy") await post(`/api/runs/${runId}/deployment/stop`);
      refreshDrawerForce();
    } catch (ex) {
      fail(["approve", "send_back", "edit"].includes(act) ? "decision-error" : "run-error", ex);
    }
  });
  function refreshDrawerForce() {
    if (!drawerView) return;
    (drawerView.kind === "task" ? showTask(drawerView.runId, drawerView.taskId) : showRun(drawerView.runId)).catch(() => {});
  }
  $("drawer-close").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
  $("run-filter").addEventListener("change", render);

  const ideaEl = $("idea");
  const updateCount = () => { $("count").textContent = `${ideaEl.value.length} / ${cfg.maxIdeaChars}`; };
  ideaEl.addEventListener("input", updateCount);

  $("idea-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("form-error").hidden = true;
    $("start").disabled = true;
    try {
      const { run } = await post("/api/runs", { idea: ideaEl.value, approvalMode: $("manual").checked ? "manual" : "auto", budgetUsd: Number($("budget").value) });
      runs.set(run.id, run);
      ideaEl.value = "";
      updateCount();
      $("run-filter").value = "";
      render();
    } catch (ex) {
      fail("form-error", ex);
    } finally {
      $("start").disabled = false;
    }
  });

  function connect() {
    if (es) es.close();
    es = new EventSource("/api/events");
    es.addEventListener("open", () => { $("conn").textContent = "● live"; $("conn").className = "live"; });
    es.addEventListener("error", () => { $("conn").textContent = "reconnecting…"; $("conn").className = "muted"; });
    let drawerTimer = null;
    es.addEventListener("run", (ev) => {
      const r = JSON.parse(ev.data);
      runs.set(r.id, r);
      scheduleRender();
      if (drawerView && drawerView.runId === r.id) {
        clearTimeout(drawerTimer);
        drawerTimer = setTimeout(refreshDrawer, 400);
      }
    });
  }

  async function startApp(user) {
    $("auth").hidden = true;
    $("app").hidden = false;
    $("who").textContent = user.email;
    $("who").hidden = $("logout").hidden = $("mode").hidden = false;
    cfg = await api("/api/config");
    $("mode").textContent = `${cfg.mode === "live" ? `${cfg.provider} agents` : "Simulated agents"} · ${cfg.execution === "docker" ? "Docker execution" : "no execution"}`;
    if (cfg.models) $("mode").title = Object.entries(cfg.models).map(([k, v]) => `${k}: ${v}`).join("\n");
    $("mode").className = `badge ${cfg.mode}`;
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

  async function init() {
    try {
      const me = await api("/api/auth/me");
      if (me.user) return startApp(me.user);
      setAuthMode(me.signupOpen, me.signupOpen);
      showAuth(me.signupOpen);
    } catch (ex) {
      document.body.insertAdjacentHTML("beforeend", `<p class="error">Could not load: ${esc(ex.message)}</p>`);
    }
  }
  init();
})();
