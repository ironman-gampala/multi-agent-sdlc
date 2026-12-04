# Runbook

## Deploy

1. Build the image from a tagged commit: `docker build -t work-orchestrator:<git-sha> .`
2. Configure secrets in the host's secret store, never in the image or the repo:
   - `ANTHROPIC_API_KEY`
   - `APP_TOKEN` (required for any public URL; without it anyone can start runs on your API key)
3. Mount a persistent volume at `/data`.
4. Roll out progressively:
   - Start a single instance with `LLM_MODE=mock`. Check `/readyz`, then start one run and watch it reach `DEPLOYED (Simulated)`.
   - Switch to `LLM_MODE=live` with `MAX_CONCURRENT_RUNS=1`. Run one real idea end to end.
   - Raise `MAX_CONCURRENT_RUNS` once the cost per run is known.
5. Run **one instance only** for now. State is in memory plus files on local disk, so the app does not support horizontal scaling. Scaling out needs a shared database first.

## Environment checklist

- [ ] `ANTHROPIC_API_KEY` set as a secret
- [ ] `APP_TOKEN` set as a secret (a long random string)
- [ ] `/data` on a persistent volume
- [ ] TLS terminated at the proxy or platform
- [ ] Proxy idle timeout of at least 60 s, with buffering off for `/api/events` (the app sends `X-Accel-Buffering: no` and a ping every 25 s)
- [ ] Health check on `/healthz`

## Observability

The app writes logs as JSON lines. Key events:

| `msg` | Fields | Use |
|---|---|---|
| `http` | method, path, status, ms | Error rate and latency |
| `agent.call` | stage, attempt, ms, model, stop, inputTokens, outputTokens | Cost, slow stages, refusals |
| `run.crashed` | runId, err | Bugs in the orchestrator |
| `store.write_failed` | runId, err | Disk full or permissions |
| `server.fatal` | err | Bad configuration at boot |

Suggested SLIs and alerts:

- **Availability:** a `/healthz` failure for 2 minutes pages.
- **API errors:** 5xx above 1% of requests for 5 minutes warns.
- **Run failure rate:** more than 20% of runs ending `failed` in 1 hour warns. Check `agent.call` for API errors or refusals.
- **Cost:** a sum of `inputTokens + outputTokens` per hour above budget warns.
- **Disk:** `store.write_failed` at any time pages.

## Rollback

1. Redeploy the previous image tag. Run files in `/data` are forward and backward compatible JSON, so no migration is needed.
2. If live agents misbehave, set `LLM_MODE=mock` and restart. The board stays usable and no API spend happens.
3. Runs that were in flight when the app restarted show as `INTERRUPTED`. Start them again from the board.

## Incidents

| Symptom | Likely cause | Action |
|---|---|---|
| Every run fails at PM with "API key was rejected" | Key revoked or wrong | Rotate `ANTHROPIC_API_KEY` |
| Runs fail with "rate limit hit after retries" | Account rate limit | Lower `MAX_CONCURRENT_RUNS` |
| A stage fails with "ran out of output tokens" | Very large Engineer output | Narrow the idea, or lower `AGENT_EFFORT` |
| "The model declined this step" | Safety refusal after the server-side fallback | Rephrase the idea |
| The board says "reconnecting…" all the time | Proxy buffering or timing out SSE | Fix the proxy settings (see checklist) |
| Unexpected API spend | Public URL without `APP_TOKEN` | Set `APP_TOKEN` and rotate the API key |
