# Work Orchestrator

Type one raw idea. Four AI agents take it from idea to release, one stage at a time, and you watch every step on a live kanban board.

```
IDEA -> Product Manager (Grooming) -> Engineer (Implementation) -> QA (Validation) -> SRE (Deployment)
```

- **Strict gates.** Code, not a model, runs the stage order. A stage only hands off when its exit gate passes.
- **Handoff packets.** Every stage ends with Stage Completed, Key Artifacts / Decisions, Assumptions & Constraints, Open Risks or Edge Cases, and Next Owner & Required Action.
- **Rework loops.** A QA REJECT goes back to the Engineer with reproduction steps. An SRE block goes back to the Engineer, or to the PM if scope or the SLA is wrong. Each gate allows at most 2 rework cycles (`MAX_REWORK_CYCLES`), and after that the run is marked BLOCKED.
- **No fake passes.** The agents can't run code or deploy, so those checks are labelled `[Simulated]` or `[Assumed]`. A QA PASS that still lists a Blocker or Major finding is treated as a REJECT.
- **Live kanban.** The columns are Ideas, PM, Engineer, QA, SRE and Released / Blocked, with one card per stage attempt. Click a card to see its artifact, exit gate and handoff packet. Each run also exports a Markdown report in the four-heading format.

## Run it

```bash
npm install
cp .env.example .env      # add ANTHROPIC_API_KEY for real agents
npm run dev               # http://localhost:8080
```

Without `ANTHROPIC_API_KEY`, the app runs **simulated agents**. These are offline stand-ins that walk through the whole pipeline, including one QA rework loop, and label every artifact `[Simulated]`. Set the key, or `LLM_MODE=live`, to use Claude (`claude-opus-5-5` by default).

## Configuration

All configuration is in environment variables. See [.env.example](.env.example).

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | empty | Claude API key. Empty means simulated mode |
| `LLM_MODE` | `live` if a key is set, else `mock` | Force `live` or `mock` |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Model for all four agents |
| `AGENT_EFFORT` | `high` | `low` to `max`. Trades depth for cost and time |
| `PORT` | `8080` | HTTP port |
| `DATA_DIR` | `./data` | Run storage (one JSON file per run). Mount a volume here |
| `APP_TOKEN` | empty | Requires `Authorization: Bearer <token>` on `/api/*`. **Set it before hosting publicly** |
| `MAX_CONCURRENT_RUNS` | `2` | Extra runs wait in a queue |
| `MAX_IDEA_CHARS` | `4000` | Input limit |
| `MAX_REWORK_CYCLES` | `2` | Rework cycles allowed per gate |
| `LOG_LEVEL` | `info` | Structured JSON logs to stdout and stderr |

## Docker

```bash
docker build -t work-orchestrator .
docker run -p 8080:8080 -v wo-data:/data -e ANTHROPIC_API_KEY=... -e APP_TOKEN=... work-orchestrator
```

The image runs as a non-root user and has a `HEALTHCHECK` on `/healthz`. It shuts down cleanly on SIGTERM.

## API

| Method | Path | |
|---|---|---|
| `POST` | `/api/runs` | `{ "idea": "..." }` starts a run |
| `GET` | `/api/runs` | Board view of recent runs |
| `GET` | `/api/runs/:id` | Full run with every artifact |
| `GET` | `/api/runs/:id/report.md` | Markdown report (PM / Engineer / QA / SRE / Final Summary) |
| `POST` | `/api/runs/:id/cancel` | Cancel a queued or running run |
| `GET` | `/api/events` | Server-Sent Events stream of run updates |
| `GET` | `/healthz`, `/readyz` | Liveness and readiness |

## Tests

```bash
npm test
```

The tests cover stage order, every rework path (QA reject, PASS-with-Major, SRE to Engineer, SRE to PM, PM gate fail), the rework limit, cancel, queueing, restart recovery, the report format, the API, auth, rate limiting and SSE.

## Docs

- [docs/DELIVERY.md](docs/DELIVERY.md): this app's own delivery run, done through the same four stages
- [docs/RUNBOOK.md](docs/RUNBOOK.md): deploy, monitor, roll back
