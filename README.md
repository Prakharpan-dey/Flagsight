# Flagsight

**Know what every variant is doing to your application.**

Flagsight connects [Flagsmith](https://github.com/Flagsmith/flagsmith) Experimentation with OpenTelemetry. Every request is tagged with the flag variant it was served, so you get latency, errors and traces **per variant**. Flagsight also sends those numbers back into Flagsmith as **guardrail metrics**, so Flagsmith's own Bayesian engine judges "is it slower?" next to "does it convert better?". When a variant goes bad, a variant-scoped Grafana alert marks the flag **unhealthy in Flagsmith**, and a person decides what to do.

Built for [Toggle Wars](https://www.wemakedevs.org/hackathons/flagsmith), Track 3: Build on Open Source Flagsmith. Everything runs on **self-hosted Flagsmith** with one `docker compose up`.

> **The problem.** An experiment says one-click checkout wins: **+46% purchases, 100% chance to beat control**. Ship it? Flagsmith Experimentation tells you about the business metric. It can't tell you that the same variant is **2.8× slower at p95 and fails 2.5× as often**, unless something measures that **per variant** and feeds it back. That something is Flagsight.

![Flagsight dashboard: one_click wins on purchases but fails both guardrails](docs/images/grafana-dashboard.png)

---

## See it

**Flagsmith's own verdict, guardrails included** (`npm run report`, from the demo run above: about 5,000 simulated shoppers):

```
[PRIMARY] Purchase  (occurrence, expected: increase)
    control      n=2584  value=0.082
    one_click    n=2448  value=0.119  lift +46.1%  95% CI [+21.5%, +70.7%]  chance to beat control 100%  → WINNING

[GUARDRAIL] Latency guardrail (mean ms)  (mean, expected: not increase)
    control      n=2584  value=92.130
    one_click    n=2448  value=273.092  lift +196.4%  95% CI [+191.3%, +201.5%]  chance to beat control 0%  → FAILING

[GUARDRAIL] Error guardrail  (occurrence, expected: not increase)
    control      n=2584  value=0.022
    one_click    n=2448  value=0.057  lift +153.0%  95% CI [+76.7%, +229.2%]  chance to beat control 0%  → FAILING

⚠  Guardrail failing: Latency guardrail (mean ms), Error guardrail. Do not roll out on the primary metric alone.
```

**The variant-scoped alert marks the flag Unhealthy inside Flagsmith** (Feature Health, switched on through Flagsmith on Flagsmith):

![Flagsmith features list: checkout_flow shows an Unhealthy badge with an active alert](docs/images/flagsmith-unhealthy.jpg)

**One trace from the app into Flagsmith's own server:** the checkout request, the SDK's flag call, Flagsmith's `POST /api/v1/identities/` span with its SQL queries, then the N+1 fraud checks that cause the regression. Flagsmith's spans sit slightly to the right because the Docker VM's clock differs a little from the host's.

![Grafana trace: checkout-demo spans with flagsmith-api spans and SQL nested inside](docs/images/trace-into-flagsmith.jpg)

---

## What you get

| | |
|---|---|
| **`@flagsight/flagsmith-otel`** (TypeScript package) | Wraps the Flagsmith Node SDK. Adds `feature_flag.*` attributes to traces, per-variant RED metrics (rate, errors, duration) and guardrail events for Flagsmith. Three lines to add to an Express app. |
| **Guardrails inside Flagsmith** | For each enrolled user, request latency and errors are sent to Flagsmith as events. Attached as metrics with expected direction *should not increase*, they're scored by Flagsmith's Bayesian engine: lift, 95% credible interval, chance to beat control. |
| **Grafana dashboard** | p95 latency, error rate and traffic split by variant. Flagsmith's verdict for **every** metric, guardrails included (Flagsmith's own results page currently shows only the primary metric). Traces filtered by variant. Flag changes shown as annotations. |
| **Variant-scoped alerts → Flagsmith Feature Health** | "Variant p95 > 1.25× control" and "variant errors > 2× control". They fire into Flagsmith's Feature Health, which marks the flag **Unhealthy** in the dashboard. |
| **One trace, app to Flagsmith to SQL** | Flagsmith's server exports OpenTelemetry too, so a checkout trace contains the app's spans, the flag evaluation, **Flagsmith's own API span** and its SQL queries. |
| **`flagsight report`** | CLI that prints every metric's verdict. It exits with 1 when a guardrail is failing, so you can use it as a CI gate. |
| **Reproducible stack + bootstrap** | Self-hosted Flagsmith (pinned 2.294.0), OTel Collector, Tempo, Prometheus and Grafana, plus a script that configures everything through Flagsmith's REST API. |

```mermaid
flowchart LR
  subgraph app["Your Node app"]
    SDK["Flagsmith SDK\n(getExperimentFlag)"] --> FS["Flagsight wrapper\n+ Express middleware"]
  end
  FS -- "exposures, purchase,\nguardrail_latency_ms, guardrail_error" --> FLAG["Flagsmith (self-hosted)\nExperimentation + Bayesian engine"]
  FS -- "OTLP: traces + per-variant metrics" --> COL["OTel Collector"]
  FLAG -- "its own traces (same trace id)" --> COL
  COL --> TEMPO["Tempo"] & PROM["Prometheus"]
  PROM & TEMPO --> GRAF["Grafana\nFlagsight dashboard"]
  FLAG -- "experiment results API\n(all metrics)" --> FS
  GRAF -- "variant-scoped alert\n(labels: flagsmith_feature)" --> FH["Flagsmith Feature Health\n→ flag marked Unhealthy"]
  FLAG -- "flag changes → annotations" --> GRAF
```

---

## Quick start

About 2 minutes from a clean state once the Docker images are downloaded (measured). The first run also pulls the images.

**You need:** Docker Desktop with Compose 2.24+ (about 3 GB free memory), Node.js 20+, and free ports 3000, 3001, 3200, 4317, 4318, 8000, 8001 and 9595.

```bash
git clone https://github.com/Prakharpan-dey/flagsight.git && cd flagsight
npm install
npm run build                # builds the @flagsight/flagsmith-otel package
npm run stack:up             # Flagsmith + Collector + Tempo + Prometheus + Grafana
npm run bootstrap            # configures Flagsmith through its API (safe to run again)
```

Then, in two terminals:

```bash
npm run demo                 # checkout demo on http://localhost:3001
```

```bash
npm run loadgen              # 1,000 simulated shoppers (about 15 s)
npm run loadgen -- --minutes 4   # sustained traffic, so the alerts can fire
```

**What you should see:**

| Where | URL | What |
|---|---|---|
| Grafana | http://localhost:3000/d/flagsight | p95 and errors by variant (one_click is slower and fails more), the Flagsmith verdict table, traces. Anonymous view works; admin login is `admin` / `GRAFANA_ADMIN_PASSWORD` from `.env` (default `flagsight`). |
| Flagsmith | http://localhost:8000 | The experiment "One-click checkout v1", running. After about 2 minutes of sustained load, `checkout_flow` shows an **Unhealthy** badge. Login is in `.flagsight/admin.env`. |
| Terminal | `npm run report -- --refresh` | Every metric's verdict from Flagsmith, including guardrails. Flagsmith allows one refresh every 5 minutes. |

### Then fix it, and prove the fix

Flagsight's job is to make the decision better, not just to raise an alarm. The trace shows the cause: an N+1 fraud check in one_click, running one call per cart item before payment. The demo ships a fixed version: one batched check, run in parallel with payment authorization.

```bash
# stop the demo (Ctrl+C), then:
npm run bootstrap -- --new-experiment   # completes v1 (ended experiments are frozen) and starts v2
npm run demo:fixed                      # one_click with batched fraud checks
npm run loadgen -- --minutes 4
npm run report -- --refresh
```

What happened when we did this (about 4,800 simulated shoppers per experiment):

| Experiment | one_click change | Purchase (primary) | Latency guardrail | Error guardrail |
|---|---|---|---|---|
| v1 | original (N+1 checks) | **+46%**, winning | **+196%**, failing | **+153%**, failing |
| v2 | checks batched only | **+52%**, winning | **+77%**, still failing | −17%, holding |
| v3 | one batched check, parallel with payment | **+63%**, winning | **+1.0%** [−0.1%, +2.0%], holding | −11%, holding |

The first fix wasn't enough, and the latency guardrail said so: batching alone still left a fraud check that control doesn't have on the critical path. Only v3 is safe to roll out. Both alerts resolved, and Flagsmith's Feature Health went back to **HEALTHY**. "Holding" means the guardrail's credible interval crosses zero: no evidence of harm.

If `npm run demo` says the port is in use, an earlier demo is still running: stop it, or set `PORT=3002` (and `DEMO_URL=http://localhost:3002` for loadgen). To stop everything: `npm run stack:down` (add `-v` to the compose command to delete all data). `npm run doctor` checks every hop and tells you how to fix what's broken.

---

## Use it in your own app

```bash
npm install @flagsight/flagsmith-otel @flagsmith/nodejs @opentelemetry/api
```

```ts
import { Flagsmith } from '@flagsmith/nodejs';
import { instrumentFlagsmith, flagsightMiddleware, flagsightErrorHandler, flagsightHttpRequestHook } from '@flagsight/flagsmith-otel';

// In your OpenTelemetry setup, so Flagsight tags the HTTP server span:
//   getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-http': { requestHook: flagsightHttpRequestHook } })

const flagsmith = instrumentFlagsmith(new Flagsmith({ environmentKey, enableEvents: true /* + self-hosted URLs */ }));
app.use(flagsightMiddleware({ flagsmith }));   // before your routes
// ...routes call flagsmith.getExperimentFlag(flag, userId) where the user sees the variant...
app.use(flagsightErrorHandler);                // before your error handler
process.on('SIGTERM', () => flagsmith.close()); // sends buffered events
```

Then attach two metrics to your experiment in Flagsmith:

| Metric | Event | Aggregation | Expected direction |
|---|---|---|---|
| Latency guardrail | `guardrail_latency_ms` | Mean | Should not increase |
| Error guardrail | `guardrail_error` | Occurrence | Should not increase |

Options: `flags` (allow-list), `guardrails: { sampleRate, latencyEvent, errorEvent, enabled }`, `maxVariantsPerFlag`, `durationBuckets`, `environment`, `meter`.

### What gets recorded

**Traces**
- A `feature_flag.evaluation` span event where the flag is evaluated, with `feature_flag.key`, `feature_flag.result.variant`, `feature_flag.result.reason`, `feature_flag.provider.name`, `feature_flag.context.id` and `flagsmith.experiment.id`. The names follow the [OpenTelemetry feature-flag semantic conventions](https://opentelemetry.io/docs/specs/semconv/feature-flags/). Those define the evaluation as a *log* event; Flagsight records it as a span event so it shows inline in traces.
- `flagsmith.flag.<key>.variant` on the request's **server span**, so you can query whole requests: `{ span.flagsmith.flag.checkout_flow.variant = "one_click" }`.

**Metrics** (Prometheus names)
- `flagsmith_variant_request_duration_seconds` (histogram)
- `flagsmith_variant_requests_total`
- `flagsmith_variant_errors_total`
- `flagsmith_evaluations_total`

Labels are flag key, variant, route, outcome and in-experiment. Never user ids or raw flag values.

**Experiment results** (`startResultsExporter`): `flagsmith_experiment_{lift,ci_low,ci_high,chance_to_win,verdict}` for every metric.

**Flagsmith events:** `guardrail_latency_ms` (value in ms) and `guardrail_error`, with the same identity as the exposure.

### Design decisions

- **Experiment-aware, not just flag-aware.** The Flagsmith SDK puts *every* identity into a variant, even ones outside the experiment's rollout. Flagsight labels those `__not_enrolled__`, so they don't pollute variant numbers, and sends guardrail events only for enrolled identities.
- **Exposure points only.** Flagsight wraps `getExperimentFlag` and `trackExposureEvent`, the moments a user actually experiences a variant. Its middleware never evaluates flags.
- **Counted once.** Express fires both `finish` and `close`; a per-request guard records each request exactly once. Aborted requests are counted but kept out of latency, errors and guardrails.
- **Bounded cardinality.** At most 10 variants per flag (extras become `__other__`), at most 50 flags, and no ids or values as labels.
- **Honest verdicts.** `flagsight report` never calls a result whose credible interval crosses zero a win, even when Flagsmith's banner says "winner". An A/A test (identical variants) on this stack produced a 73% "winner" banner with an interval of −42% to +22%: noise.
- **Variant-scoped alerts.** Each alert compares a variant with control on the same flag. Flagsmith's own write-up of a January 2026 incident ("When Canary Alerts Go Wrong") traced a lock-out to alarms that weren't scoped to the version.
- **A person decides.** Alerts mark the flag unhealthy; they never switch it off. A running experiment locks its flag, and changing traffic mid-test spoils the statistics.

---

## How Flagsmith is used (and what had to be solved)

Flagsmith isn't an add-on here: without it there are no variants, exposures, guardrail statistics or health status.

- **Self-hosted Flagsmith 2.294.0** (open source), from Flagsmith's own `docker-compose.yml`. The file is vendored with only the image tag pinned; every addition is in `deploy/flagsmith/override.yml`.
- **Experimentation** with the built-in Flagsmith-database warehouse. `scripts/bootstrap.ts` creates the multivariate flag, its keyed variant (keys can only be set through `mv-options`, or no exposures are recorded), three metrics (Purchase, plus two guardrails with expected direction `not_increase`) and the experiment. The first metric is the primary one.
- **Bayesian results API.** The guardrails are computed by Flagsmith. The dashboard shows only the primary metric today, so Flagsight reads `/experiments/<id>/results/` and shows all metrics in Grafana and the CLI.
- **Feature Health** with the Grafana provider. On open source, the dashboard hides it behind an internal flag, so bootstrap sets up **Flagsmith on Flagsmith** (a second organisation, because the self-hosted free plan allows one project per organisation) and enables `feature_health`. Flagsmith switches on its own beta feature.
- **Grafana integration** sends flag changes to Grafana as annotations. Flagsmith blocks integration URLs on private networks (SSRF protection), so the stack allow-lists exactly one host with `SSRF_ALLOWED_HOSTS`. It also gives Grafana a dotted alias (`grafana.flagsight.test`), because Flagsmith's URL validator needs a dotted hostname.
- **Flagsmith's own OpenTelemetry export** (`OTEL_EXPORTER_OTLP_ENDPOINT`). Its API spans join the app's traces through `traceparent`.
- **The Node SDK's event pipeline**: `enableEvents`, a self-hosted `eventsApiUrl`, and a larger `maxBuffer`. The default buffer of 1,000 events drops the oldest under load.

## The demo, honestly

`examples/checkout-demo` is a tiny shop with one experiment: `checkout_flow` = `control` (classic two-step checkout) vs `one_click`. **Latency, errors and purchase rates are simulated** (see the top of `src/server.ts` and `scripts/loadgen.ts`): one_click has an N+1 "fraud check" (about 6 × 55 ms) and fails 5% of requests, against 2% for control, and simulated shoppers buy 12% vs 8% of the time. Traffic comes from `loadgen`, not real people, so read the results as a demonstration of the pipeline, not a finding about checkouts.

## Repository layout

```
packages/flagsmith-otel/   the reusable package (src/, test/), with a `flagsight` CLI
examples/checkout-demo/    Express demo, load generator, report script
deploy/                    docker compose: Flagsmith (vendored + override), Collector, Tempo, Prometheus, Grafana
scripts/bootstrap.ts       configures Flagsmith, Grafana and Feature Health through their APIs
docs/PLAN.md               design notes, trade-offs and the verification log
```

## Development

```bash
npm test             # vitest: attribution, isolation, count-once, guardrails, cardinality, verdicts, Express
npm run typecheck
```

## Limits and next steps

- Node.js and Express only for now. The core doesn't depend on a framework, so Fastify and Koa adapters are small additions.
- No metric→trace exemplars yet: the OpenTelemetry JS SDK doesn't support exemplars (open-telemetry/opentelemetry-js#5147). Use the dashboard's trace table instead.
- Guardrail latency in Flagsmith is a **mean per user**. Tail latency (p95) lives in Grafana. The two complement each other.
- Experiments need remote evaluation in Flagsmith today, so each evaluation is an API call. You can see it in the trace.
- Ideas: a small upstream PR to show non-primary metrics on Flagsmith's results page; an OpenFeature hook adapter.

## Licence

Apache-2.0. Flagsmith is © Flagsmith and is BSD-3-Clause licensed; this project uses it unmodified.
