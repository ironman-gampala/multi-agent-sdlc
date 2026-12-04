# Architecture

Multi-Agent SDLC turns one raw idea into a running web app. A **supervisor agent** directs four **tool-using agents** (Product Manager, Engineer, QA, SRE). The agents write real code, run real tests in Docker and deploy a real container. **Guardrails in code** enforce the delivery rules, so no model can skip a gate or claim a test passed when it didn't. A live **kanban board** shows every step.

This document covers how the parts fit together and why they are built the way they are. For setup, see [README.md](README.md). For operations, see [docs/RUNBOOK.md](docs/RUNBOOK.md).

---

## 1. The big picture

```mermaid
flowchart LR
  U[User in the browser] -- idea, approvals --> API[Express API<br/>src/app.ts]
  API <--> DB[(SQLite<br/>users, sessions, runs)]
  API -- SSE live updates --> U
  API --> ORC[Orchestrator<br/>src/orchestrator.ts]

  subgraph Team["Agent team (one run)"]
    SUP[Supervisor agent] -->|assign / assign_parallel| PM[PM agent]
    SUP --> ENG[Engineer agent]
    SUP --> QA[QA agent]
    SUP --> SRE[SRE agent]
    BB[(Blackboard<br/>spec, notes, gates)]
    PM <--> BB
    ENG <--> BB
    QA <--> BB
    SRE <--> BB
    ENG <-. messages .-> QA
    PM <-. messages .-> ENG
  end

  ORC --> Team
  ORC -. guardrails .- SUP
  Team --> LLM[LLM providers<br/>Gemini / Claude / mock]
  ENG & QA --> WS[(Workspace<br/>data/workspaces/run)]
  ENG & QA & SRE --> DOCK[Docker sandbox<br/>build, test, deploy]
  DOCK --> APP[Generated app<br/>container on 127.0.0.1]
```

| Layer | Files | Job |
|---|---|---|
| Web and API | `src/app.ts`, `src/auth.ts`, `public/` | Accounts, REST API, Server-Sent Events, the kanban board |
| Orchestration | `src/orchestrator.ts` | Run queue, supervisor loop, guardrails, gates, rework limits, approvals, resume, budget |
| Agents | `src/agents/agent.ts`, `roles.ts`, `prompts.ts` | The plan/act/observe loop, each role's tools, and the system prompts |
| Model providers | `src/llm/*.ts` | Provider-neutral tool calling for Gemini, Claude and an offline mock |
| Execution | `src/workspace.ts`, `src/sandbox.ts` | Safe file writes; building, testing and deploying in Docker |
| Storage | `src/db.ts`, `src/store.ts` | SQLite (users, sessions, runs), per-run workspaces on disk |
| Cross-cutting | `src/config.ts`, `src/cost.ts`, `src/logger.ts`, `src/report.ts` | Environment config, pricing and spend caps, JSON logs, Markdown run reports |

---

## 2. Lifecycle of a run

```mermaid
sequenceDiagram
  participant User
  participant API
  participant Sup as Supervisor
  participant PM
  participant Eng as Engineer
  participant QA
  participant SRE
  participant Docker

  User->>API: POST /api/runs {idea, budget, approval mode}
  API->>Sup: start (state summary + allowed moves)
  Sup->>PM: assign "groom the idea"
  PM->>PM: write_spec, finish (gate checked in code)
  Sup->>Eng: assign_parallel (Engineer)
  Sup->>QA: assign_parallel (QA prep)
  par Engineer builds
    Eng->>Docker: write_file ..., run_tests (repeat until green)
  and QA prepares
    QA->>QA: write_test_file from the spec
    QA-->>Eng: send_message "AC3: quantity 0 must be 400"
  end
  Sup->>QA: assign "validate"
  QA->>Docker: run_all_tests (Engineer + QA suites, no network)
  QA-->>Sup: REJECT with real failing output
  Sup->>Eng: assign "fix the findings" (rework cycle 1 of 2)
  Eng->>Docker: fix, run_tests
  Sup->>QA: assign "validate" → PASS
  Sup->>SRE: assign "deploy"
  SRE->>Docker: deploy (health check), smoke_check ×N
  SRE-->>Sup: READY_TO_DEPLOY (verified in code)
  Sup->>API: complete_run → DEPLOYED, app URL
  API-->>User: board updates live the whole time
```

The **supervisor chooses** the order. The **orchestrator decides** whether each choice is allowed. A run ends in one of these states: `deployed`, `deployed_simulated` (when there is no Docker), `blocked` (rework limit, budget, or the supervisor gave up), `failed` (a non-retryable model error, or cancelled), `interrupted` (the server restarted), or `awaiting_approval` (manual mode).

---

## 3. Agents

### 3.1 The agent loop (`src/agents/agent.ts`)

Every agent, the supervisor included, runs the same **plan, act, observe** loop:

1. The model receives the system prompt (pipeline rules, app contract, role) and a kickoff message (idea, instructions, spec, open feedback).
2. It replies with text and **tool calls**. The loop validates each call's arguments with Zod, runs the tool, and returns the real result (output is clipped at 16 KB).
3. It repeats until the agent calls its **finish** tool and code accepts it, or the agent hits its **step cap**.
4. Before every model turn, the loop checks the **budget** and delivers any new **messages** to the agent.

Two exits carry meaning:
- **`Finished`**: the finish tool accepted the work. The loop ends with a verified output.
- **`ToolRefusal`**: a guardrail or bad input. The model sees the reason as the tool result and carries on. This is how "no, you can't PASS yet" reaches the agent.

Step caps per assignment: PM 12, Engineer 45, QA 30, QA prep 15, SRE 20, supervisor 30.

### 3.2 Roles and tools (`src/agents/roles.ts`)

Every agent has `read_blackboard`, `post_note`, `send_message`, `list_files` and `read_file`. Each role adds its own tools:

| Agent | Role tools | Finish is accepted only if (checked in code) |
|---|---|---|
| **PM** | `write_spec` | A spec exists, it has requirement ids (`R1…`) and acceptance-criteria ids (`AC1…`), and no gate item is `fail` |
| **Engineer** | `write_file`, `delete_file`, `run_tests` | The app contract holds (package.json, test script, `server.js`, dependency allowlist), **and the latest `run_tests` on the current code version passed** |
| **QA (prep)** | `write_test_file` | At least one `qa_tests/` file exists |
| **QA (validate)** | `write_test_file`, `run_all_tests` | **PASS:** the latest `run_all_tests` on the current code and test versions passed, with no Blocker or Major finding. **REJECT:** needs a Blocker or Major finding, or a failing run |
| **SRE** | `deploy`, `smoke_check`, `rollback` | **READY:** a healthy new container of the QA-passed image, at least one passing smoke check, and no failing check since the deploy. **BLOCKED:** needs findings |

Every finish call must include a **Handoff Packet** (Stage Completed, Key Artifacts / Decisions, Assumptions & Constraints, Open Risks or Edge Cases, Next Owner & Required Action) and a **gate checklist**. Each checklist item is labelled `pass`, `fail`, `assumed` or `simulated`.

**Ownership is enforced.** The Engineer cannot write `qa_tests/`. QA can only write there. No agent can write `Dockerfile`, dotfiles, `node_modules`, or any path outside the workspace.

### 3.3 The supervisor

The supervisor is an LLM agent with five tools:

| Tool | Effect |
|---|---|
| `assign(agent, mode, instructions)` | Runs one agent to completion and returns its summary, the new state, and the moves allowed next |
| `assign_parallel(assignments)` | Runs agents concurrently. The only allowed pair is Engineer (main) with QA (prep) |
| `send_message(to, text)` | Sends a direct message to an agent |
| `complete_run(summary)` | Ends the run. Allowed only after an accepted SRE release |
| `block_run(reason)` | Gives up with a reason (the run becomes `blocked`) |

After every action, the supervisor gets a **state summary**: gates, code version, rework cycles used, open feedback, recent work, unread messages, spend, and the list of **allowed moves**. It never sees the code. It manages the team.

### 3.4 The app contract

Every agent prompt includes the same contract for the generated app, so the orchestrator can always build, test and deploy it: Node 20 plain JavaScript; `server.js` on `$PORT`; `GET /healthz` returning `{"ok":true}`; `node --test` tests; only allowlisted npm packages, with install scripts disabled; no external services.

---

## 4. Guardrails and gates

The user's pipeline rules live in **code**, not in prompts. A prompt can be ignored, but code cannot.

```mermaid
stateDiagram-v2
  [*] --> PM_open
  PM_open --> PM_passed: PM finish accepted
  PM_passed --> ENG_passed: Engineer finish (tests green on code vN)
  ENG_passed --> QA_passed: QA PASS on code vN
  ENG_passed --> PM_passed: QA REJECT (rework cycle +1, Engineer gate cleared)
  QA_passed --> Released: SRE READY (healthy + smoke checks)
  QA_passed --> PM_passed: SRE BLOCKED to Engineer (rework +1)
  QA_passed --> PM_open: SRE BLOCKED to PM (spec reopened)
  Released --> [*]: complete_run
```

**Supervisor moves** (`Orchestrator.refuse`):
- **PM:** the first move; again only when someone reopened the spec.
- **Engineer:** needs an approved spec. Re-assigning it is allowed only with open findings or new code.
- **QA validation:** needs an Engineer gate on the **current code version**.
- **SRE:** needs a QA PASS on the **current code version**.
- **complete_run:** needs an accepted SRE release.
- **Parallel:** only Engineer plus QA prep.

**Versioned gates.** Each Engineer file change bumps `codeVersion`, and each QA test change bumps `qaTestsVersion`. Gates record the version they passed on. A PASS on old code therefore does not count, and changing code after QA passed reopens QA automatically.

**Rework limits.** A QA REJECT or an SRE block adds one rework cycle to that gate. Past `MAX_REWORK_CYCLES` (default 2), the run is `blocked`. If an agent fails 3 times (model error, step cap, or never calling finish), the run is also blocked.

**No fake passes.** Test and deploy results come only from tools that really ran. Agents cannot write them. When Docker is unavailable, results say `[Simulated]` and the run ends `deployed_simulated`, never `deployed`.

**Manual approval mode.** When an agent's gate passes, the run pauses (`awaiting_approval`). The user can approve, send the stage back with a note (this reopens that gate and everything downstream of it), or edit the artifact and approve. On resume, a new supervisor conversation picks up from the blackboard.

---

## 5. Parallel work, shared memory and messages

- **Parallelism.** `assign_parallel` runs the Engineer and QA prep with `Promise.allSettled`. They share the run object, but each writes only the files it owns, so they cannot conflict. QA writes black-box tests from the spec while the code is being written.
- **Blackboard** (`run.blackboard`). Shared memory every agent can read: the spec, the Engineer's notes, the QA report, the SRE plan, team notes (`post_note`), code and test versions, gates, and open feedback per role. **Only code writes the gate fields.**
- **Messages** (`run.messages`). `send_message` reaches one agent or everyone. Unread messages are delivered at the start of the recipient's **next turn**, so an agent that is already working still gets them. The supervisor sees unread messages in its state summary and can assign someone to answer.

---

## 6. Model providers (`src/llm/`)

All agents use one small interface: `Conversation.next({ text?, toolResults? }) → { text, toolCalls, usage, model, stop }`.

| Provider | How it works |
|---|---|
| **Gemini** (`@google/genai`) | `generateContent` with `functionDeclarations`. Schemas are converted to Gemini's JSON Schema subset. The model's parts are kept exactly as returned (they carry thought signatures). Retries with backoff on 429 and 5xx. Clear errors for quota, overload and blocked prompts. A failed turn is rolled back so it can be retried |
| **Claude** (`@anthropic-ai/sdk`) | `messages.stream` with tools and `tool_choice: auto`. The full assistant content (thinking blocks included) is kept in history. Refusals are handled |
| **Mock** | Scripted agents that call the same tools and react to the real results. Used without an API key and in tests. Its Engineer ships a real bug that QA's real test catches |

**Model per role** comes from `SUPERVISOR_MODEL`, `PM_MODEL`, `ENGINEER_MODEL`, `QA_MODEL` and `SRE_MODEL`, falling back to `GEMINI_MODEL` or `ANTHROPIC_MODEL`, then to the defaults. A model id starting with `claude-` runs on Claude, and anything else runs on Gemini. Providers can be mixed in one team.

---

## 7. Execution and deployment (`src/workspace.ts`, `src/sandbox.ts`)

- **Workspace:** `DATA_DIR/workspaces/<run id>/`. Every path is normalised and checked: no absolute paths, no `..`, no dotfiles, no `node_modules`, and a size limit (60 files, 100 KB each, 1.5 MB in total). The orchestrator writes the `Dockerfile` itself.
- **Build:** `docker build` with an image labelled `wo.managed=1`. `npm install` runs with `--ignore-scripts`, and only allowlisted packages are permitted.
- **Tests:** `docker run --network none --cap-drop ALL --security-opt no-new-privileges --memory 512m --cpus 1 --pids-limit 256`, with a timeout. Output is captured and returned to the agent.
- **Deploy (blue/green):** SRE starts the exact image QA tested as a new container on `127.0.0.1:<random port>`, with the same hardening. It waits up to 30 s for `/healthz`. The new container replaces the old one only when the SRE's finish is accepted. If anything fails, `rollback` removes the new container and the old one keeps serving.
- **No Docker:** execution is off, every result is labelled `[Simulated]`, and the run can only reach `deployed_simulated`.

---

## 8. Data and storage

```mermaid
erDiagram
  USERS ||--o{ SESSIONS : has
  USERS ||--o{ RUNS : owns
  RUNS ||--|| RUN_DOCUMENT : "doc (JSON)"
  RUN_DOCUMENT ||--o{ TASK : "tasks (one per agent assignment)"
  TASK ||--o{ STEP : "tool calls, messages, guardrail results"
  TASK ||--o{ EXEC : "real builds, tests, deploys, smoke checks"
  RUN_DOCUMENT ||--|| BLACKBOARD : shares
  RUN_DOCUMENT ||--o{ MESSAGE : "agent to agent"
  RUN_DOCUMENT ||--o{ DECISION : "supervisor moves (allowed or refused)"
```

- **SQLite** (`DATA_DIR/app.db`, WAL mode). Tables: `users` (scrypt password hashes), `sessions` (SHA-256 of a random token, with an expiry), and `runs`. Each run row has indexed columns plus the whole run document as JSON. Migrations use `PRAGMA user_version`. Older run documents are upgraded when read.
- **Every change is saved** and also published on an in-process event bus, which feeds the board through SSE.
- **Restarts:** runs that were in flight become `interrupted`. **Resume** starts a new supervisor conversation from the blackboard, so finished work is never redone.

---

## 9. Web app and kanban board

- **Auth:** email and password. The first account can always sign up; after that only if `ALLOW_SIGNUP=true`. Sessions use HttpOnly SameSite=Lax cookies. State-changing calls must be JSON (CSRF guard). Login attempts and run starts are rate-limited.
- **API:** `POST /api/runs`, `GET /api/runs[/:id]`, `/files`, `/file`, `/report.md`, `/decision`, `/resume`, `/cancel`, `/deployment/stop`, plus `GET /api/events` (SSE), `/healthz` and `/readyz`. Every run route is scoped to the signed-in user.
- **Board** (`public/app.js`, no framework, strict CSP). The columns are Ideas, PM, Engineer, QA, SRE and Released / Blocked, with one card per agent assignment. A QA prep card has a dashed border. Cards show status, tool-call and message counts, real run results, cost, the model, and (while running) the live last step.
- **Card drawer:** every agent step (tool calls, messages, refusals), real execution logs, findings, the exit gate, the handoff packet and the artifact. Approval controls appear here in manual mode.
- **Run drawer:** spend against budget, the models used, supervisor decisions (refused ones in red, with the rule that refused them), agent messages, blackboard notes, project files, the live app link with a Stop button, Resume and Cancel, and the Markdown report.

---

## 10. Cost control

- **Price table:** `src/cost.ts` holds paid-tier list prices. Cache reads cost 0.1x the input price and cache writes 1.25x. An unknown model is priced like the most expensive model of its provider, so the cap errs on the safe side.
- **Accounting:** every model turn is charged to its task (or to the supervisor) and to the run, using real token usage. Gemini's thinking tokens count as output.
- **Spend cap:** each run has a budget, `DEFAULT_RUN_BUDGET_USD` (default 5) with a maximum of `MAX_RUN_BUDGET_USD` (default 25). It is checked **before every turn of every agent**. When the budget is reached, the run is `blocked`, and Resume can add more budget.
- **Other limits:** step caps per agent, a run-start rate limit, and `MAX_CONCURRENT_RUNS` all bound spend as well.

---

## 10a. Tracing, evals and security

- **Tracing** (`src/tracing.ts`). Every run is one trace with nested spans: `run`, then `supervisor`, then `agent`, then `llm`, `tool` and `exec`. A wrapper around each `Conversation` records every model call. The agent loop times every tool call. `RoleContext.exec` records every sandbox command. Spans are stored in the `spans` table (migration v2), shown on the board, and optionally exported as OTLP/HTTP JSON (Langfuse via `/api/public/otel/v1/traces`, or any collector). Attribute values are clipped and redacted first.
- **Evals** (`src/evals.ts`, `scripts/eval.ts`). The suite runs each case through the real orchestrator, probes the deployed app, and scores the run from recorded facts: release, probes, final QA run, rework, agent errors and refusals, handoffs and cost. Nothing in the score comes from a model's opinion.
- **Security.** Gates are enforced in code, so a prompt injection can't make an agent's claim count. Each role has only the tools it needs. Secrets are redacted (`src/redact.ts`) in logs, traces and sandbox output, and never reach the sandbox. Containers have a read-only root, no capabilities, a non-root user, resource limits, and no network for tests. Generated apps must protect admin endpoints with a per-deployment `ADMIN_TOKEN` and may not use `child_process`, `eval`, `Function` or `vm` (checked by the Engineer's finish).
- **Structured output.** Every decision an agent makes (verdict, release status, findings, handoff packet, gate checklist) arrives as tool-call arguments that are validated against a Zod schema. Invalid arguments go back to the model as a tool error, and it retries. No model decision is parsed from free text, so a separate JSON response mode isn't needed.

## 11. Configuration

All configuration comes from environment variables. `.env` is loaded at startup, and real environment variables override it. See [.env.example](.env.example).

| Group | Variables |
|---|---|
| Keys | `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` |
| Models | `SUPERVISOR_MODEL`, `PM_MODEL`, `ENGINEER_MODEL`, `QA_MODEL`, `SRE_MODEL`, `GEMINI_MODEL`, `ANTHROPIC_MODEL`, `AGENT_PROVIDER`, `GEMINI_THINKING_LEVEL`, `AGENT_EFFORT`, `LLM_MODE` |
| Cost | `DEFAULT_RUN_BUDGET_USD`, `MAX_RUN_BUDGET_USD` |
| Execution | `EXECUTION` (`docker` or `off`), `ALLOWED_DEPENDENCIES` |
| Server | `PORT`, `DATA_DIR`, `ALLOW_SIGNUP`, `SECURE_COOKIES`, `MAX_CONCURRENT_RUNS`, `MAX_IDEA_CHARS`, `MAX_REWORK_CYCLES`, `LOG_LEVEL` |
| Tracing | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` |

If the configured models need a key that is missing, the app starts with simulated agents. With `LLM_MODE=live` set, it refuses to start instead.

---

## 12. Testing

- `npm test` runs unit and API tests on the mock provider and a fake sandbox that reads the real workspace files. The tests cover guardrail refusals, the no-fake-pass checks for each role, real parallelism, messages, rework limits, smoke-check rollback, the budget cap and resume, retryable and fatal model errors, manual approvals, restart recovery, auth, privacy between users, CSRF, SSE, and Gemini function calling (including thought-signature history).
- `npm run test:docker` is the real Docker end-to-end test. The agents build the app, a real failing QA test triggers rework, the fix passes, the container is deployed, and the test checks it over HTTP.
- CI (`.github/workflows/ci.yml`) runs the typecheck, both test suites and the image build.

---

## 13. Known limits

- **One host only.** SQLite and the local Docker daemon tie the app to a single machine. Scaling out needs a shared database and a remote build and run service.
- **Local deploys.** The generated app is deployed to the local Docker daemon on `127.0.0.1`. Hosting it publicly is a separate step (see the runbook).
- **Narrow parallelism.** Only Engineer plus QA prep can run in parallel. Splitting the Engineer's work across sub-agents would be the next step.
- **Answered messages, not live calls.** Agents cannot interrupt each other mid-turn. Messages arrive on the recipient's next turn.
