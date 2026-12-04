# Delivery run: Work Orchestrator

**Raw idea (from Renuka):** "Create an ecommerce site. I also want a kanban view of the work of all agents, where I can see everything. I should be able to give that idea, and then you would trigger all the agents. The goal is to host this later."

I built this app by running it through its own four-stage pipeline.

## 1. Product Manager

**Problem.** One person has a raw product idea. They want it groomed, built, tested and released by a team of AI agents, and they want to watch that team's work in one place without coordinating each step by hand.

**Target user and outcome.** A single PM or founder (Renuka). They type one idea and get a spec, an implementation, a QA verdict and a release plan. A kanban board shows where the work is at every moment.

**Assumptions** (stated instead of asked, per rule 1):
- "Create an ecommerce site" is the first **demo idea** to feed the pipeline. The product to build is the orchestrator itself.
- The agents are Claude API calls. They cannot execute code or deploy, so their test results and deployments are `[Simulated]`.
- Single user to start, then hosted later. Hosting must be possible but is not part of this delivery.

**In scope (MVP)**
- R1: Submit a raw idea from the browser and start the pipeline with one click.
- R2: Run PM, Engineer, QA and SRE in strict order, with an exit gate per stage.
- R3: Every stage output ends with a five-field Handoff Packet.
- R4: Rework loops: QA to Engineer, SRE to Engineer or PM, at most 2 cycles per gate, then BLOCKED.
- R5: No silent defaults. Unverified checks are labelled `[Assumed]` or `[Simulated]`.
- R6: Live kanban board of every agent's work, with drill-down into artifacts.
- R7: Export each run in the required format (four headings plus a Final Summary).
- R8: Deployable later: env-var config, a container, no secrets in the repo, health checks.

**Out of scope:** multi-user accounts, editing artifacts by hand, really executing generated code, real deployments, a database.

**Acceptance criteria**

| AC | Covers | Given / When / Then |
|---|---|---|
| AC1 | R1 | Given the board is open, When I submit an idea of 3 to 4000 characters, Then a run is created (201) and appears in Ideas. An empty or too-long idea gets a 400 with a message. |
| AC2 | R2 | Given a run, When it executes, Then stages run PM → Engineer → QA → SRE, and SRE never runs without a QA PASS. |
| AC3 | R2 | Given a stage whose gate fails, When it finishes, Then it is sent back, not handed forward. |
| AC4 | R3 | Given any completed stage, Then its output has all five handoff fields. |
| AC5 | R4 | Given QA REJECT, Then the Engineer reruns with the reproduction steps. Given SRE BLOCKED for scope, Then the PM reruns. Given a third failure at a gate, Then the run is BLOCKED. |
| AC6 | R4, R5 | Given QA says PASS but lists a Blocker or Major finding, Then it counts as REJECT. |
| AC7 | R5 | Given simulated agents, Then every artifact and card is labelled `[Simulated]`. |
| AC8 | R6 | Given a run in progress, Then the board updates within about 1 s without a reload, and clicking a card shows its artifact, gate and handoff. |
| AC9 | R7 | Given a run, When I open its report, Then it has `## 1. Product Manager` … `## 4. SRE`, rework loops inline, and `## Final Summary`. |
| AC10 | R8 | Given only env vars and a volume, When the container starts, Then `/healthz` is OK and a run completes. With `APP_TOKEN` set, `/api` without the token gets a 401. |

**Non-functional:** board updates under 1 s. Each agent call may take minutes in live mode, so the UI must never block on it. Availability target 99% for a single instance [Assumed]. Security: no secrets in the repo, optional bearer token, per-client rate limit, CSP, input length limit. Cost is bounded by the concurrency limit and the rework limit.

**Exit gate:** every requirement R1 to R8 maps to at least one AC. ✅

**Handoff Packet**
- **Stage Completed:** Stage 1, Product Manager (Grooming)
- **Key Artifacts / Decisions:** spec R1 to R8 and AC1 to AC10. The orchestrator is the product, and ecommerce is the demo idea.
- **Assumptions & Constraints:** single user; agents cannot run code, so their checks are `[Simulated]`; hosting comes later.
- **Open Risks or Edge Cases:** long live-mode calls; API cost if hosted without auth; a restart mid-run.
- **Next Owner & Required Action:** Engineer: build R1 to R8 against AC1 to AC10.

## 2. Engineer

**Architecture**
- Node 20, TypeScript and Express in one process. Run state is kept in memory and saved to one JSON file per run, written atomically.
- `src/pipeline.ts` is a deterministic state machine. Code, not a model, decides stage order, gates and rework limits, so loops always terminate.
- `src/agents/runner.ts`: `ClaudeRunner` calls `claude-opus-5-5` with a per-stage **structured-output schema** (`src/agents/schemas.ts`), so every response is validated JSON with a handoff packet, a gate checklist and stage fields (QA verdict and findings, SRE release status). It uses SDK retries, refusal handling and the server-side model fallback. `MockRunner` is the offline stand-in.
- `src/app.ts`: REST API, Server-Sent Events for the live board, optional bearer auth, rate limit and security headers.
- `public/`: a dependency-free kanban board with a safe Markdown renderer (HTML is escaped first).

**AC to implementation**

| AC | Implementation path |
|---|---|
| AC1 | `POST /api/runs` validation; idea form in `public/app.js` |
| AC2 | `Pipeline.execute` state machine; SRE is reachable only from a QA PASS |
| AC3 | `failedChecks()` and the `gatePassed` check at each stage |
| AC4 | `HandoffPacket` is a required field of every stage schema |
| AC5 | `reworkCycles` counters, `formatQaFeedback`, `formatSreFeedback`, `BlockedError` |
| AC6 | QA branch checks `findings` severity as well as `verdict` |
| AC7 | `Task.simulated`, the mock `[Simulated]` banner, and card labels |
| AC8 | `RunStore` emits on every save; `/api/events` SSE; the board re-renders on each event |
| AC9 | `src/report.ts` `runToMarkdown` |
| AC10 | `src/config.ts`, `Dockerfile`, `/healthz`, `/readyz`, `APP_TOKEN` middleware |

**Error handling and idempotency**
- Typed Claude API errors become clear messages on the card. Retryable errors (429, 5xx, network) are retried by the SDK with backoff.
- `stop_reason` of `refusal` or `max_tokens`, or output that fails the schema, fails the stage with a clear error. These are never treated as a pass.
- Writes are serialised per run, so an older snapshot cannot overwrite a newer one. A restart marks in-flight runs `interrupted`, never "done".
- Starting a run is not idempotent by design: the same idea twice gives two runs. This is documented, and the rate limit caps abuse.

**Deferred edge cases (not silent):** no horizontal scaling (file store); no resume of an interrupted run; the generated ecommerce code is reviewed but not executed.

**Handoff Packet**
- **Stage Completed:** Stage 2, Engineer (Implementation), attempt 1
- **Key Artifacts / Decisions:** `src/*`, `public/*`, deterministic orchestration, structured outputs, SSE board
- **Assumptions & Constraints:** Claude structured outputs accept the generated schemas [Assumed: the schema was inspected but not sent to the live API, because no key was available]
- **Open Risks or Edge Cases:** single instance only; live-mode latency
- **Next Owner & Required Action:** QA: verify AC1 to AC10 independently.

## 3. QA

**Test plan:** automated tests (`npm test`, Node test runner) run against the real modules, plus a manual browser check of the board.

**Attempt 1: REJECT (Return to Engineer)**

| Case | AC | Type | Result |
|---|---|---|---|
| Config: live mode without a key throws; `MAX_CONCURRENT_RUNS=0` throws | AC10 | invalid | **FAIL** |
| The other 15 cases | all | mixed | pass |

Finding: **Major.** `loadConfig(env)` ignored the `env` argument for numeric settings and read `process.env` instead.
- **Reproduction:** call `loadConfig({ MAX_CONCURRENT_RUNS: "0" })` and see that it does not throw.
- **Impact:** an invalid `MAX_CONCURRENT_RUNS` or `PORT` passed through config injection is silently ignored.
- **Required fix:** pass `env` through to the integer parser.

↩ **Rework loop, Engineer attempt 2:** `int()` now takes `env` (`src/config.ts`). No other changes.

**Attempt 2: PASS**

| Case | AC | Type | Result |
|---|---|---|---|
| Happy path: ecommerce idea ends DEPLOYED (Simulated), with one QA loop | AC2, AC5, AC7 | happy | pass |
| QA always rejects: BLOCKED after 2 cycles, SRE never runs | AC2, AC5 | failure | pass |
| QA PASS with a Major finding counts as REJECT | AC6 | edge | pass |
| SRE scope block goes to PM; SRE reliability block goes to Engineer | AC5 | edge | pass |
| PM gate fail leads to regrooming | AC3 | edge | pass |
| Agent API error: run failed, error shown on the card | AC3 | failure | pass |
| Cancel a running run | AC1 | edge | pass |
| Concurrency limit queues runs | non-functional | boundary | pass |
| Restart marks in-flight runs interrupted | non-functional | failure | pass |
| Report has four headings, the rework loop inline and handoff packets | AC4, AC9 | happy | pass |
| API: empty, missing and too-long idea get 400; unknown id and path traversal get 404 | AC1 | invalid | pass |
| Rate limit: the 6th run in a minute gets 429 | security | boundary | pass |
| `APP_TOKEN`: 401 without or with a wrong token; health and static stay open; CSP set | AC10 | security | pass |
| SSE pushes updates without full artifacts | AC8 | happy | pass |
| Config validation | AC10 | invalid | pass |
| Browser: the ecommerce idea moves across all columns live; the QA card opens findings, gate and handoff; no console errors | AC8 | manual | pass |

Result: **16/16 automated tests pass**, and the manual board check passed.

**Not verified:** live Claude mode end to end [Assumed]. No API key was available on this machine. The JSON schemas were generated and inspected (no unsupported constraints), but no live call was made.

**Gate Verdict: PASS.** No Blocker or Major issues are open. One Minor issue: on a narrow desktop window the six columns scroll horizontally (by design; phones get one column).

**Handoff Packet**
- **Stage Completed:** Stage 3, QA (Validation): 1 reject, 1 pass
- **Key Artifacts / Decisions:** `test/pipeline.test.ts`, `test/api.test.ts`, the config fix
- **Assumptions & Constraints:** live-mode behaviour [Assumed]
- **Open Risks or Edge Cases:** first live run may reveal prompt or schema tuning needs
- **Next Owner & Required Action:** SRE: container, config, observability and rollback.

## 4. SRE

**Deployment strategy:** container image with a feature switch (`LLM_MODE`). Roll out in mock mode, then live with `MAX_CONCURRENT_RUNS=1`, then raise concurrency. Single instance with a persistent `/data` volume. Details are in [RUNBOOK.md](RUNBOOK.md).

**Environment checklist:** `ANTHROPIC_API_KEY` and `APP_TOKEN` as secrets; `/data` volume; TLS at the proxy; SSE-friendly proxy timeouts; health check on `/healthz`.

**Observability:** structured JSON logs (`http`, `agent.call` with tokens and latency, `run.crashed`, `store.write_failed`). Alerts cover health, 5xx rate, run failure rate, token spend and disk write failures.

**Failure modes and coverage**

| Failure | Detection | Mitigation |
|---|---|---|
| Bad or revoked key | `agent.call` errors; runs fail at PM | Rotate the key; `LLM_MODE=mock` fallback |
| API rate limit | 429 after retries | SDK backoff; lower concurrency |
| Process crash mid-run | Run shows INTERRUPTED | Restart; rerun from the board |
| Public URL abused | Token-spend alert | `APP_TOKEN`; rate limit |
| Disk full | `store.write_failed` | Page; grow the volume |

**Verified [Simulated deploy]:** built the Docker image, ran the container, `/healthz` returned OK, and the ecommerce idea reached `deployed_simulated` inside the container with the same six stage attempts. The container runs as the non-root `node` user and stops cleanly on SIGTERM. CI (`.github/workflows/ci.yml`) runs typecheck, tests and the Docker build on every push.

**Final Release Status: READY FOR DEPLOY.** The app is ready to host. A real deployment is waiting on a human step: choosing a host and adding `ANTHROPIC_API_KEY` and `APP_TOKEN` there.

**Handoff Packet**
- **Stage Completed:** Stage 4, SRE (Deployment)
- **Key Artifacts / Decisions:** `Dockerfile`, `.github/workflows/ci.yml`, `docs/RUNBOOK.md`
- **Assumptions & Constraints:** single instance; secrets are supplied by the host
- **Open Risks or Edge Cases:** the first live run; no horizontal scaling
- **Next Owner & Required Action:** Renuka: add an API key, try a live run, then pick a host.

## Final Summary

The Work Orchestrator is built, tested and packaged. One idea goes in, and four gated agents with handoff packets and bounded rework loops take it through to release, shown on a live kanban board. QA rejected the first build over a real config bug, the Engineer fixed it, and the second QA pass was clean (16/16 tests). The container smoke test passed. **Release status: READY FOR DEPLOY.** Live Claude mode is [Assumed] until it runs with an API key.
