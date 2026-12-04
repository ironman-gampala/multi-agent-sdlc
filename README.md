# Work Orchestrator

Type one raw idea. Four AI agents (Google Gemini by default, or Claude) take it from idea to a **running app**: they write real code, run real tests and deploy a real container. You watch every step on a live kanban board.

```
IDEA -> Product Manager (Grooming) -> Engineer (Implementation) -> QA (Validation) -> SRE (Deployment)
```

## What is real

| Stage | What happens |
|---|---|
| **Product Manager** | Writes the spec: scope, requirements and Given/When/Then acceptance criteria. |
| **Engineer** | Writes the app as real files in a per-run workspace. The orchestrator checks them against an app contract (Node 20, `server.js`, `/healthz`, an npm dependency allowlist, no install scripts). |
| **QA** | Writes its own black-box tests. The orchestrator builds a Docker image and runs the Engineer's tests and QA's tests in it with **no network**, no capabilities, and CPU, memory and process limits. A failing run goes to a QA triage step, which separates product bugs from mistakes in QA's own tests. Real failures go back to the Engineer with the test output. |
| **SRE** | Writes the rollout and observability plan and smoke checks. The orchestrator **deploys the image that QA tested** as a container on `127.0.0.1`, waits for `/healthz`, and runs the smoke checks. If anything fails, it removes the new container and the previous version keeps serving (blue/green with automatic rollback). |

Gates, handoff packets and rework limits are enforced in code. A stage cannot be skipped, and each gate allows at most 2 rework cycles (`MAX_REWORK_CYCLES`).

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
| `GEMINI_MODEL` | `gemini-4-hydrogen` | Fast, good at coding, has a free tier. `gemini-3.8-flash` is cheaper; `gemini-4-carbon` is strongest (paid only) |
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
npm test             # 26 tests: pipeline paths, budget, approvals, resume, auth, privacy, CSRF, SSE
npm run test:docker  # real Docker end to end: build, test, rework on a real failing test, deploy, HTTP
```

## Docs

- [docs/DELIVERY.md](docs/DELIVERY.md): this app's own delivery, run through the same four stages
- [docs/RUNBOOK.md](docs/RUNBOOK.md): deploy, monitor, roll back, security notes
