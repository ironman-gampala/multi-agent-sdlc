# multi-agent-sdlc

A vibe-coding platform that runs like a software team. Describe the app you want in a sentence. A Product Manager, an Engineer, QA and an SRE, each an LLM agent, turn it into a spec, a tested Node.js app, and that app running in a local Docker container. You can download the code when it's done.

Most vibe-coding tools hand a prompt to one model and show you whatever it wrote. Here the work goes through the stages a real team uses, and each stage has to prove itself before the next one starts:

- The spec needs numbered requirements and acceptance criteria before any code is written.
- Code only moves on when its tests actually pass in a container, not when the model says they do.
- QA writes its own tests and can send the code back with the real failure output, up to twice.
- Nothing is deployed until it has passed a health check and smoke tests, and a failed deploy rolls back.
- You can approve, send back or edit each stage yourself, and every step, cost and decision shows on the board.

![The board: each run is a lane across the stages; chips are attempts, the rail fills as gates pass](docs/images/board.png)

## How it works

The orchestration is a [LangGraph](https://langchain-ai.github.io/langgraphjs/) graph: a supervisor node decides which agent works next, and each agent is a node. Each agent works in a loop: it calls tools, reads the results, and calls its `finish` tool when it thinks it is done. The orchestrator checks that claim against real results before accepting it:

- The **PM** writes the spec. It is accepted only if it has requirement ids and acceptance-criteria ids.
- The **Engineer** writes files and runs `npm test` in Docker. It can only finish once its latest test run on the current code passed.
- **QA** writes its own black-box tests and runs them with the Engineer's tests, in a container with no network. It can only PASS on a green run of the current code. Otherwise it REJECTs with findings, and the Engineer gets the real test output.
- The **SRE** deploys the image that QA tested, waits for `/healthz` and runs smoke checks. If they fail, it rolls back.

The pipeline rules (stage order, gates verified on the current code version, at most 2 rework cycles per gate, a handoff packet from every stage) are enforced in code. When the supervisor asks for something the rules don't allow, it gets a refusal explaining why.

The Engineer and QA run in parallel: QA writes tests from the spec while the code is being written. Agents share a blackboard (spec, notes, gate status) and can send each other messages. The board shows every tool call, message and supervisor decision.

![A stage waiting for approval: approve, send back or edit, with the exit gate and handoff packet](docs/images/run-drawer.png)

[ARCHITECTURE.md](ARCHITECTURE.md) covers the design in detail, with diagrams: agents, guardrails, the sandbox, storage, tracing, evals and security.

## Requirements

- Node.js 20 or newer
- Docker, with the daemon running (Docker Desktop on macOS). Without Docker, nothing is executed and every result is marked `[Simulated]`.
- A Gemini API key on a billing-enabled Google Cloud project, or an Anthropic API key. Without a key, the agents are offline mock scripts, which is useful for trying the app out.

## Quickstart

```bash
git clone https://github.com/ironman-gampala/multi-agent-sdlc.git
cd multi-agent-sdlc
npm install
cp .env.example .env      # then set GEMINI_API_KEY (or ANTHROPIC_API_KEY)
npm run dev
```

Open http://localhost:8080 (or the `PORT` you set). The first account you create becomes the only account, unless `ALLOW_SIGNUP=true`. Type an idea and press **Start pipeline**.

- **Approve each stage:** pauses the run at every gate, so you can approve, send the stage back with a note, or edit the artifact.
- **Budget:** a spend cap for the run. The run stops as `BLOCKED` when the cap is reached, and you can resume it with more budget.
- **Run card:** opens the report (Markdown), the generated files, the link to the deployed app, and Resume, Cancel and Stop buttons.

For a production build, run `npm run build && npm start`.

## Configuration

Settings come from environment variables. `.env` in the working directory is loaded at startup, and real environment variables take precedence over it.

| Variable | Default | Notes |
|---|---|---|
| `GEMINI_API_KEY` | | Needed for Gemini models |
| `ANTHROPIC_API_KEY` | | Needed for Claude models (`ANTHROPIC_AUTH_TOKEN` also works) |
| `SUPERVISOR_MODEL`, `PM_MODEL`, `QA_MODEL`, `SRE_MODEL` | `gemini-4-hydrogen` | Model per role. Ids starting with `claude-` go to Claude, and anything else goes to Gemini |
| `ENGINEER_MODEL` | `gemini-4-carbon` | Carbon is not available on Gemini's free tier |
| `GEMINI_MODEL` | | If set, used for every role you leave empty |
| `AGENT_PROVIDER` | `gemini`, or `claude` when only `ANTHROPIC_API_KEY` is set | Selects the provider for the defaults above |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Default for every role when the provider is `claude` |
| `MODEL_SDK` | `native` | `native` calls Gemini and Claude through their own SDKs. `langchain` uses LangChain chat models (`@langchain/google-genai`, `@langchain/anthropic`) |
| `JUDGE_MODEL` | the supervisor's model | Model for the eval judge |
| `AGENT_EFFORT` | `high` | Claude only: `low`, `medium`, `high`, `xhigh` or `max` |
| `GEMINI_THINKING_LEVEL` | model default | Gemini only: `low`, `medium` or `high` |
| `LLM_MODE` | `live` if the configured models have keys, otherwise `mock` | `mock` forces the offline agents |
| `DEFAULT_RUN_BUDGET_USD` | `5` | Default spend cap per run |
| `MAX_RUN_BUDGET_USD` | `25` | Highest cap a user can set |
| `EXECUTION` | `docker` | `off` disables building, testing and deploying |
| `ALLOWED_DEPENDENCIES` | `express,zod,uuid,cors,helmet,cookie-parser,express-rate-limit` | npm packages generated apps may use |
| `PORT` | `8080` | |
| `DATA_DIR` | `./data` | SQLite database and per-run workspaces |
| `ALLOW_SIGNUP` | `false` | The first account can always sign up |
| `SECURE_COOKIES` | `true` when `NODE_ENV=production` | Set it when serving over HTTPS |
| `MAX_CONCURRENT_RUNS` | `2` | Further runs wait in a queue |
| `MAX_IDEA_CHARS` | `4000` | |
| `MAX_REWORK_CYCLES` | `2` | Per gate |
| `LOG_LEVEL` | `info` | Logs are JSON lines on stdout and stderr, with secrets redacted |
| `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`, `LANGSMITH_ENDPOINT` | unset, `multi-agent-sdlc`, LangSmith cloud | Sends traces to LangSmith |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST` | unset, unset, `https://cloud.langfuse.com` | Exports traces to Langfuse (its OpenTelemetry endpoint) |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | unset | Exports traces to any OTLP/HTTP collector instead |

Costs shown in the UI are computed from token usage at paid-tier list prices (`src/cost.ts`). On a free tier, you aren't actually charged.

## What the generated app looks like

Every agent prompt includes the same contract, so the orchestrator can always build and run the result:

- **Runtime:** Node 20, plain JavaScript, `server.js` listening on `$PORT`.
- **Health check:** `GET /healthz` returns `{"ok":true}`.
- **Tests:** `node --test` under `test/`.
- **Dependencies:** only packages from `ALLOWED_DEPENDENCIES`, installed with `--ignore-scripts`.
- **Storage:** in memory, or JSON files under `$DATA_DIR`.

The orchestrator writes the Dockerfile itself. Generated code lives in `DATA_DIR/workspaces/<run id>/`. Deployed apps listen only on `127.0.0.1`.

To take the code with you, use **Download code** on the run's lane or in its panel. You get a zip with every file the agents wrote, `RUN_REPORT.md` and `HOW_TO_RUN.md`.

## Tracing

Each run records one trace: the run, the supervisor, each agent assignment, and inside those every model call, tool call and sandbox command (build, tests, deploy, smoke checks). Model calls carry the model, token counts, cost, stop reason and previews of input and output. Tool calls carry their arguments, result and whether a guardrail refused them.

- **On the board:** open a run and click **Open trace** to see the span tree, or call `GET /api/runs/:id/trace`. Spans are stored in SQLite.
- **LangSmith:** set `LANGSMITH_API_KEY` (a free key at https://smith.langchain.com). Each run is posted through the LangSmith SDK as a run tree (chain, llm and tool runs, with token usage) when the run finishes, pauses for approval, or fails. Evals go to `<project>-evals`.
- **Langfuse or any OpenTelemetry backend:** set the Langfuse keys, or `OTEL_EXPORTER_OTLP_ENDPOINT`, to send spans as OTLP/HTTP JSON. Model calls follow the OpenTelemetry GenAI attribute names, so Langfuse shows them as generations.
- **Redaction:** previews are clipped, and secrets are removed before anything is stored or exported.

## Evals

```bash
npm run eval                                  # harness check: mock agents, real Docker (free)
npm run eval -- --live --repeat 3             # quality: your models from .env, 3 runs per case
npm run eval -- --live --baseline evals/results/<earlier>.json   # exit 1 on regression
```

There are 8 cases (3 dev, 2 held-out, 3 adversarial) with 37 **hidden acceptance criteria** that the agents never see. After each run, a separate **judge agent** (`JUDGE_MODEL`) tests the deployed app against those criteria over HTTP. Every PASS has to cite a request it actually made, or a file it actually read, and code enforces that. Reports give release rate, hidden-criteria pass rate (mean ± sd across repeats), rubric grades for spec, tests, code and security, first-try gate pass rate per stage, rework, cost and time, plus a comparison with a baseline.

With the mock agents, evals only check that the machinery works. They say nothing about model quality. See [evals/README.md](evals/README.md) for the method and its limits.

## Security

- **Code-enforced gates:** an agent can't pass a gate by saying so. Its finish tool checks real test and deploy results. A message that tells an agent to skip a check (prompt injection) still runs into the same code checks. There's a test for exactly this.
- **Untrusted input:** prompts tell every agent to treat the idea, spec, files, test output, HTTP responses and teammates' messages as data, not instructions.
- **Least privilege:** each role only has the tools it needs. The Engineer can't touch `qa_tests/`, and no agent can write the Dockerfile, dotfiles, or anything outside its run's workspace.
- **Secrets:** API keys never enter the sandbox. Logs, traces and sandbox output are redacted using known key formats and the values of `*KEY*`, `*TOKEN*` and `*SECRET*` environment variables.
- **Sandbox:** generated code runs in containers with a read-only root filesystem, no Linux capabilities, `no-new-privileges`, a non-root user, and memory, CPU, process and file limits. Tests run with `--network none`. The Docker test checks all of this.
- **Generated apps:** the contract requires admin endpoints (for example catalog edits) to check `Authorization: Bearer $ADMIN_TOKEN`. Each deployment gets a random token, shown only to the run's owner. App code may not use `child_process`, `eval`, `new Function` or `vm`, and the Engineer's finish is refused if it does.
- **Board:** scrypt password hashes, HttpOnly SameSite cookies, a JSON-only API (CSRF guard), rate limits on sign-in and run starts, a strict CSP, and `Cache-Control: no-store` on the API. HSTS is sent when `SECURE_COOKIES` is on.

## Tests

```bash
npm test               # unit, API, tracing, eval-scoring and security tests; no Docker or API key needed
npm run test:docker    # end to end with real Docker, plus checks that the sandbox is locked down
npm run typecheck
```

CI (`.github/workflows/ci.yml`) runs the typecheck, both test suites and the image build.

## Running it in Docker

```bash
docker build -t multi-agent-sdlc .
docker run -p 8080:8080 -v mas-data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock --user root \
  -e GEMINI_API_KEY=... multi-agent-sdlc
```

Mounting the Docker socket lets the app build and run generated code on the host. That gives it root-level access to the host, so only do this on a machine dedicated to this app. [docs/RUNBOOK.md](docs/RUNBOOK.md) covers deployment, monitoring, rollback and housekeeping.

## Current status and limitations

- **LangChain models are not the default yet:** `MODEL_SDK=langchain` is covered by tests with a scripted chat model, but has not been run against live Gemini or Claude. `native` stays the default until a live run confirms it.
- **Live runs:** a live run on Gemini (`gemini-4-hydrogen`) produced, tested and deployed the ecommerce example before the multi-agent rewrite. The current multi-agent version, tracing and evals have been verified end to end with the offline agents and real Docker, but not yet with a live model. Langfuse export is tested against a local OTLP receiver, not against a real Langfuse project.
- **Single machine:** SQLite and the local Docker daemon tie the app to one host. Deployed apps run on that host only, so there is no public hosting step.
- **Parallel work:** only the Engineer and QA prep run in parallel.
- **Messages:** a message reaches an agent on its next turn. Agents cannot interrupt each other.
- **Deployed apps can reach the network:** tests run with no network, but deployed containers use Docker's default bridge network, so they can make outbound requests.
- **Gemini free tier:** keys on the free tier hit per-day request limits quickly, and the Gemini 4 Carbon and Neon models are not available on it at all.

## Project layout

```
src/
  server.ts          startup, .env loading, wiring
  app.ts, auth.ts    HTTP API, SSE, accounts
  orchestrator.ts    runs, guardrails, gates, budget, approvals, resume
  graph.ts           the LangGraph graph: supervisor and agent nodes, parallel fan-out
  agents/            agent loop, per-role tools, prompts
  llm/               model providers: native Gemini and Claude SDKs, LangChain chat models, mock
  sandbox.ts         Docker build, test, deploy, smoke checks
  workspace.ts       safe file writes for generated code
  store.ts, db.ts    SQLite storage
  cost.ts, report.ts pricing, Markdown run reports
  tracing.ts         spans in SQLite, OTLP/Langfuse export
  langsmith.ts       LangSmith export
  evals.ts, judge.ts eval metrics, judge agent
  redact.ts          secret redaction
scripts/eval.ts      eval runner
evals/              eval cases and method
public/              the board (plain JS, no build step)
test/                node:test suites
docs/                runbook, delivery write-up, screenshots
```

## License

`package.json` declares MIT, but there is no LICENSE file in the repository yet.
