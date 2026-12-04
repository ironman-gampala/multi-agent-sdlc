# Runbook

## Security model (read first)

- Agents write code, and the orchestrator **executes** it. Everything runs in Docker containers with no capabilities, `no-new-privileges`, and limits of 512 MB memory, 1 CPU and 256 processes. Tests run with `--network none`. Deployed apps bind to `127.0.0.1` only.
- `npm install` during the image build needs network access. Only allowlisted packages are permitted (`ALLOWED_DEPENDENCIES`), and install scripts are disabled (`--ignore-scripts`).
- Deployed containers sit on Docker's default bridge network, so they can make outbound requests.
- The orchestrator talks to the Docker daemon. When it runs in a container with the host socket mounted, it has root-equivalent access to that host. **Run it on a dedicated machine or VM, never on a shared host.**
- Accounts: passwords are hashed with scrypt; sessions are random 256-bit tokens, stored hashed, in HttpOnly SameSite=Lax cookies. Every state-changing API call must be JSON (CSRF guard). After the first account, sign-up is closed unless `ALLOW_SIGNUP=true`.

## Deploy

1. Build from a tagged commit: `docker build -t work-orchestrator:<git-sha> .`
2. Put secrets in the host's secret store, never in the image or the repo: `GEMINI_API_KEY` (or `ANTHROPIC_API_KEY`).
3. Mount a persistent volume at `/data` (SQLite database and workspaces) and the Docker socket (see above).
4. Put it behind HTTPS and set `SECURE_COOKIES=true`.
5. Roll out progressively:
   - Start it with `LLM_MODE=mock`, create the first account, and run one idea to `DEPLOYED`. This is free.
   - Switch to live mode with `MAX_CONCURRENT_RUNS=1` and a small `DEFAULT_RUN_BUDGET_USD`. Run one real idea.
   - Raise the limits once the cost per run is known.
6. Run **one instance only**. SQLite and the local Docker daemon tie the app to one host.

## Observability

The app writes logs as JSON lines:

| `msg` | Fields | Use |
|---|---|---|
| `http` | method, path, status, ms, user | Error rate, latency |
| `agent.call` | call, attempt, ms, model, stop, token counts | Cost, slow stages, refusals |
| `run.crashed` | runId, err | Orchestrator bugs |
| `sandbox.unavailable` / `sandbox.stop_failed` | — | Docker problems |
| `store.recovered_interrupted` | runs | Runs that need a Resume after a restart |

Alerts to set up:
- `/healthz` failing for 2 minutes: page.
- 5xx above 1% for 5 minutes: warn.
- More than 20% of runs ending `failed` or `blocked` in 1 hour: warn.
- Token spend per hour (sum the cost from `agent.call` events) above budget: warn.

## Rollback

- **The orchestrator itself:** redeploy the previous image tag. The database schema is migrated forward with `PRAGMA user_version`, so take a copy of `/data/app.db` before upgrading.
- **A generated app:** handled automatically. A new container only replaces the old one after its health check and smoke checks pass. To take an app down, open the run and press **Stop**, or run `docker rm -f <container>`.
- **Agents misbehaving:** set `LLM_MODE=mock` and restart. There is no API spend in mock mode.

## Housekeeping

- List generated apps: `docker ps --filter label=wo.managed=1`
- Remove all generated apps: `docker rm -f $(docker ps -aq --filter label=wo.managed=1)`
- Remove old images: `docker image prune --filter label=wo.managed=1`
- Workspaces live in `DATA_DIR/workspaces/<run id>`.

## Incidents

| Symptom | Likely cause | Action |
|---|---|---|
| Every run fails at PM with "API key was rejected" | Key revoked or wrong | Rotate `GEMINI_API_KEY` / `ANTHROPIC_API_KEY` |
| "Gemini rate limit or quota hit" | Free-tier quota used up | Wait, or enable billing in Google AI Studio; Resume the run |
| "credit balance is too low" | Claude account has no credits | Add credits, or switch to `AGENT_PROVIDER=gemini` |
| "rate limit hit after retries" | Account rate limit | Lower `MAX_CONCURRENT_RUNS`; Resume the run |
| "Budget of $X reached" | Spend cap | Resume with extra budget, or narrow the idea |
| QA keeps rejecting with "The app does not build" | Dependency not installable / not allowlisted | Check the build log on the QA card |
| Runs say "execution off" | Docker daemon not reachable | Start Docker; restart the app |
| A run shows INTERRUPTED | The app restarted mid-run | Press Resume |
