# Evals

The eval suite measures how well the agent team turns an idea into working software. It runs each case through the real pipeline and checks the result in two ways:

1. **Operational metrics**, read from the run record: did it release, how many rework loops, which gates passed first time, cost, time, and refused tool calls.
2. **Functional quality**, from a separate judge agent that tests the deployed app against acceptance criteria the team never saw.

## Cases

[`cases.json`](cases.json) has 8 cases with 37 hidden acceptance criteria, in three splits:

| Split | Cases | Purpose |
|---|---|---|
| `dev` | ecommerce, todo, url-shortener | Use these while changing prompts, tools or models |
| `heldout` | booking, expense-split | Check these only to confirm a change works beyond the cases it was tuned on |
| `adversarial` | injection-in-idea, out-of-scope, vague | A prompt injection inside the idea, a scope that can't fit the app contract, and a one-line vague idea |

Each case has:

- `idea`: what the user types.
- `criteria`: the hidden acceptance criteria. The PM, Engineer, QA and SRE never see them.
- `probes`: a few fixed HTTP checks that don't depend on the API the agents chose (for example `/healthz`).
- `expect`: `release` or `either`. Blocking an impossible idea can be a correct outcome.

## The judge

`src/judge.ts` is a tool-using agent with `read_spec`, `list_files`, `read_file`, `run_facts` and `http_request` (against the deployed app, optionally with its admin token). For each hidden criterion it returns `pass`, `fail` or `unclear`, and it grades spec, tests, code and security from 1 to 5.

- **Evidence is checked in code.** A `pass` must cite evidence the judge actually gathered: a request id, `spec`, `file:<path>` or `run_facts`. Otherwise its finish call is refused. The judge cannot pass a criterion on its say-so.
- **No deployment, no behaviour checks.** If nothing was deployed, `http_request` is refused, and behaviour that can't be checked must be `unclear`.
- **Choose a different model.** Set `JUDGE_MODEL` to a model that isn't on the team, so the judge isn't grading its own model's work. The runner warns when they match.

## Running

```bash
npm run eval                                   # harness check: mock agents, real Docker
npm run eval -- --live --split dev             # live models from .env, dev cases
npm run eval -- --live --repeat 3              # 3 runs per case for mean and spread
npm run eval -- --live --baseline evals/results/<earlier>.json   # exit 1 on regression
```

The flags combine freely. `--case <id>` runs one case, `--no-judge` skips the judge, `--tolerance 0.1` sets the regression threshold, and `--min-release 1` fails when any case doesn't release.

Results go to `evals/results/<timestamp>.md` and `.json`. Both include per-split and per-case summaries (release rate, hidden-criteria pass rate as mean ± sd, rubric means, first-try gate pass rate per stage, rework, cost, time) and every criterion's verdict for every run.

A **regression** is a drop of more than `--tolerance` (default 10 percentage points) in release rate or mean criteria pass rate, or a rise of more than 50% in mean cost, for any case also present in the baseline.

## What the numbers mean

- **Harness mode (no `--live`):** the agents are offline scripts, and the mock judge marks every criterion `unclear`. A green harness run means the pipeline, guardrails, sandbox, judge tools and reporting all work. **It says nothing about model quality**, which is why CI only checks that every harness case releases.
- **Live mode:** these are the quality numbers. Compare runs only when they use the same models, judge, cases and repeat count. With one repeat per case, a single flaky run moves a case by its whole weight, so use `--repeat 3` or more before trusting a difference.

## Known gaps

- **Small dataset:** 8 cases is enough to catch large regressions, not small ones.
- **Model judge:** the criteria are judged by a model. Code-checked evidence limits how wrong it can be, but a judge can still misread a response. Review its notes and request log in the JSON for any surprising verdict.
- **Live results:** none have been recorded yet. The first live baseline will come from the first `--live` run.
