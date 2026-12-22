# Flagsight

**Experiment-aware observability for [Flagsmith](https://github.com/Flagsmith/flagsmith).** Know what every variant does to your app's latency and error rate, and let Flagsmith's own statistics judge it.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-339933)
![Flagsmith 2.294](https://img.shields.io/badge/Flagsmith-2.294-7B51FB)
![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-native-425CC7)

Flagsmith Experimentation tells you which variant wins on a business metric. It can't tell you that the winning variant is three times slower or fails twice as often. Flagsight closes that gap:

- **Per-variant telemetry.** Every request is tagged with the flag variant it served, so latency, errors and traces split cleanly by variant in any OpenTelemetry backend.
- **Guardrails inside Flagsmith.** Latency and errors are sent back to Flagsmith as events, where its Bayesian engine scores them next to your goal metric.
- **Variant-scoped alerts.** A Grafana alert that compares each variant with control marks the flag **Unhealthy** in Flagsmith's Feature Health. A person decides what to do; nothing is switched off automatically.

![Flagsight dashboard: one_click wins on purchases but fails both guardrails](docs/images/grafana-dashboard.png)

## Contents

- [Why](#why)
- [Features](#features)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Using Flagsight in your app](#using-flagsight-in-your-app)
- [Promotion gate](#promotion-gate)
- [Reference](#reference)
- [Self-hosted Flagsmith notes](#self-hosted-flagsmith-notes)
- [Design decisions](#design-decisions)
- [Limitations and roadmap](#limitations-and-roadmap)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Why

An experiment reports that one-click checkout wins: **+34% purchases, 100% chance to beat control**. The same variant is **three times slower on average, and more than twice as many of its users hit an error**. Nothing on the experiment page says so, because it shows only the business metric, and your dashboards don't know which request belonged to which variant.

Flagsight measures speed and reliability per variant, feeds them into the experiment as guardrail metrics, and gives you one command to run before the variant goes to 100%. Flagsmith computes the statistics; Flagsight applies your tolerance:

```
$ flagsight gate

[PRIMARY] Purchase  (occurrence, expected: increase)
    control      n=11190  value=0.080
    one_click    n=11189  value=0.107  lift +33.8%  95% CI [+22.7%, +44.8%]  chance to beat control 100%  → WINNING

[GUARDRAIL] Latency guardrail (mean ms)  (mean, expected: not increase)
    control      n=11190  value=87.839
    one_click    n=11189  value=265.824  lift +202.6%  95% CI [+199.9%, +205.3%]  chance to beat control 0%  → FAIL (margin 5%)

[GUARDRAIL] Error guardrail  (occurrence, expected: not increase)
    control      n=11190  value=0.023
    one_click    n=11189  value=0.056  lift +140.4%  95% CI [+106.2%, +174.6%]  chance to beat control 0%  → FAIL (margin 1.00 points)

Gate: FAIL        (exit code 1)
```

The numbers come from the bundled demo, which uses simulated traffic (see [About the demo](#about-the-demo)).

## Features

| | |
|---|---|
| **`@flagsight/flagsmith-otel`** | A TypeScript package that wraps the Flagsmith Node SDK. It records `feature_flag.*` trace attributes, per-variant request metrics and guardrail events. Two lines to add to an Express app. |
| **Guardrail metrics** | For each enrolled user, request latency and errors become Flagsmith events. Attached to an experiment with expected direction *should not increase*, they get lift, a 95% credible interval and a chance to beat control. |
| **Grafana dashboard** | p95 latency, error rate and traffic split by variant; Flagsmith's verdict for every metric, guardrails included; traces filtered by variant; flag changes as annotations. Works for any flag through template variables. |
| **Variant-scoped alerts** | "Variant p95 > 1.25× control" and "variant error rate > 2× control", wired to Flagsmith Feature Health. |
| **End-to-end traces** | Flagsmith's server exports OpenTelemetry too, so one trace runs from your request through the flag evaluation into Flagsmith's own API span and SQL queries. |
| **Promotion gate** | `flagsight gate` decides whether a variant may go to 100%, using a tolerance margin per guardrail and a required minimum sample and runtime. Too little data is "not decidable yet", never a pass. Exit codes make it usable in CI. |
| **Reproducible stack** | Self-hosted Flagsmith (pinned to 2.294.0), OpenTelemetry Collector, Tempo, Prometheus and Grafana in one Compose project, plus an idempotent bootstrap script and a `doctor` command. |

A firing alert marks the flag Unhealthy in Flagsmith's features list:

![Flagsmith features list: checkout_flow shows an Unhealthy badge with an active alert](docs/images/flagsmith-unhealthy.jpg)

A single trace through the demo app and into Flagsmith's server. Flagsmith's spans sit slightly to the right because the Docker VM's clock differs a little from the host's.

![Grafana trace: checkout-demo spans with flagsmith-api spans and SQL nested inside](docs/images/trace-into-flagsmith.jpg)

## How it works

```mermaid
flowchart LR
  subgraph app["Your Node app"]
    SDK["Flagsmith SDK\n(getExperimentFlag)"] --> FS["Flagsight wrapper\n+ Express middleware"]
  end
  FS -- "exposures, conversions,\nguardrail_latency_ms, guardrail_error" --> FLAG["Flagsmith (self-hosted)\nExperimentation + Bayesian engine"]
  FS -- "OTLP: traces + per-variant metrics" --> COL["OTel Collector"]
  FLAG -- "its own traces (same trace id)" --> COL
  COL --> TEMPO["Tempo"] & PROM["Prometheus"]
  PROM & TEMPO --> GRAF["Grafana\nFlagsight dashboard"]
  FLAG -- "experiment results API\n(all metrics)" --> FS
  GRAF -- "variant-scoped alert\n(labels: flagsmith_feature)" --> FH["Flagsmith Feature Health\n→ flag marked Unhealthy"]
  FLAG -- "flag changes → annotations" --> GRAF
```

1. **Attribution.** The middleware opens a per-request scope (AsyncLocalStorage). When your code calls `getExperimentFlag`, the variant is stored in that scope, added to the active span as a `feature_flag.evaluation` event, and set on the request's server span.
2. **Metrics.** When the response finishes, one data point per evaluated flag and variant goes to the request duration histogram and the request and error counters.
3. **Guardrails.** For identities enrolled in the experiment, Flagsight sends `guardrail_latency_ms` (the request duration) and, on failure, `guardrail_error` to Flagsmith, using the same identifier as the exposure.
4. **Health.** Grafana evaluates the variant-scoped alert rules; firing alerts reach Flagsmith Feature Health through its Grafana webhook.

## Quick start

This starts the full stack and a demo shop with a running experiment. It takes about two minutes from a clean state once the Docker images are downloaded.

**Requirements:** Docker with Compose 2.24 or later (about 3 GB of free memory), Node.js 20 or later, and free ports 3000, 3001, 3200, 4317, 4318, 8000, 8001 and 9090.

```bash
git clone https://github.com/Prakharpan-dey/Flagsight.git
cd Flagsight
npm install
npm run build        # builds @flagsight/flagsmith-otel
npm run stack:up     # Flagsmith, Collector, Tempo, Prometheus, Grafana
npm run bootstrap    # configures Flagsmith through its API; safe to re-run
```

Start the demo shop, then send traffic from a second terminal:

```bash
npm run demo                       # http://localhost:3001
```

```bash
npm run loadgen                    # 1,000 simulated shoppers (about 15 s)
npm run loadgen -- --minutes 4     # sustained traffic, so the alerts can fire
```

**What you should see:**

| Where | Address | What |
|---|---|---|
| Grafana | http://localhost:3000/d/flagsight | p95 and errors by variant, Flagsmith's verdict table, traces. Anonymous viewing works; the admin login is `admin` with `GRAFANA_ADMIN_PASSWORD` from `.env` (default `flagsight`). |
| Flagsmith | http://localhost:8000 | The experiment "One-click checkout v1", running. After about two minutes of sustained load, `checkout_flow` shows an **Unhealthy** badge. The login is in `.flagsight/admin.env`. |
| Terminal | `npm run report -- --refresh` | Every metric's verdict, guardrails included. Flagsmith allows one refresh every 5 minutes. |
| Terminal | `npm run gate` | The promotion decision against `examples/checkout-demo/flagsight.config.yml`. The demo needs 500 shoppers per arm and 10 minutes of runtime; until then it answers "not decidable yet". |

Run `npm run doctor` at any point: it checks every connection and the common wiring mistakes, and says how to fix what it finds.

### Fix the regression and verify it

The demo's `one_click` variant has an N+1 problem: it runs one fraud check per cart item before payment. The trace shows it. A fixed version makes one batched check in parallel with payment authorization:

```bash
# stop the demo (Ctrl+C), then:
npm run bootstrap -- --new-experiment   # ends the current experiment and starts a new one
npm run demo:fixed
npm run loadgen -- --minutes 4
npm run gate -- --refresh               # once the experiment is 10 minutes old
```

Results from three experiments of about 4,800 simulated shoppers each:

| Experiment | one_click change | Purchase (primary) | Latency (5% margin) | Errors |
|---|---|---|---|---|
| v1 | original (N+1 checks) | **+46%**, winning | **+196%**, fail | **+153%**, fail |
| v2 | checks batched only | **+52%**, winning | **+77%**, fail | −17% |
| v3 | one batched check, parallel with payment | **+63%**, winning | **+1.0%** [−0.1%, +2.0%], pass | −11% [−48%, +26%], see below |

Batching alone was not enough: a check that control doesn't have was still on the critical path. In v3 latency is inside its margin.

The v3 error result shows why the margin matters. Its interval is wide because errors are rare. Under a 5% relative margin that is "not decidable yet". The demo's config allows 1 percentage point more users with errors, and v3 is inside that, so the gate passes.

### Stopping and troubleshooting

- Stop the stack with `npm run stack:down`. To delete all data as well, run `docker compose -f deploy/docker-compose.yml down -v`.
- If Prometheus can't bind its port, set `PROMETHEUS_PORT` to a free one before `npm run stack:up`. Windows reserves port ranges that change after a reboot.
- If `npm run demo` reports that the port is in use, an earlier demo is still running. Stop it, or set `PORT=3002` (and `DEMO_URL=http://localhost:3002` for `loadgen`).

### About the demo

`examples/checkout-demo` is a small shop with one experiment: `checkout_flow` = `control` (classic two-step checkout) vs `one_click`. **Latency, errors and purchase rates are simulated** (see the top of `src/server.ts` and `scripts/loadgen.ts`): one_click runs about 6 × 55 ms of sequential fraud checks and fails 5% of requests against 2% for control, and simulated shoppers buy 12% vs 8% of the time. Read the results as a demonstration of the pipeline, not as a finding about checkouts.

## Using Flagsight in your app

### Install

The package is not published to npm yet. Build it from this repository and install the tarball:

```bash
npm run build && npm pack -w @flagsight/flagsmith-otel
npm install /path/to/flagsight-flagsmith-otel-0.1.0.tgz @flagsmith/nodejs @opentelemetry/api
```

Peer dependencies: `@flagsmith/nodejs` 9.1 or later and `@opentelemetry/api` 1.7 or later. The package ships ESM and CommonJS builds with type definitions.

### Instrument an Express app

```ts
import { Flagsmith } from '@flagsmith/nodejs';
import {
  instrumentFlagsmith,
  flagsightMiddleware,
  flagsightErrorHandler,
  flagsightHttpRequestHook,
} from '@flagsight/flagsmith-otel';

// In your OpenTelemetry setup, so Flagsight can tag the HTTP server span:
//   getNodeAutoInstrumentations({
//     '@opentelemetry/instrumentation-http': { requestHook: flagsightHttpRequestHook },
//   })

const flagsmith = instrumentFlagsmith(
  new Flagsmith({ environmentKey, enableEvents: true /* + self-hosted URLs */ }),
  { flags: ['checkout_flow'], environment: 'Production' },
);

app.use(flagsightMiddleware({ flagsmith }));    // before your routes
// Routes call flagsmith.getExperimentFlag(flag, userId) where the user sees the variant.
app.use(flagsightErrorHandler);                 // before your own error handler

process.on('SIGTERM', () => flagsmith.close()); // sends buffered events
```

Call `getExperimentFlag` where the user actually sees the variant. It records an exposure, so calling it in generic middleware would expose users who never saw the change.

### Attach the guardrails to your experiment

Create these metrics in Flagsmith and attach them to the experiment after your goal metric (the first metric attached is the primary one):

| Metric | Event | Aggregation | Expected direction |
|---|---|---|---|
| Latency guardrail | `guardrail_latency_ms` | Mean | Should not increase |
| Error guardrail | `guardrail_error` | Occurrence | Should not increase |
| Slow-request rate (optional) | `guardrail_slow` | Mean | Should not increase |

Metrics can be added to a running experiment.

The slow-request rate covers tail latency. Flagsmith can't compute percentiles, so set `guardrails.slowThresholdMs` and Flagsight reports whether each request was slower than that. The metric is then each user's share of slow requests.

### Publish experiment results as metrics (optional)

`startResultsExporter` reads Flagsmith's results API and publishes every metric's verdict as OpenTelemetry gauges, which the bundled dashboard displays:

```ts
import { startResultsExporter } from '@flagsight/flagsmith-otel';
import { metrics } from '@opentelemetry/api';

startResultsExporter({
  apiUrl: 'http://localhost:8000/api/v1/',
  apiKey: process.env.FLAGSMITH_API_KEY!,         // organisation API key that can read experiments
  environmentKey: process.env.FLAGSMITH_ENVIRONMENT_KEY!,
  flag: 'checkout_flow',
  meter: metrics.getMeter('my-app'),
});
```

Run it in one process rather than in every replica: it holds an API key and asks Flagsmith to recompute results.

## Promotion gate

`flagsight gate` answers one question, once: may this variant go to 100%?

```bash
export FLAGSMITH_API_URL=http://localhost:8000/api/v1/
export FLAGSMITH_API_KEY=...            # an organisation key that can read experiments
export FLAGSMITH_ENVIRONMENT_KEY=...
flagsight gate --refresh
```

Put the criteria in `flagsight.config.yml`, so they are reviewed like code and agreed before the result is known:

```yaml
experiment: { flag: checkout_flow }

required:                 # the decision point; both are mandatory
  min_exposures: 500      # users per arm
  min_runtime: 7d         # at least a full weekly cycle

defaults:
  margin: 5%              # a guardrail may get at most 5% worse
  max_age: 2h             # older results are stale

metrics:                  # keyed by the metric's name in Flagsmith
  "Latency guardrail": { margin: 3% }
  "Error guardrail": { margin: { absolute: 0.01 } }   # at most 1 percentage point more users with an error
```

**How a guardrail is judged.** The margin is compared with Flagsmith's 95% credible interval on the change:

| Interval | Verdict |
|---|---|
| Entirely within the margin | **pass**, even if it is a small, certain regression |
| Entirely beyond the margin | **fail** |
| Straddling the margin | **inconclusive**: collect more data |

**Exit codes**

| Code | Status | Meaning |
|---|---|---|
| 0 | pass | Every guardrail is within its margin. |
| 1 | fail | At least one guardrail is beyond its margin. |
| 2 | error | Usage, configuration or API error, or no guardrails attached. |
| 3 | undecidable | Too early, too few users, stale results, or an inconclusive guardrail. |
| 4 | srm | Sample ratio mismatch: the traffic split is broken, so nothing can be trusted. |

**How the traffic split is checked.** Flagsight compares the users in each arm with the experiment's rollout (a chi-squared test, threshold `srm_threshold`, default 0.001). It doesn't rely on Flagsmith's `srm_p_value`, which is empty for rollout experiments in 2.294. If the rollout is no longer available, for example after a newer experiment replaced it, the check can't run: the gate prints a warning and decides on the guardrails alone. Changing the split while an experiment runs also looks like a mismatch, so start a new experiment instead.

**Use it at the decision point, not on every pull request.** The experiment runs in production, and checking again and again until the answer is green defeats the statistics. Before the minimum sample and runtime the gate won't answer, even if a guardrail looks bad. With `--state <file>`, a fail stays a fail until the config changes. [docs/examples/guardrail-gate.yml](docs/examples/guardrail-gate.yml) is a GitHub Actions workflow to start from.

## Reference

### Options

`instrumentFlagsmith(client, options)`:

| Option | Default | Description |
|---|---|---|
| `flags` | all flags | Allow-list of flag keys to attribute. |
| `environment` | none | Environment name or key, recorded as `feature_flag.set.id`. |
| `guardrails.enabled` | `true` | Send guardrail events for enrolled identities. |
| `guardrails.sampleRate` | `1` | Fraction of users whose requests send guardrail events. Lower it in production to reduce event volume. Users are chosen by a stable hash, so a sampled user sends all their events. |
| `guardrails.latencyEvent` | `guardrail_latency_ms` | Event name for request latency (milliseconds). |
| `guardrails.errorEvent` | `guardrail_error` | Event name for failed requests. |
| `guardrails.slowThresholdMs` | off | Requests slower than this count as slow. Setting it turns on the slow-request event. |
| `guardrails.slowEvent` | `guardrail_slow` | Event name for the slow-request guardrail (1 or 0 per request). |
| `maxVariantsPerFlag` | `10` | Further variants are reported as `__other__`. |
| `maxFlags` | `50` | Further flags are ignored for metrics. |
| `durationBuckets` | dense 5 ms to 5 s | Histogram bucket boundaries, in seconds. |
| `meter` | global meter | The OpenTelemetry meter to use. |

### Traces

- A `feature_flag.evaluation` span event where the flag is evaluated, with `feature_flag.key`, `feature_flag.result.variant`, `feature_flag.result.reason`, `feature_flag.provider.name`, `feature_flag.context.id` and `flagsmith.experiment.id`. Attribute names follow the [OpenTelemetry feature-flag semantic conventions](https://opentelemetry.io/docs/specs/semconv/feature-flags/), which define the evaluation as a log event; Flagsight records it as a span event so it appears inline in traces.
- `flagsmith.flag.<key>.variant` on the request's server span, so whole requests can be queried, for example `{ span.flagsmith.flag.checkout_flow.variant = "one_click" }` in TraceQL.

Identities outside the experiment's rollout are labelled `__not_enrolled__`.

### Metrics

| Prometheus name | Type | Description |
|---|---|---|
| `flagsmith_variant_request_duration_seconds` | Histogram | Request duration per variant. Aborted requests are excluded. |
| `flagsmith_variant_requests_total` | Counter | Requests per variant and outcome. |
| `flagsmith_variant_errors_total` | Counter | Failed requests (5xx or thrown errors) per variant. |
| `flagsmith_evaluations_total` | Counter | Flag evaluations per variant, for checking the traffic split. |
| `flagsmith_experiment_{lift,ci_low,ci_high,chance_to_win,verdict}` | Gauge | Flagsmith's results per metric and variant (from `startResultsExporter`). |
| `flagsmith_experiment_results_age_seconds` | Gauge | Time since Flagsmith last computed the results. |

Labels are flag key, variant, route, outcome and in-experiment. User ids and raw flag values are never used as labels.

### CLI

```
flagsight report [options]    print every metric and what the gate would say (exits 0, or 2 on errors)
flagsight gate   [options]    decide, with the exit codes above
```

| Option | Description |
|---|---|
| `--flag <name>` | Use this flag's running experiment, or its latest one. Defaults to the config file, then `FLAGSIGHT_FLAG`. |
| `--experiment <id>` | Use a specific experiment. |
| `--config <file>` | Config file. Defaults to `flagsight.config.yml`, `.yaml` or `.json` in the current directory. |
| `--refresh` | Ask Flagsmith to recompute first, and wait for the new results (once every 5 minutes). |
| `--wait <2m>` | How long `--refresh` waits. |
| `--json` | Print JSON. |
| `--min-exposures`, `--min-runtime`, `--max-age`, `--default-margin` | Override the config file. |
| `--on-inconclusive pass` | Exit 0 instead of 3 when the result is not decidable yet. |
| `--state <file>` | Record each gate run, and keep a fail until the config changes. |

The CLI needs `FLAGSMITH_API_URL`, `FLAGSMITH_ENVIRONMENT_KEY` and `FLAGSMITH_API_KEY` (`FLAGSMITH_ADMIN_API_KEY` also works). In GitHub Actions, `gate` adds a table to the job summary.

A goal metric is reported as **winning** or **losing** only when its chance to beat control is above 95% or below 5% and its interval doesn't cross zero. Goals never affect the gate.

### Environment variables

`npm run bootstrap` writes `.env` from `.env.example`. Never commit it.

| Variable | Used by | Description |
|---|---|---|
| `FLAGSMITH_ENVIRONMENT_KEY` | demo, CLI | Server-side environment key. Keep it secret. |
| `FLAGSMITH_API_URL` | demo, CLI | Flagsmith API, default `http://localhost:8000/api/v1/`. |
| `FLAGSMITH_EVENTS_URL` | demo | Where the SDK sends events. For self-hosted with the Flagsmith database warehouse, the API itself: `http://localhost:8000/api/`. |
| `FLAGSMITH_ADMIN_API_KEY` | demo, CLI | Organisation API key, used to read experiment results. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | demo | OpenTelemetry Collector, default `http://localhost:4318`. |
| `GRAFANA_ADMIN_PASSWORD` | stack | Grafana admin password, default `flagsight`. |
| `PROMETHEUS_PORT` | stack, `doctor` | Prometheus port on your machine, default `9090`. Set it in your shell. |

## Self-hosted Flagsmith notes

The stack uses open-source Flagsmith 2.294.0 from Flagsmith's own `docker-compose.yml`, vendored with only the image tag pinned. All additions live in `deploy/flagsmith/override.yml`. A few things needed care, and `scripts/bootstrap.ts` handles each of them:

- **Experimentation** runs on the built-in Flagsmith-database warehouse. Variant keys can only be set through the `mv-options` endpoint; a variant without a key records no exposures.
- **Results.** Flagsmith computes Bayesian results for every attached metric, but its results page currently shows only the primary one. Flagsight reads `/experiments/<id>/results/` to show them all.
- **Feature Health** is hidden in the open-source dashboard behind an internal flag. Bootstrap enables it through Flagsmith-on-Flagsmith, in a second organisation because the self-hosted free plan allows one project per organisation.
- **Grafana integration.** Flagsmith's SSRF protection blocks integration URLs on private networks, so the stack allow-lists one host with `SSRF_ALLOWED_HOSTS`. Grafana gets a dotted alias, `grafana.flagsight.test`, because Flagsmith's URL validator needs a dotted hostname.
- **Server traces.** `OTEL_EXPORTER_OTLP_ENDPOINT` makes Flagsmith export its own spans, which join the app's traces through `traceparent`.
- **SDK events.** Set `enableEvents`, a self-hosted `eventsApiUrl`, and a larger `maxBuffer`: the default buffer of 1,000 events drops the oldest under load.

## Design decisions

- **Experiment-aware, not just flag-aware.** The Flagsmith SDK places every identity in a variant, even those outside the experiment's rollout. Flagsight labels them `__not_enrolled__` and sends them no guardrail events.
- **Exposure points only.** Flagsight wraps `getExperimentFlag` and `trackExposureEvent`, the moments a user actually experiences a variant. The middleware never evaluates flags.
- **Counted once.** Express emits both `finish` and `close`; a per-request guard records each request exactly once. Aborted requests are counted but kept out of latency, errors and guardrails.
- **Bounded cardinality.** At most 10 variants per flag and 50 flags, and no ids or values as labels.
- **Flagsmith is the judge.** Flagsight never computes its own statistics, so its verdict can't disagree with the numbers in Flagsmith. It only compares Flagsmith's interval with your margin.
- **Fail closed.** Missing data, API errors, unexpected responses and a broken traffic split each have their own non-zero exit code. None of them can look like a pass.
- **Conservative verdicts.** A result whose credible interval crosses zero is never called a win. An A/A test (identical variants) on this stack produced a 73% "winner" banner with an interval of −42% to +22%.
- **Variant-scoped alerts.** Each rule compares a variant with control on the same flag, so one version's errors can't mask or block another's.
- **A person decides.** Alerts mark the flag unhealthy and never switch it off. A running experiment locks its flag, and changing traffic mid-test invalidates the statistics.

## Limitations and roadmap

**Current limitations**

- Node.js and Express only. The core is framework-independent, so other adapters are small.
- No metric-to-trace exemplars: the OpenTelemetry JS SDK doesn't support them yet ([open-telemetry/opentelemetry-js#5147](https://github.com/open-telemetry/opentelemetry-js/issues/5147)). Use the dashboard's trace table instead.
- Flagsmith judges latency as a mean per user and can't compute percentiles. Use the slow-request guardrail for the tail; p95 is in Grafana.
- The gate relies on Flagsmith's experiments API, which is in beta. It has been run against self-hosted 2.294.0 only, not Flagsmith Cloud.
- Flagsmith experiments require remote evaluation, so each evaluation is an API call. Its cost shows in the trace.

**Roadmap**

- [ ] Publish `@flagsight/flagsmith-otel` to npm
- [ ] Fastify and Koa adapters
- [ ] Verify Flagsmith Cloud
- [ ] Attribute flags read through `getIdentityFlags`
- [ ] Packaged GitHub Action for the promotion gate
- [ ] OpenFeature hook adapter
- [ ] Exemplars, once the OpenTelemetry JS SDK supports them
- [ ] Propagate the variant to downstream services through baggage

## Development

```bash
npm install
npm test             # builds, then runs unit tests, recorded Flagsmith responses, and the real CLI
npm run typecheck
npm run build
```

Repository layout:

```
packages/flagsmith-otel/   the package (src/, test/) and the flagsight CLI
examples/checkout-demo/    Express demo, load generator, report script
deploy/                    Compose stack: Flagsmith (vendored + override), Collector, Tempo, Prometheus, Grafana
scripts/                   bootstrap.ts and doctor.ts
docs/images/               screenshots used in this README
```

## Contributing

Issues and pull requests are welcome. Please open an issue before starting larger changes, run `npm test` and `npm run typecheck` before submitting, and keep new metric labels within the cardinality rules above.

## License

[Apache-2.0](LICENSE). Flagsmith is © Flagsmith and BSD-3-Clause licensed; this project uses it unmodified.
