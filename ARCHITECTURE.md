# Architecture

Multi-Agent SDLC turns one raw idea into a running web app. A **supervisor agent** directs four **tool-using agents** (Product Manager, Engineer, QA, SRE), wired together as a **LangGraph** graph. The agents write real code, run real tests in Docker and deploy a real container. **Guardrails in code** enforce the delivery rules, so no model can skip a gate or claim a test passed when it didn't. A live **kanban board** shows every step.

This document covers how the parts fit together and why they are built the way they are. For setup, see [README.md](README.md). For operations, see [docs/RUNBOOK.md](docs/RUNBOOK.md).

---

## 1. The big picture

```mermaid
flowchart LR
  U[User in the browser] -- idea, approvals --> API[Express API<br/>src/app.ts]
  API <--> DB[(SQLite<br/>users, sessions, runs)]
  API -- SSE live updates --> U
  API --> ORC[Orchestrator + LangGraph<br/>src/orchestrator.ts, src/graph.ts]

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
  Team --> LLM[LLM providers<br/>Gemini / Claude via native SDKs or LangChain, mock]
  ENG & QA --> WS[(Workspace<br/>data/workspaces/run)]
  ENG & QA & SRE --> DOCK[Docker sandbox<br/>build, test, deploy]
  DOCK --> APP[Generated app<br/>container on 127.0.0.1]
  ORC -. spans .-> TR[Tracer<br/>src/tracing.ts]
  TR --> DB
  TR -. OTLP, optional .-> LF[Langfuse or any<br/>OpenTelemetry backend]
  TR -. SDK, optional .-> LS[LangSmith]
```

| Layer | Files | Job |
|---|---|---|
| Web and API | `src/app.ts`, `src/auth.ts`, `public/` | Accounts, REST API, Server-Sent Events, the kanban board |
| Orchestration | `src/orchestrator.ts`, `src/graph.ts` | Run queue, the LangGraph graph (supervisor and agent nodes), guardrails, gates, rework limits, approvals, resume, budget |
| Agents | `src/agents/agent.ts`, `roles.ts`, `prompts.ts` | The plan/act/observe loop, each role's tools, and the system prompts |
| Model providers | `src/llm/*.ts` | Provider-neutral tool calling: native Gemini and Claude SDKs, LangChain chat models (`MODEL_SDK=langchain`), and an offline mock |
| Execution | `src/workspace.ts`, `src/sandbox.ts` | Safe file writes; building, testing and deploying in Docker |
| Storage | `src/db.ts`, `src/store.ts` | SQLite (users, sessions, runs), per-run workspaces on disk |
| Observability | `src/tracing.ts`, `src/langsmith.ts` | Spans for runs, agents, model calls, tool calls and sandbox commands; LangSmith and OTLP (Langfuse) export |
| Evals | `src/evals.ts`, `src/judge.ts`, `scripts/eval.ts`, `evals/` | Run cases end to end; a judge agent checks hidden criteria against the deployed app; metrics, variance and baselines |
| Cross-cutting | `src/config.ts`, `src/cost.ts`, `src/logger.ts`, `src/redact.ts`, `src/report.ts` | Environment config, pricing and spend caps, JSON logs, secret redaction, Markdown run reports |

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

### 3.3 The supervisor and the LangGraph graph (`src/graph.ts`)

```mermaid
flowchart LR
  START((start)) --> SUP[supervisor node]
  SUP -- assign --> PM[pm] & ENG[engineer] & QA[qa] & SRE[sre]
  SUP -- assign_parallel --> ENG2[engineer] & QAP[qa prep]
  SUP -- refused move or message --> SUP
  PM & ENG & QA & SRE & ENG2 & QAP --> SUP
  SUP -- complete_run / block_run --> END((end))
```

The run is a LangGraph `StateGraph`. The **supervisor node** makes one model call per visit and proposes a move as a tool call. The move is checked by the guardrails (section 4) **before** the conditional edge routes anywhere. A refused move loops back to the supervisor as a tool error. An allowed move is routed with `Send` to the agent node. `assign_parallel` sends to the Engineer and QA (prep) nodes in the same superstep, so they run concurrently. Each **agent node** runs that agent's tool loop to completion and appends its result to the supervisor's inbox. Agent nodes record errors instead of throwing, so a parallel sibling always finishes before the graph stops. A pause for approval or an error routes to `END`. No LangGraph checkpointer is used: runs are persisted in SQLite and resumed from the blackboard.

The supervisor proposes moves with five tools:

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
| **LangChain** (`MODEL_SDK=langchain`) | `ChatGoogleGenerativeAI` or `ChatAnthropic` with `bindTools`. The assistant messages are kept as LangChain returns them, which preserves Gemini thought signatures and Claude thinking blocks. Usage comes from `usage_metadata`. Errors map to the same retryable and non-retryable cases. Tested with a scripted chat model, not yet live |
| **Claude** (`@anthropic-ai/sdk`) | `messages.stream` with tools and `tool_choice: auto`. The full assistant content (thinking blocks included) is kept in history. Refusals are handled |
| **Mock** | Scripted agents that call the same tools and react to the real results. Used without an API key and in tests. Its Engineer ships a real bug that QA's real test catches |

**Model per role** comes from `SUPERVISOR_MODEL`, `PM_MODEL`, `ENGINEER_MODEL`, `QA_MODEL` and `SRE_MODEL`, falling back to `GEMINI_MODEL` or `ANTHROPIC_MODEL`, then to the defaults. A model id starting with `claude-` runs on Claude, and anything else runs on Gemini. Providers can be mixed in one team.

---

## 7. Execution and deployment (`src/workspace.ts`, `src/sandbox.ts`)

- **Workspace:** `DATA_DIR/workspaces/<run id>/`. Every path is normalised and checked: no absolute paths, no `..`, no dotfiles, no `node_modules`, and a size limit (60 files, 100 KB each, 1.5 MB in total). The orchestrator writes the `Dockerfile` itself.
- **Build:** `docker build` with an image labelled `wo.managed=1`. `npm install` runs with `--ignore-scripts`, and only allowlisted packages are permitted.
- **Container hardening (tests and deploys):** `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only` root filesystem with small tmpfs mounts for `/tmp` and the home directory, a non-root user (`node`, uid 1000), `--memory 512m`, `--cpus 1`, `--pids-limit 256` and `--ulimit nofile=1024`. Containers get no host environment variables, so API keys never reach generated code.
- **Tests:** run in that hardened container with `--network none` and a timeout, with `ADMIN_TOKEN=test-admin-token` set. Output is redacted, captured and returned to the agent.
- **Deploy (blue/green):** SRE starts the exact image QA tested as a new container on `127.0.0.1:<random port>`, with the same hardening. It gets a random `ADMIN_TOKEN` for this deployment and a named volume `wo-data-<run>` for `/app/data`. It waits up to 30 s for `/healthz`. The new container replaces the old one only when the SRE's finish is accepted. If anything fails, `rollback` removes the new container and the old one keeps serving.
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
  RUNS ||--o{ SPANS : "trace (run, agent, llm, tool, exec)"
```

- **SQLite** (`DATA_DIR/app.db`, WAL mode). Tables: `users` (scrypt password hashes), `sessions` (SHA-256 of a random token, with an expiry), `runs`, and `spans`. Each run row has indexed columns plus the whole run document as JSON. Each span row holds one traced operation, with its parent span, timing, status and attributes. Migrations use `PRAGMA user_version`. Older run documents are upgraded when read.
- **Every change is saved** and also published on an in-process event bus, which feeds the board through SSE.
- **Restarts:** runs that were in flight become `interrupted`. **Resume** starts a new supervisor conversation from the blackboard, so finished work is never redone.

---

## 9. Web app and kanban board

- **Auth:** email and password. The first account can always sign up; after that only if `ALLOW_SIGNUP=true`. Sessions use HttpOnly SameSite=Lax cookies. State-changing calls must be JSON (CSRF guard). Login attempts and run starts are rate-limited.
- **API:** `POST /api/runs`, `GET /api/runs[/:id]`, `/files`, `/file`, `/download.zip` (the generated project with its Dockerfile, run report and how-to-run notes), `/report.md`, `/trace`, `/decision`, `/resume`, `/cancel`, `/deployment/stop`, plus `GET /api/events` (SSE), `/healthz` and `/readyz`. Every run route is scoped to the signed-in user. API responses carry `Cache-Control: no-store`, and HSTS is sent when `SECURE_COOKIES` is on.
- **Board** (`public/app.js`, no framework, strict CSP). The columns are Ideas, PM, Engineer, QA, SRE and Released / Blocked, with one card per agent assignment. A QA prep card has a dashed border. Cards show status, tool-call and message counts, real run results, cost, the model, and (while running) the live last step.
- **Card drawer:** every agent step (tool calls, messages, refusals), real execution logs, findings, the exit gate, the handoff packet and the artifact. Approval controls appear here in manual mode.
- **Run drawer:** spend against budget, the models used, supervisor decisions (refused ones in red, with the rule that refused them), agent messages, blackboard notes, project files, the live app link with a Stop button, Resume and Cancel, the Markdown report, and the trace.
- **Trace view:** the run's span tree. Each span shows its time offset and duration; model calls also show tokens, cost and the tools the model chose. Expand any span to see its input and output, tool arguments and result, or command output.

---

## 10. Cost control

- **Price table:** `src/cost.ts` holds paid-tier list prices. Cache reads cost 0.1x the input price and cache writes 1.25x. An unknown model is priced like the most expensive model of its provider, so the cap errs on the safe side.
- **Accounting:** every model turn is charged to its task (or to the supervisor) and to the run, using real token usage. Gemini's thinking tokens count as output.
- **Spend cap:** each run has a budget, `DEFAULT_RUN_BUDGET_USD` (default 5) with a maximum of `MAX_RUN_BUDGET_USD` (default 25). It is checked **before every turn of every agent**. When the budget is reached, the run is `blocked`, and Resume can add more budget.
- **Other limits:** step caps per agent, a run-start rate limit, and `MAX_CONCURRENT_RUNS` all bound spend as well.

---

## 11. Tracing (`src/tracing.ts`)

```mermaid
flowchart TB
  R[run] --> S[supervisor]
  S --> SL[llm calls]
  S --> ST[tool: assign / assign_parallel / complete_run]
  S --> A1[agent: pm]
  S --> A2[agent: engineer]
  S --> A3[agent: qa prep]
  A2 --> L[llm calls]
  A2 --> T[tool calls]
  A2 --> E[exec: build, npm test]
```

- **One trace per run.** Spans nest as `run`, then `supervisor`, then one `agent` span per assignment. Inside each agent are its `llm`, `tool` and `exec` spans. Parallel agents share the supervisor as parent and overlap in time.
- **Where spans come from.** Each `Conversation` is wrapped, so every model call becomes an `llm` span with the model, input and output token counts, cost, stop reason and the tools the model called, plus clipped previews of input and output. The agent loop times every tool call (`tool` span, marked when a guardrail refused it). `RoleContext.exec` records every Docker command (`exec` span with the exit code and output).
- **LangSmith** (`src/langsmith.ts`). When `LANGSMITH_API_KEY` is set, spans are buffered per trace and, when the run span closes (finish, pause or failure), posted through the LangSmith SDK as a `RunTree`. The run and agents become `chain` runs, model calls `llm` runs with `usage_metadata`, and tool calls and sandbox commands `tool` runs, parents before children.
- **Storage and export.** Spans go into the `spans` table. When `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set, or `OTEL_EXPORTER_OTLP_ENDPOINT` is, they are also batched every 5 s and posted as OTLP/HTTP JSON. Langfuse's endpoint is `/api/public/otel/v1/traces`, with Basic auth. Model calls use the OpenTelemetry GenAI attribute names (`gen_ai.request.model`, `gen_ai.usage.input_tokens`, …) and `langfuse.observation.type=generation`.
- **Redaction.** Every attribute is clipped to 4,000 characters and redacted before it is stored or exported.

---

## 12. Evals (`src/evals.ts`, `src/judge.ts`, `scripts/eval.ts`)

- **Dataset:** `evals/cases.json` has 8 cases in three splits: dev, held-out and adversarial (prompt injection inside the idea, impossible scope, a vague idea). Each case has hidden acceptance criteria (37 in total) that the team never sees, plus a few fixed HTTP probes.
- **Run:** each case goes through the real orchestrator. Then a **judge agent** (its own model, `JUDGE_MODEL`) reads the spec, code and run facts, sends real HTTP requests to the deployment, and returns pass, fail or unclear per criterion, plus 1-5 grades for spec, tests, code and security. Its finish tool refuses any PASS without evidence it actually gathered (a request id, or a spec, file or run-facts read).
- **Metrics:** release rate, hidden-criteria pass rate, rubric grades, first-try gate pass rate per stage, rework cycles, cost and time. All but the judge's verdicts and grades come straight from the run record.
- **Variance and regressions:** `--repeat N` gives mean, sd, min and max per case. `--baseline` compares with an earlier result and exits non-zero on a regression.
- **Harness mode vs live:** with mock agents the mock judge marks every criterion unclear, and the report says the numbers only show the machinery works. CI runs harness mode and only requires every case to release. Quality numbers need `--live`. See [evals/README.md](evals/README.md).

---

## 13. Security

| Threat | Control |
|---|---|
| An agent claims a pass it didn't earn | Gates are checked in code against real test and deploy results (section 4) |
| Prompt injection in the idea, files, test output, HTTP responses or messages | Prompts mark all of it as data. Tools are limited per role. Gates still apply whatever the model is told (there is a test for this) |
| Generated code escaping the workspace | Path checks; the Engineer can't touch `qa_tests/`; nobody can write the Dockerfile or dotfiles |
| Generated code doing damage when run | Hardened containers (section 7), no network for tests, `--ignore-scripts`, a dependency allowlist, and no `child_process`, `eval`, `Function` or `vm` in app code |
| Secret leakage | No host env in containers. Redaction of known key formats and of `*KEY*`, `*TOKEN*`, `*SECRET*` and `*PASSWORD*` env values in logs, traces and sandbox output |
| Unprotected admin actions in generated apps | The contract requires `Authorization: Bearer $ADMIN_TOKEN` on admin endpoints. Each deployment gets its own random token, which SRE smoke checks can use |
| Board abuse | Accounts with scrypt, HttpOnly SameSite cookies, JSON-only mutations (CSRF), rate limits, strict CSP, per-user scoping, `no-store` and HSTS headers |

---

## 14. Structured output

Agents never return decisions as free text. A verdict, release status, finding, handoff packet or gate checklist is always an argument to a tool, validated by a Zod schema in `src/agents/roles.ts`. Invalid arguments go back to the model as a tool error, and it corrects them on its next turn. The only text check is a sanity check that the PM's Markdown spec contains `R…` and `AC…` ids. A separate JSON response mode would add nothing.

---

## 15. Configuration

All configuration comes from environment variables. `.env` is loaded at startup, and real environment variables override it. See [.env.example](.env.example).

| Group | Variables |
|---|---|
| Keys | `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` |
| Models | `MODEL_SDK`, `JUDGE_MODEL`, `SUPERVISOR_MODEL`, `PM_MODEL`, `ENGINEER_MODEL`, `QA_MODEL`, `SRE_MODEL`, `GEMINI_MODEL`, `ANTHROPIC_MODEL`, `AGENT_PROVIDER`, `GEMINI_THINKING_LEVEL`, `AGENT_EFFORT`, `LLM_MODE` |
| Cost | `DEFAULT_RUN_BUDGET_USD`, `MAX_RUN_BUDGET_USD` |
| Execution | `EXECUTION` (`docker` or `off`), `ALLOWED_DEPENDENCIES` |
| Server | `PORT`, `DATA_DIR`, `ALLOW_SIGNUP`, `SECURE_COOKIES`, `MAX_CONCURRENT_RUNS`, `MAX_IDEA_CHARS`, `MAX_REWORK_CYCLES`, `LOG_LEVEL` |
| Tracing | `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`, `LANGSMITH_ENDPOINT`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` |

If the configured models need a key that is missing, the app starts with simulated agents. With `LLM_MODE=live` set, it refuses to start instead.

---

## 16. Testing

- `npm test` runs unit and API tests on the mock provider and a fake sandbox that reads the real workspace files. The tests cover guardrail refusals, the no-fake-pass checks for each role, real parallelism, messages, rework limits, smoke-check rollback, the budget cap and resume, retryable and fatal model errors, manual approvals, restart recovery, auth, privacy between users, CSRF, SSE, and Gemini function calling (including thought-signature history).
- The same suite also covers tracing (the span tree of a run, and OTLP export with Langfuse auth against a local receiver), eval scoring, secret redaction, banned code patterns, and an injection attempt that tries to talk QA into a PASS.
- `npm run test:docker` is the real Docker end-to-end test. The agents build the app, a real failing QA test triggers rework, the fix passes, the container is deployed, and the test checks it over HTTP. It also checks the sandbox: the root filesystem is read-only, there is no network, the user is uid 1000, there are no API keys in the environment, and the deployment has its own admin token.
- `npm run eval` is the eval suite (section 12). CI runs it in harness mode with `--min-release 1`.
- CI (`.github/workflows/ci.yml`) runs the typecheck (app and scripts), both test suites, the eval harness check, and the image build.

---

## 17. Known limits

- **One host only.** SQLite and the local Docker daemon tie the app to a single machine. Scaling out needs a shared database and a remote build and run service.
- **Local deploys.** The generated app is deployed to the local Docker daemon on `127.0.0.1`. Hosting it publicly is a separate step (see the runbook).
- **Narrow parallelism.** Only Engineer plus QA prep can run in parallel. Splitting the Engineer's work across sub-agents would be the next step.
- **Answered messages, not live calls.** Agents cannot interrupt each other mid-turn. Messages arrive on the recipient's next turn.
- **LangChain models not run live.** `MODEL_SDK=langchain` is tested with a scripted chat model only, so `native` remains the default.
- **Not yet run against a live model.** The multi-agent version, tracing, evals and security have been verified with the offline agents and real Docker. A live Gemini run produced and deployed an app only with the earlier single-call version. Langfuse export has been tested against a local receiver, not a real Langfuse project.
- **Deployed apps can reach the network.** Tests run with no network, but deployed containers sit on Docker's default bridge network, so they can make outbound requests.
