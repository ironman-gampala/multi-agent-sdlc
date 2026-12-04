(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.escapeHtml(String(s ?? ""));
  const runs = new Map();
  let cfg = { maxIdeaChars: 4000 };
  let token = null;
  try { token = localStorage.getItem("wo_token"); } catch {}

  const COLUMNS = [
    { id: "idea", title: "Ideas" },
    { id: "pm", title: "1 · Product Manager" },
    { id: "engineer", title: "2 · Engineer" },
    { id: "qa", title: "3 · QA" },
    { id: "sre", title: "4 · SRE" },
    { id: "done", title: "Released / Blocked" },
  ];
  const RUN_STATUS = {
    queued: ["Queued", "muted"],
    running: ["Running", "info"],
    deployed_simulated: ["DEPLOYED (Simulated)", "ok"],
    ready_for_deploy: ["READY FOR DEPLOY", "ok"],
    blocked: ["BLOCKED", "bad"],
    failed: ["FAILED", "bad"],
    interrupted: ["INTERRUPTED", "warn"],
  };
  const TASK_STATUS = {
    queued: ["Queued", "muted"],
    running: ["Working…", "info"],
    passed: ["Gate passed", "ok"],
    rejected: ["Sent back", "warn"],
    error: ["Error", "bad"],
  };

  async function api(path, opts = {}) {
    const headers = { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const res = await fetch(path, { ...opts, headers });
    if (res.status === 401) {
      const t = prompt("This board needs an access token (APP_TOKEN):");
      if (t) {
        token = t;
        try { localStorage.setItem("wo_token", t); } catch {}
        return api(path, opts);
      }
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
  }

  function shortIdea(s, n = 70) {
    const one = String(s).replace(/\s+/g, " ").trim();
    return one.length > n ? one.slice(0, n - 1) + "…" : one;
  }

  function pill([label, tone]) {
    return `<span class="pill ${tone}">${esc(label)}</span>`;
  }

  function render() {
    const filter = $("run-filter").value;
    const list = [...runs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const shown = filter ? list.filter((r) => r.id === filter) : list;
    const cols = Object.fromEntries(COLUMNS.map((c) => [c.id, []]));

    for (const r of shown) {
      const title = esc(shortIdea(r.idea));
      cols.idea.push(`<button class="card run" data-run="${r.id}">
        <div class="card-title">${title}</div>
        <div class="card-meta">${pill(RUN_STATUS[r.status] || [r.status, "muted"])} <span class="muted">${r.mode === "mock" ? "Simulated" : esc(r.model)}</span></div>
        ${r.lastEvent ? `<div class="card-note">${esc(r.lastEvent.message)}</div>` : ""}
      </button>`);
      for (const t of r.tasks) {
        const extra = t.verdict ? ` · ${t.verdict}` : t.releaseStatus ? ` · ${t.releaseStatus.replace(/_/g, " ")}` : "";
        cols[t.stage].push(`<button class="card task ${t.status}" data-run="${r.id}" data-task="${t.id}">
          <div class="card-title">${title}</div>
          <div class="card-meta">${pill(TASK_STATUS[t.status] || [t.status, "muted"])} <span class="muted">Attempt ${t.attempt}${esc(extra)}</span></div>
          <div class="card-note">${esc(t.error || t.reason)}${t.simulated ? " <em>[Simulated]</em>" : ""}</div>
        </button>`);
      }
      if (!["queued", "running"].includes(r.status)) {
        cols.done.push(`<button class="card run outcome" data-run="${r.id}">
          <div class="card-title">${title}</div>
          <div class="card-meta">${pill(RUN_STATUS[r.status] || [r.status, "muted"])}</div>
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

  // ---- detail drawer ----
  function openDrawer(title, html) {
    $("drawer-title").textContent = title;
    $("drawer-body").innerHTML = html;
    $("drawer").hidden = false;
    $("drawer-close").focus();
  }
  function closeDrawer() { $("drawer").hidden = true; }

  function handoffHtml(h) {
    const ul = (xs) => xs && xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : `<p class="muted">None</p>`;
    return `<div class="handoff"><h3>Handoff Packet</h3>
      <dl>
        <dt>Stage Completed</dt><dd>${esc(h.stageCompleted)}</dd>
        <dt>Key Artifacts / Decisions</dt><dd>${ul(h.keyArtifactsDecisions)}</dd>
        <dt>Assumptions &amp; Constraints</dt><dd>${ul(h.assumptionsConstraints)}</dd>
        <dt>Open Risks or Edge Cases</dt><dd>${ul(h.openRisksEdgeCases)}</dd>
        <dt>Next Owner &amp; Required Action</dt><dd>${esc(h.nextOwnerRequiredAction)}</dd>
      </dl></div>`;
  }

  async function showTask(runId, taskId) {
    openDrawer("Loading…", "");
    const { run } = await api(`/api/runs/${runId}`);
    const t = run.tasks.find((x) => x.id === taskId);
    if (!t) return openDrawer("Not found", "");
    const stageName = { pm: "Product Manager", engineer: "Engineer", qa: "QA", sre: "SRE" }[t.stage];
    let html = `<p>${pill(TASK_STATUS[t.status])} <span class="muted">Attempt ${t.attempt} · ${esc(t.reason)}${t.usage ? ` · ${t.usage.inputTokens + t.usage.outputTokens} tokens` : ""}</span></p>`;
    if (t.error) html += `<p class="error">${esc(t.error)}</p>`;
    if (t.output) {
      const o = t.output;
      if (o.verdict) html += `<p><strong>Gate verdict:</strong> ${o.verdict === "PASS" ? "PASS" : "REJECT (Return to Engineer)"}</p>`;
      if (o.releaseStatus) html += `<p><strong>Release status:</strong> ${esc(o.releaseStatus.replace(/_/g, " "))}</p>`;
      if (o.findings && o.findings.length) {
        html += `<h3>Findings</h3><ul>${o.findings.map((f) => `<li><strong>${esc(f.severity || f.category)}</strong>: ${esc(f.title)}${f.reproductionSteps ? `<br><span class="muted">Repro: ${esc(f.reproductionSteps)}</span>` : ""}<br><span class="muted">Fix: ${esc(f.requiredFix)}</span></li>`).join("")}</ul>`;
      }
      html += `<h3>Exit gate</h3><ul class="gate">${o.gateChecklist.map((c) => `<li class="${c.status}"><span class="pill ${c.status === "pass" ? "ok" : c.status === "fail" ? "bad" : "warn"}">${esc(c.status)}</span> ${esc(c.item)} <span class="muted">${esc(c.note)}</span></li>`).join("")}</ul>`;
      html += handoffHtml(o.handoff);
      html += `<h3>Artifact</h3><article class="md">${window.renderMarkdown(o.artifactMarkdown)}</article>`;
    }
    openDrawer(`${stageName}: ${shortIdea(run.idea, 50)}`, html);
  }

  async function showRun(runId) {
    openDrawer("Loading…", "");
    const { run } = await api(`/api/runs/${runId}`);
    const q = token ? `?token=${encodeURIComponent(token)}` : "";
    let html = `<p>${pill(RUN_STATUS[run.status])} <span class="muted">${run.mode === "mock" ? "Simulated agents" : esc(run.model)}</span></p>
      <h3>Idea</h3><p>${esc(run.idea)}</p>`;
    if (run.finalSummary) html += `<h3>Final summary</h3><p>${esc(run.finalSummary)}</p>`;
    html += `<p><a href="/api/runs/${run.id}/report.md${q}" target="_blank" rel="noopener">Open full report (Markdown)</a></p>`;
    if (["queued", "running"].includes(run.status)) html += `<p><button id="cancel-run" class="danger" data-run="${run.id}">Cancel run</button></p>`;
    html += `<h3>Timeline</h3><ol class="timeline">${run.events.map((e) => `<li class="${e.kind}"><span class="muted">${new Date(e.at).toLocaleTimeString()}</span> ${esc(e.message)}</li>`).join("")}</ol>`;
    openDrawer(shortIdea(run.idea, 60), html);
  }

  // ---- events ----
  $("board").addEventListener("click", (e) => {
    const card = e.target.closest(".card");
    if (!card) return;
    const p = card.dataset.task ? showTask(card.dataset.run, card.dataset.task) : showRun(card.dataset.run);
    p.catch((err) => openDrawer("Error", `<p class="error">${esc(err.message)}</p>`));
  });
  $("drawer").addEventListener("click", async (e) => {
    if (e.target.id === "drawer") closeDrawer();
    if (e.target.id === "cancel-run") {
      await api(`/api/runs/${e.target.dataset.run}/cancel`, { method: "POST" }).catch(() => {});
      closeDrawer();
    }
  });
  $("drawer-close").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
  $("run-filter").addEventListener("change", render);

  const ideaEl = $("idea");
  const updateCount = () => { $("count").textContent = `${ideaEl.value.length} / ${cfg.maxIdeaChars}`; };
  ideaEl.addEventListener("input", updateCount);

  $("idea-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("form-error");
    err.hidden = true;
    $("start").disabled = true;
    try {
      const { run } = await api("/api/runs", { method: "POST", body: JSON.stringify({ idea: ideaEl.value }) });
      runs.set(run.id, run);
      ideaEl.value = "";
      updateCount();
      $("run-filter").value = "";
      render();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      $("start").disabled = false;
    }
  });

  function connect() {
    const es = new EventSource(`/api/events${token ? `?token=${encodeURIComponent(token)}` : ""}`);
    es.addEventListener("open", () => { $("conn").textContent = "● live"; $("conn").className = "live"; });
    es.addEventListener("error", () => { $("conn").textContent = "reconnecting…"; $("conn").className = "muted"; });
    es.addEventListener("run", (ev) => {
      const r = JSON.parse(ev.data);
      runs.set(r.id, r);
      scheduleRender();
    });
  }

  async function init() {
    try {
      cfg = await api("/api/config");
      $("mode").textContent = cfg.mode === "live" ? `Live · ${cfg.model}` : "Simulated agents (no API key)";
      $("mode").className = `badge ${cfg.mode}`;
      ideaEl.maxLength = cfg.maxIdeaChars;
      updateCount();
      const { runs: list } = await api("/api/runs");
      for (const r of list) runs.set(r.id, r);
      render();
      connect();
    } catch (ex) {
      $("board").innerHTML = `<p class="error">Could not load the board: ${esc(ex.message)}</p>`;
    }
  }
  init();
})();
