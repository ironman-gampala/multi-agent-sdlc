# Work Orchestrator

Type one raw idea. A team of AI agents (Google Gemini by default, Claude optional) takes it from idea to a **running app**: they write real code, run real tests and deploy a real container. You watch them work, and talk to each other, on a live kanban board.

```
IDEA -> Product Manager (Grooming) -> Engineer (Implementation) -> QA (Validation) -> SRE (Deployment)
```

## How the agents work

- **A supervisor agent decides who works next.** It has tools: `assign`, `assign_parallel`, `send_message`, `complete_run`, `block_run`. It reads the state after every move and picks the next one.
- **The pipeline rules are guardrails in code.** An illegal move is refused, and the supervisor is told why and what is allowed. For example: QA before the Engineer's gate, SRE before a QA PASS, or completing before a release. The rules covered are gate order, verified gates, at most 2 rework cycles per gate, and handoff packets. Refusals show on the board.
- **Every worker is a tool-using agent.** It plans, calls tools, reads the real results, and keeps going until it decides it is done. Then code checks its finish call:

| Agent | Tools | Its finish is accepted only if… |
|---|---|---|
| **PM** | `write_spec`, blackboard, messages | the spec has requirement and acceptance-criteria ids, with no failing gate item |
| **Engineer** | `write_file`, `delete_file`, `run_tests` (Docker), blackboard, messages | the app contract holds **and its latest test run on the current code passed** |
| **QA** | `write_test_file`, `run_all_tests` (Docker, no network), blackboard, messages | PASS: the latest run of the Engineer's and QA's tests on the current code and tests passed, with no Blocker or Major issue. REJECT: there are findings or a failing run |
| **SRE** | `deploy`, `smoke_check`, `rollback`, blackboard, messages | READY: a healthy deployment of the QA-passed image, with at least one passing smoke check and none failing |

- **Parallel work.** After the spec, the Engineer builds while QA writes tests from the spec at the same time (QA "prep").
- **Shared memory and messages.** A blackboard holds the spec, notes and gate status. Agents send each other direct messages (for example "Cart API: POST /api/cart …"), which arrive at the start of the recipient's next turn.
- **Model per role.** Set `SUPERVISOR_MODEL`, `PM_MODEL`, `ENGINEER_MODEL`, `QA_MODEL` and `SRE_MODEL`. A model id starting with `claude-` runs on Claude, and anything else runs on Gemini.
- **Limits.** Each agent has a step cap (the Engineer gets 45 tool calls per assignment). Each run has a dollar budget shared by all agents and the supervisor.

## What is real

- **Real files:** the Engineer's files are written to disk.
- **Real tests:** builds and tests run in Docker with no network, no capabilities, and CPU, memory and process limits.
- **Real deploy:** SRE deploys the exact image QA tested as a container on `127.0.0.1`, behind a health check, with smoke checks and automatic rollback (blue/green).

## Features

- **Accounts:** email and password sign-in (scrypt hashes, HttpOnly session cookies). Each user sees only their own runs. The first account can always sign up; after that, set `ALLOW_SIGNUP=true` to let others join.
- **Database:** SQLite (`DATA_DIR/app.db`) for users, sessions and runs. Generated code lives in `DATA_DIR/workspaces/<run>`.
- **Approval mode:** tick "Let me approve each stage", and the run pauses at every gate. You can approve, send the stage back with a note, or edit the artifact (for example the PM spec) before approving.
- **Resume:** runs stopped by a restart, an API error, the budget or the rework limit can be resumed from the stage they were on.
- **Spend cap:** each run has a budget (default $5, max $25). The cost of every agent call is computed from real token usage at paid-tier list prices (on Gemini's free tier the real charge is $0) and shown on each card and run. The run stops when the budget is reached, and you can add more budget when you resume.
- **Live board:** cards move as agents work. Click a card to see its artifact, gate checklist, handoff packet, files and the full output of every real build, test, deploy and smoke check. The run view links to the live app and can stop it.
- **Report:** each run exports Markdown with the four stage headings, rework loops inline, and a Final Summary.

## Run it

You need Node 20+ and Docker Desktop running.

```bash
npm install
cp .env.example .env      # put your GEMINI_API_KEY in .env
npm run dev               # http://localhost:8080 (set PORT in .env to change)
```

Create your account on first visit. Without an API key, the app uses **simulated agents**. These write a small but real shop app with a real bug on the first try, so you can see the whole real build, test, rework and deploy loop for free. Without Docker, nothing is executed, and results are labelled `[Simulated]`.

## Configuration

See [.env.example](.env.example). The most important settings:

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | empty | Google Gemini API key ([get one](https://aistudio.google.com/apikey)). Empty means simulated agents |
| `SUPERVISOR_MODEL`, `PM_MODEL`, `ENGINEER_MODEL`, `QA_MODEL`, `SRE_MODEL` | `gemini-4-hydrogen`, except the Engineer: `gemini-4-carbon` | Model per role (`claude-…` runs on Claude) |
| `GEMINI_MODEL` | empty | Fallback for every role left empty |
| `AGENT_PROVIDER` | `gemini` if its key is set | `gemini` or `claude` |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` | empty / `claude-opus-5-5` | Optional Claude provider |
| `DEFAULT_RUN_BUDGET_USD` / `MAX_RUN_BUDGET_USD` | `5` / `25` | Per-run spend cap |
| `EXECUTION` | `docker` | `off` runs nothing |
| `ALLOWED_DEPENDENCIES` | express, zod, … | npm packages generated apps may use |
| `ALLOW_SIGNUP` | `false` | Allow sign-ups after the first account |
| `SECURE_COOKIES` | true in production | Requires HTTPS for the session cookie |
| `DATA_DIR` | `./data` | Database and workspaces |

## Docker

```bash
docker build -t work-orchestrator .
docker run -p 8080:8080 -v wo-data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock --user root \
  -e GEMINI_API_KEY=... work-orchestrator
```

The socket mount lets the app build and run generated apps on the host's Docker. That is root-equivalent access to the host, so only do it on a machine dedicated to this app (see [docs/RUNBOOK.md](docs/RUNBOOK.md)).

## Tests

```bash
npm test             # 25 tests: guardrails, no-fake-pass checks, parallel work, messages, rework, rollback, budget, approvals, resume, auth, SSE
npm run test:docker  # real Docker end to end: agents build, test, rework on a real failing test, deploy, HTTP
```

## Docs

- [ARCHITECTURE.md](ARCHITECTURE.md): how the supervisor, agents, guardrails, sandbox and board fit together, with diagrams
- [docs/DELIVERY.md](docs/DELIVERY.md): this app's own delivery, run through the same four stages
- [docs/RUNBOOK.md](docs/RUNBOOK.md): deploy, monitor, roll back, security notes
