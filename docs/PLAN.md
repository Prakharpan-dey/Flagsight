# Flagsight: plan for the Flagsmith + OpenTelemetry bridge (Toggle Wars, Track 3)

## 0. Context

**Why this project exists.** Flagsmith Experimentation tells you which variant wins on a business metric, such as conversion. It cannot tell you whether that variant made the app slower or caused more errors. Today a team would have to line up flag rollout times with Grafana charts by hand. **Flagsight** closes that gap. Every request is tagged with the flag variants it was served. That gives per-variant latency and error metrics in Grafana, with links to the matching traces. Those numbers also go back into Flagsmith as **guardrail metrics**, so Flagsmith's own Bayesian engine judges them next to conversion. When a variant looks unhealthy, Flagsmith's **Feature Health** marks the flag unhealthy, and a person decides what to do.

**Positioning (README tagline):** *Flagsight: feature-flag observability and experiment guardrails. Know what every variant is doing to your application.*

**What's already out there, and what's new.** Flagsmith already has a tutorial on feature performance monitoring. It combines Prometheus metrics, Grafana dashboards and alerts, and Feature Health. Wiring Flagsmith, Grafana and Feature Health together is therefore **not** new, and the README and video must not pitch it that way. What is new:

- **Existing approach:** Flagsmith → app metrics → Grafana → Feature Health
- **Flagsight:** Flagsmith *experiment* → variant attribution → OTel traces and metrics → comparison per variant → **guardrail metrics sent back into Flagsmith's Bayesian engine** → Feature Health

**Three deliverables that cannot be cut:**
1. A reusable TypeScript instrumentation package
2. A working dashboard of latency and errors per variant, with drill-down into traces
3. Guardrail results showing on the Flagsmith experiment page itself

**Target:** Track 3, "Build on Open Source Flagsmith" (PS5 + GTA 6). Judges look for self-hosted Flagsmith, integrations and plugins, developer tools, and something easy for others to reuse.

**Decisions already made with you:**
- Node.js / TypeScript only
- Solo entry
- Alerting marks the flag unhealthy only. There is no automatic kill switch.

**Hard constraints from the hackathon rules** (wemakedevs.org/hackathons/flagsmith/rules):
- **Rule 04:** The main coding must start after **Nov 26, 8:00 AM IST**. Today (Nov 23) we only plan, research and sketch. **No project code before the start.** This plan file is allowed.
- **Rule 08:** Submit a public GitHub repo, a README with setup steps and how Flagsmith is used, and a short demo video.
- **Deadline:** Nov 29, 8:00 PM IST. Late entries are not accepted. Aim to submit by Nov 29 at about 2 PM IST.
- **Rule 07:** AI assistants are allowed, but you must be able to explain the code. The plan keeps the code small and readable for that reason.
- There is a webinar with the Flagsmith team on **Nov 23, 8:30 PM IST**. It's worth watching to confirm the beta API details below.

---

## 1. Research findings that shaped the design

These come from docs.flagsmith.com, read on Nov 23, 2026.

| Finding | Source | Effect on the design |
|---|---|---|
| Experiments use **remote evaluation only**. Exposures and events are joined **per identity**. | run-an-experiment | The wrapper must identify every user and use the same identifier for flags and events. Local evaluation mode is not supported for experiment flags. |
| Node SDK `@flagsmith/nodejs` **9.1.0+**: `new Flagsmith({environmentKey, enableEvents:true, apiUrl, eventProcessorConfig:{eventsApiUrl}})`, `getExperimentFlag(key, id)`, `getIdentityFlags(id).getFlag(key)`, `flag.experiment?.inExperiment`, `flag.variant`, `trackExposureEvent`, `trackEvent`, `await close()` | run-an-experiment (Node tab) | These are the exact calls the wrapper wraps. `close()` must run on shutdown, or buffered events are lost. |
| A self-hosted instance using the Flagsmith database takes events at `http://localhost:8000/api/`. The SDK adds `v1/events`. | experimentation/self-hosting | `eventsApiUrl` must be set. Otherwise events go silently to Flagsmith Cloud, which the docs list as a top failure cause. |
| The official `docker-compose.yml` has `EXPERIMENTATION_ENABLED: 'true'` and `PROMETHEUS_ENABLED: 'true'`, with ports 8000 (API/UI) and 8001 (task processor). It needs 4 GB of RAM for Docker. | upstream compose file | Reuse it without changes. Add the observability stack next to it. |
| The warehouse is connected with `POST /api/v1/environments/<key>/warehouse-connections/` and `{"warehouse_type":"postgres","config":{"source":"flagsmith_database"}}`. | run-locally-with-a-coding-agent | The bootstrap script makes this call. |
| Admin bootstrap uses `POST /api/v1/auth/users/` with `superuser:true`, only while no users exist. Then it creates the org, project and environments, and a master API key at `POST /api/v1/organisations/<id>/master-api-keys/`. The CLI needs `FLAGSMITH_API_KEY_localhost_8000`. | run-locally-with-a-coding-agent | One idempotent bootstrap script does all of this. |
| Experiment setup: `feature create --value control --enabled`. **Every variant needs a key**, or it records no exposures. Metric: `POST .../experiment-metrics/`. Experiment: `POST .../experiments/`, then `/start/`. Results refresh at most once every 5 minutes. | set-up-with-a-coding-agent | The bootstrap uses the same payloads. The demo script waits for the refresh rate limit. |
| Metric aggregations are `occurrence`, `count`, `sum` and `mean`. Direction can be up, down or informational. | create-metrics | This makes guardrails possible: a latency **mean** that should go down and an error **occurrence** that should go down. |
| The **Grafana integration already exists**. Flag changes become Grafana annotations tagged `flagsmith`. | integrations/grafana | Don't rebuild annotations. Configure the built-in integration. |
| **Feature Health** (beta) accepts Grafana/Alertmanager alerts through a webhook. Alert labels `flagsmith_feature` and `flagsmith_environment` mark features unhealthy. Release Pipelines can use it as a kill switch. | feature-health-metrics | This is the "mark unhealthy" loop you chose, built on a native Flagsmith feature. |
| The Flagsmith **server itself** exports OTel traces when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and it **honours `traceparent`**. | deployment-self-hosting/observability/opentelemetry | One trace can run from the demo app into Flagsmith's own flag-evaluation spans, down to its SQL queries. Nobody else will have this. |
| OTel semantic conventions (v1.45, status: development) define the `feature_flag.evaluation` **event, recorded as a Logger (log-record) Event, not a span event**, with `feature_flag.key`, `feature_flag.result.variant`, `feature_flag.result.value`, `feature_flag.provider.name`, `feature_flag.context.id`, `feature_flag.set.id` and `feature_flag.result.reason`. | opentelemetry.io semconv | Use these exact attribute names, so any OTel backend understands them. Because the conventions record the event as a log record, our span event is described as a **practical adaptation for trace navigation**, not exact compliance (section 3.3). |
| OpenFeature already has OTel hooks, and Flagsmith has OpenFeature providers. | integrating-with-flagsmith/openfeature | "Add a span event per flag evaluation" **is not new on its own**. What's new: experiment awareness, per-variant RED metrics (rate, errors, duration), guardrails going back into Flagsmith, and Feature Health. Section 3.1 covers why this isn't built as an OpenFeature hook. |

---

## 2. Architecture

### 2.1 Big picture

```
                         ┌──────────────────────── docker compose (one network: flagsight) ──────────────────────────┐
                         │                                                                                             │
 ┌──────────────┐  HTTP  │  ┌─────────────────────────────┐   remote eval + traceparent   ┌───────────────────────────┐ │
 │ loadgen.ts   │───────▶│  │ checkout-demo (Express)     │──────────────────────────────▶│ Flagsmith API :8000       │ │
 │ (simulated   │        │  │  ├ OTel NodeSDK             │   events (exposures, conv,    │  ├ experiments (Bayesian) │ │
 │  users)      │        │  │  ├ @flagsight/flagsmith-otel│   guardrail.*) → /api/v1/events│  ├ Feature Health         │ │
 └──────────────┘        │  │  │  ├ instrumented client   │                               │  ├ Grafana integration ───┼─┼──┐ annotations
 ┌──────────────┐        │  │  │  ├ AsyncLocalStorage ctx │                               │  └ OTEL export (own spans)│ │  │
 │ browser UI   │───────▶│  │  │  ├ express middleware    │                               └──────────┬────────────────┘ │  │
 └──────────────┘        │  │  │  └ guardrail emitter     │                                          │ OTLP             │  │
                         │  │  └ OTLP exporter ───────────┼───────────┐                              ▼                  │  │
                         │  └─────────────────────────────┘           ▼                  ┌──────────────────────┐       │  │
                         │                                 ┌────────────────────┐        │ postgres (flags +    │       │  │
                         │                                 │ otel-collector     │◀───────│ experiment events)   │       │  │
                         │                                 │ (contrib)          │        └──────────────────────┘       │  │
                         │                                 └──┬──────────────┬──┘                                       │  │
                         │                          traces    │              │ metrics (OTLP → Prometheus OTLP receiver) │  │
                         │                                    ▼              ▼                                            │  │
                         │                            ┌──────────┐   ┌──────────────┐                                    │  │
                         │                            │  Tempo   │   │ Prometheus   │ (exemplars on)                     │  │
                         │                            └────┬─────┘   └──────┬───────┘                                    │  │
                         │                                 └──────┬─────────┘                                            │  │
                         │                                        ▼                                                      │  │
                         │                               ┌─────────────────┐  alert (labels flagsmith_feature) ──────────┼──┘
                         │                               │ Grafana :3000   │─────────────▶ Flagsmith Feature Health webhook
                         │                               │ provisioned     │◀──────────── annotations from Grafana integration
                         │                               └─────────────────┘                                               │
                         └─────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 2.1a Network endpoints (two separate network contexts)

The demo app runs on the **Windows host**. Flagsmith and the observability stack run **inside Docker**. Docker's service names, such as `otel-collector`, **do not resolve from the host**. Each side gets its own configuration:

| Caller → target | Endpoint | Configured in |
|---|---|---|
| Host app → Collector (OTLP) | `http://localhost:4318` | `.env` → `OTEL_EXPORTER_OTLP_ENDPOINT` |
| Host app → Flagsmith API | `http://localhost:8000/api/v1/` | `.env` → `FLAGSMITH_API_URL` |
| Host app → Flagsmith events | `http://localhost:8000/api/` | `.env` → `FLAGSMITH_EVENTS_URL` |
| Flagsmith containers → Collector | `http://otel-collector:4318` | `deploy/flagsmith/override.yml` |
| Flagsmith container → Grafana (integration) | `http://grafana:3000` | Flagsmith integration UI |
| Grafana container → Flagsmith Feature Health webhook | the URL Flagsmith gives, with host rewritten to `flagsmith:8000` if it shows `localhost` | Grafana contact point |

The collector publishes ports 4317 and 4318 to the host. If the app is run as a container (the optional profile), it uses Docker service names and a separate `.env.docker`.

### 2.2 Four signal paths

1. **Attribution path, in process.** The request starts. The middleware **captures the HTTP server span** with `trace.getActiveSpan()` at that moment, when it is the server span from `instrumentation-http`, and stores it in the AsyncLocalStorage scope. Each flag evaluation through the instrumented client records `{flagKey, variant, inExperiment}` in that scope, adds a `feature_flag.evaluation` span event to the **currently active** span (where the evaluation happened), and sets `flagsmith.flag.<key>.variant` on the **captured server span**. A flag evaluated deep in a child span still tags the request's root span, so TraceQL queries behave the same everywhere. When the request finishes, the middleware adds one data point per evaluated (flag, variant) to the histogram and counters.
2. **Observability path.** The OTLP exporter sends data to the Collector. Traces go to Tempo. Metrics go to Prometheus, with exemplars that link a metric point to a trace ID. Grafana shows both.
3. **Guardrail path, back into Flagsmith.** For identified, enrolled users, the middleware calls `trackEvent('guardrail_latency_ms', {identifier, value})` and, on 5xx responses, `trackEvent('guardrail_error', {identifier})`. The experiment has these as secondary metrics that should go down, so Flagsmith's Bayesian engine computes the chance each variant is worse.
4. **Control path.** A Grafana alert rule labelled `flagsmith_feature=<flag>` fires and calls the Flagsmith Feature Health webhook. The flag shows as **unhealthy** in the dashboard. A person ends the experiment or turns the variant off. When they change the flag, Flagsmith's Grafana integration posts an annotation, so the chart shows exactly when it happened.

### 2.3 Repository layout (npm workspaces monorepo)

```
D:\Flagsmith\  (git repo: flagsight)
├─ package.json                      # workspaces: packages/*, examples/*
├─ tsconfig.base.json
├─ packages/
│  └─ flagsmith-otel/                # the reusable product (publishable to npm)
│     ├─ src/index.ts                # public API: instrumentFlagsmith, flagsightMiddleware, types
│     ├─ src/instrument.ts           # wraps a Flagsmith client (composition, not Proxy)
│     ├─ src/context.ts              # AsyncLocalStorage request scope + baggage helpers
│     ├─ src/attributes.ts           # semconv attribute names + variant resolution
│     ├─ src/metrics.ts              # meter, histogram, counters, cardinality guard
│     ├─ src/guardrails.ts           # sampled trackEvent emitter
│     ├─ src/express.ts              # Express/Connect middleware (also works for Fastify via hook adapter later)
│     └─ test/*.test.ts              # vitest + InMemorySpanExporter / InMemoryMetricExporter
├─ examples/
│  └─ checkout-demo/
│     ├─ src/otel.ts                 # NodeSDK bootstrap (must load first: node --import)
│     ├─ src/server.ts               # Express app: /api/checkout, /api/products, static UI
│     ├─ src/variants.ts             # control vs one_click implementations (one is slower/buggier on purpose)
│     ├─ public/index.html           # tiny UI so the video has something human-visible
│     └─ scripts/loadgen.ts          # simulates N users with per-variant conversion probabilities
├─ deploy/
│  ├─ docker-compose.yml             # `include:` flagsmith + our observability services
│  ├─ flagsmith/docker-compose.yml   # vendored upstream file, image tag pinned
│  ├─ flagsmith/override.yml         # adds OTEL_* env to flagsmith + task processor
│  ├─ otel-collector/config.yaml
│  ├─ tempo/tempo.yaml
│  ├─ prometheus/prometheus.yml
│  └─ grafana/provisioning/{datasources,dashboards,alerting}/ + dashboards/flagsight.json
├─ scripts/
│  ├─ bootstrap.ts                   # idempotent: admin, org, project, envs, warehouse, API key, flag, metrics, experiment, integrations
│  └─ doctor.ts                      # checks every hop and prints ✅/❌ with fixes
├─ docs/architecture.md (+ diagram PNG for README)
├─ .env.example                      # no secrets; bootstrap writes .env (gitignored)
├─ README.md
└─ LICENSE                           # Apache-2.0
```

---

## 3. Component design, with the tradeoffs

### 3.1 Integration point: wrap the native Flagsmith client

**Choice:** `instrumentFlagsmith(client, opts)` returns an `InstrumentedFlagsmith`. It **delegates** to the real client.

**MVP scope, deliberately narrow:**
- **Instrumented:** `getExperimentFlag(key, identifier)` and `trackExposureEvent(key, {identifier, value})`. Both are moments where the user actually experiences a variant, so they are the right points to attribute.
- **Passed through without attribution:** `trackEvent`, `close`, and `getIdentityFlags`.
- *Why not instrument `getIdentityFlags().getFlag()` now:* It returns an identity-flags object. Instrumenting the later `getFlag()` calls would need a typed wrapper around that object too. It would also attribute flags that were evaluated but never shown. The docs' "evaluate here, show there" pattern ends in `trackExposureEvent` anyway, and we instrument that. Wrapping the identity-flags object is a **P3** item.
- **Docs rule to repeat in the README:** `getExperimentFlag()` **records an exposure immediately**. Call it where the user actually sees the variant, **never** in generic middleware. Flagsight's middleware only opens the scope and never evaluates flags itself.

| Option | Why not |
|---|---|
| **OpenFeature hook** (the standard way) | OpenFeature has no Experimentation API: no `getExperimentFlag`, no exposure semantics, no `trackEvent` with identity joins. We'd lose `inExperiment` and the guardrail loop. OpenFeature OTel hooks **already exist**, so it adds nothing new. A thin OpenFeature hook adapter that reuses `attributes.ts` and `metrics.ts` is on the roadmap at P3 and is not part of the hackathon build. |
| **JS `Proxy`** over the client | It works with no setup, but types get lost, and a Proxy is hard to explain to judges (Rule 07). It also breaks when the SDK adds methods. |
| **Subclass `Flagsmith`** | Ties us to the SDK's constructor and internals, which are fragile across versions. |
| **Monkey-patch through OTel instrumentation (`InstrumentationBase` + require-in-the-middle)** | This is "real" OTel auto-instrumentation and would be impressive, but ESM/CJS patching costs a day on its own. It's a stretch goal if time is left. |
| **Collector-side only** (parse SDK HTTP spans) | The SDK HTTP span to `/identities/` holds every flag, not the one the code actually used. Exposure semantics would be wrong. |

Composition is explicit, typed and easy to explain, and it wraps only what we need.

### 3.2 Per-request attribution: AsyncLocalStorage

The middleware runs `als.run(scope, next)`. The scope holds:
- `serverSpan`: captured at the start of middleware
- `evaluations: Map<flagKey, {variant, inExperiment}>`
- `identity`
- `startTime`
- `finalized: boolean`

- **Why ALS:** Flag calls deep inside services don't need a context argument. Node's own OTel context manager uses ALS too, so the overhead is already paid.
- **Why not explicit `req.flagsight` passing:** It leaks into every function signature and nobody would adopt it.
- **Why not OTel Baggage only:** Baggage is for crossing process boundaries, and it's string-only and size-limited. *Use both:* ALS inside the process, and an option `propagateBaggage: true` that adds `flagsmith.<key>=<variant>` to baggage so downstream services can tag their spans (stretch goal).
- **Edge cases:**
  - Evaluations outside a request, such as cron jobs, still get span events but no request metrics.
  - If the same flag is evaluated twice in one request, keep the first, matching Flagsmith's "first variation seen" exposure rule.

### 3.3 Where the variant goes in telemetry

Three outputs, each for a different job:

1. **Span event `feature_flag.evaluation`** on the active span where the evaluation happened. It uses the semconv attribute *names*: `feature_flag.key`, `feature_flag.result.variant`, `feature_flag.provider.name="flagsmith"`, `feature_flag.context.id=<identity>`, `feature_flag.set.id=<environment>`, and `feature_flag.result.reason` = `split` when in the experiment, otherwise `targeting_match` or `default`.
   - **Be honest about compliance:** Semconv v1.45 defines this as a **log-record Event**, not a span event. The span event is a **practical adaptation**, so the evaluation shows inline in trace views. The README says so.
   - An optional `emitLogEvent: true` also emits the semconv-correct log record through `@opentelemetry/api-logs`. It's off by default, because the demo has no log backend (section 3.8).
   - *Why not only this:* You can't easily group metrics or TraceQL queries by span *events*.
2. **Span attributes on the captured server span** (stored in the ALS scope, not whatever span `getActiveSpan()` returns at evaluation time): `flagsmith.flag.<key>.variant=<variant>`.
   - *Why:* TraceQL can then search `{ span.flagsmith.flag.checkout_flow.variant = "one_click" && duration > 500ms }`.
   - *Why the root span:* That's where `http.route` and the status live.
   - *Tradeoff:* This is a dynamic attribute name, outside semconv. That's acceptable because the namespace is ours and documented.
   - *Why not one `feature_flag.result.variant` attribute:* It breaks when a request evaluates two flags.
3. **Metrics** (section 3.4): this is what actually answers whether variant B is slower.

**Resolving the variant**, in `attributes.ts`:
- If `flag.variant` (the variant key) exists, use it.
- Else, for a plain boolean flag, use `"on"`/`"off"`.
- Else, use a stable short hash of the value. This keeps cardinality bounded and avoids leaking raw values, as semconv note [4] recommends.
- The raw value is **opt-in** with `recordValues: true`.

### 3.4 Per-variant RED metrics, emitted by the SDK

Instruments, created once per meter:
- `flagsmith.variant.request.duration`: histogram in seconds, with explicit buckets `[.005,.01,.025,.05,.075,.1,.15,.2,.25,.3,.35,.4,.45,.5,.6,.75,1,1.5,2.5,5]`. The buckets are dense between 100 and 600 ms, so the injected difference of about 350 ms gives an accurate `histogram_quantile` instead of jumping between 250 and 500 ms. All buckets are configurable.
- `flagsmith.variant.requests`: counter
- `flagsmith.variant.errors`: counter, for 5xx responses or thrown exceptions
- `flagsmith.evaluations`: counter, with attributes `{key, variant, in_experiment}`. It's useful for checking traffic split against what Flagsmith reports.

Attributes are `feature_flag.key`, `feature_flag.result.variant`, `http.route` and `flagsmith.in_experiment`. **Not** identity, path params or the raw value.

| Option | Why it wasn't chosen |
|---|---|
| **OTel Collector `spanmetrics` connector** | Its dimensions are a *fixed list of attribute names* in the collector config. Our attribute name changes per flag, so every flag would need collector config. That's not reusable. |
| **Tempo TraceQL metrics (`quantile_over_time … by(...)`)** | Needs Tempo's `local-blocks` processor and only looks at short windows. It's good for ad-hoc questions, which is why it's in the dashboard as a bonus panel, but it's a poor fit for alert rules. |
| **Prometheus client in the app (`prom-client`)** | A second metrics library alongside OTel. The point of the project is to stay OTel-native and vendor-neutral, so Datadog, Honeycomb and others work by changing the exporter. |

**Cardinality guard:**
- `maxVariantsPerFlag`, default 10. Extra variants are bucketed as `__other__`.
- `maxFlags`, default 50.
- An allow-list option, `flags: ['checkout_flow']`.

Ungoverned label growth is the main way this kind of tool takes down Prometheus. Judges who know observability will look for this.

**Exemplars are a stretch goal (P2), not a blocker.** The OTel JS SDK can attach trace IDs to histogram points, Prometheus needs `--enable-feature=exemplar-storage`, and Grafana links each point to Tempo. Every hop in that chain has to be checked first. **The guaranteed drill-down** is the Tempo search panel filtered by `span.flagsmith.flag.<key>.variant` plus `duration`. That works with exemplars off. Exemplars only add the "click the slow dot" shortcut.

**Two kinds of numbers that complement each other, and the README will say so:**
- **Grafana:** p95 latency and error rate per *request*. This is what operators care about.
- **Flagsmith:** *mean* latency per *identity* and whether each identity hit an error at least once. This is what the Bayesian engine can compare per user.

### 3.5 Guardrails into Flagsmith (the most original part)

At the end of each request, if there's an `identity` and at least one evaluation with `inExperiment`:
- `trackEvent(opts.guardrails.latencyEvent ?? 'guardrail_latency_ms', { identifier, value: durationMs })` → Flagsmith metric `aggregation: mean, direction: down`
- On error: `trackEvent('guardrail_error', { identifier })` → Flagsmith metric `aggregation: occurrence, direction: down`
- `guardrails.sampleRate`, default 1.0 for the demo and 0.1 in the docs for production, because events double traffic to the warehouse.

**Tradeoffs:**
- *Why push data into Flagsmith when it's already in Prometheus?* Prometheus can't attribute results **per identity** or run Bayesian comparisons. Flagsmith joins events to exposures per identity and computes credible intervals and win probability. So "variant B converts 12% better *and* there's a 97% chance its latency is worse" appears **on one experiment page**. That's a direct "core use of Flagsmith" point for judging.
- *Why mean latency and not p95:* Flagsmith metrics only offer occurrence, count, sum and mean. Mean per identity is a reasonable guardrail. Tail latency stays in Grafana. The README will say this openly.
- *Risks:*
  - Events are delivered at least once, so mean can be slightly inflated by duplicates (create-metrics note). That's acceptable for a guardrail.
  - Guardrail events must use the **same identifier** as exposures. The middleware takes the identity from the scope, so it's guaranteed.
  - Events count only after exposure. We emit at request end, after the flag was evaluated, so ordering is fine.

### 3.6 Express middleware

`app.use(flagsightMiddleware({ flagsmith, identify: req => req.header('x-user-id') }))`
- **Records each request exactly once.** It listens to `res.on('finish')` and `res.on('close')`, but both call `finalize(outcome)`. That function returns early when `scope.finalized` is already true and sets it to true otherwise. `close` also fires after a normal `finish`, so without this guard every request would be counted twice. Outcome:
  - `finish` → `ok`, or `error` when the status is 5xx or an exception was captured
  - `close` before `finish` (`!res.writableFinished`) → `aborted`
  - Aborted requests go into `flagsmith.variant.requests{outcome="aborted"}`. They're left out of the latency histogram and **no guardrail event is sent**, because client disconnects aren't the variant's fault.
- Thrown errors are caught by an exported error handler, which marks `scope.error = true`.
- A unit test covers this: a request that finishes and then closes produces exactly one histogram point.
- It reads `http.route` from `req.route?.path` at finish time, because Express fills it in late.
- **Why Express only for the MVP:** It's the most common choice, and Fastify/Koa adapters are about 20 lines each later. The core (`context.ts` plus `recordRequest()`) doesn't depend on any framework, so the adapters stay thin.
- **Why not rely on `@opentelemetry/instrumentation-http` alone:** It creates spans but doesn't know about flags. We *add to* its server span, found through `trace.getActiveSpan()`, instead of creating a second one.

### 3.7 Demo app: "checkout" with a deliberate tradeoff

- Flag **`checkout_flow`**, multivariate:
  - `control`: the classic 2-step checkout
  - `one_click`: a 1-click checkout
- The demo is set up so `one_click` **converts better** (loadgen: 9% vs 6%) but has an **N+1 "fraud check" call** (about +350 ms at p95) and **about 3% 500 errors** under load.
- The story: Experimentation alone says to ship `one_click`. Flagsight says it wins on conversion but hurts latency and errors, so fix it before rolling out. That's a realistic, explainable decision for the video, and it shows the tool is needed.
- **Why a synthetic regression and not real code:** In 4 days, an honest, labelled simulation is better than a fragile real workload. The README will say plainly that it's simulated.
- `loadgen.ts`:
  - **1,000 users** (about 500 per variant) with distinct IDs, using Node `fetch` and a concurrency limit. *Why not 500:* With about 250 per variant at 6% vs 9%, that's about 15 vs 22 conversions. That gives roughly a 90% win probability, not a dependable 95%, and the result could stay on "Collecting data" (the threshold is 50 identities and 5 conversions per variant). With 1,000 users the 95% recommendation banner becomes likely but **is not promised**. The video script uses whatever number comes out, and a `--users` flag lets you run more.
  - Each user does browse → checkout. Conversion probability depends on the variant returned in the response header `x-variant`.
  - It sends `trackEvent('purchase')` from the **server** in `/api/checkout`, so all events share one SDK and identity source.
  - *Why not k6:* k6 can't easily model per-user state, it's another tool to install on Windows, and a Node script reuses the workspace.

### 3.8 Infrastructure (docker compose)

- **Flagsmith:** a **vendored snapshot** of the upstream `docker-compose.yml`, brought in through Compose `include:` with `override.yml`.
  - **The only change** to the snapshot is replacing `docker.flagsmith.com/flagsmith/flagsmith:latest` with a pinned tag in 3 places. The tag is chosen on Day 1 and must include Experimentation. A comment block at the top gives the upstream commit SHA and lists this one change.
  - *Why not unchanged with `latest`:* "Unchanged" and "pinned" contradict each other, because upstream uses `latest`. Reproducibility for judges in December matters more.
  - *Why still `include:` instead of merging into one file:* Our files stay separate from Flagsmith's, so updating means replacing one file.
  - `override.yml` adds `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318`, `OTEL_SERVICE_NAME` and `OTEL_TRACING_EXCLUDED_URL_PATHS=health/liveness,health/readiness` to both the API and the task processor.
- **Collector:** `otel/opentelemetry-collector-contrib`, pinned, with host ports 4317 and 4318.
  - Processors are `memory_limiter` and `batch`.
  - **Traces** go to Tempo through `otlp`.
  - **Metrics** go to Prometheus through `otlphttp` at `http://prometheus:9090/api/v1/otlp`.
  - **Logs:** Flagsmith also exports structured logs over OTLP once the endpoint is set. A **logs pipeline is declared** so the Collector accepts them without errors, and it exports to `debug` at `verbosity: basic`, which means they're dropped after a summary line. *Why not Loki now:* It adds memory and a datasource but none of the three must-have deliverables. Loki is P3, and the README states that logs are accepted but not stored.
  - *Why a Collector instead of the app exporting straight to Tempo/Prometheus:* One endpoint for the app and for Flagsmith, a place to add sampling or redaction, and it's how real deployments work.
- **Tempo** (single binary, local storage) and **Prometheus 3.x** with `--web.enable-otlp-receiver` and `--enable-feature=exemplar-storage`.
  - *Why Prometheus's OTLP receiver instead of the collector's `prometheusremotewrite`:* It's native in Prometheus 3, needs less config, and handles names and units consistently.
- **Grafana**, pinned, with provisioned datasources (Prometheus with exemplar → Tempo link, and Tempo), the dashboard, the alert rule and the contact point.
- *Why not `grafana/otel-lgtm` (all-in-one image):* It's great for a quick start, but it's a dev-only image and harder to provision dashboards and alerts into. Users also can't swap one piece, such as Tempo for Jaeger. **It's the fallback** if Docker memory on Windows is tight. Section 6 has details.
- *Why not Jaeger:* No metrics or exemplar story, and Grafana + Tempo + Prometheus is the default for most teams.
- **Memory budget:**
  - Flagsmith stack: about 1.5–2 GB
  - Collector, Tempo, Prometheus and Grafana: about 0.8 GB
  - **Docker Desktop on Windows needs about 6 GB set** in WSL2 `.wslconfig`. Check on Day 1, hour 1.
- The demo app runs **on the host** (`npm run dev`), with a container image option. *Why host:* fast reloads while building. The README gives both ways to run it.

### 3.9 Grafana dashboard: "Flagsight: variant health"

Rows:
1. **Experiment overview:** request rate per variant, traffic split check (actual share vs. configured 50/50), and in-experiment evaluations.
2. **Latency:** `histogram_quantile(0.95, sum by (le, feature_flag_result_variant) (rate(flagsmith_variant_request_duration_seconds_bucket{feature_flag_key="$flag"}[5m])))`, with exemplars on.
3. **Errors:** error ratio per variant, plus a "variant vs control" ratio stat.
4. **Traces:** Tempo search panel filtered on `span.flagsmith.flag.$flag.variant`.
5. **Annotations:** the Grafana annotation query with tag `flagsmith`, from the built-in integration.

Template variables are `$flag`, with values from `label_values(feature_flag_key)`, and `$variant`. That way the dashboard works for **any** flag without editing, which matters for reuse.

*Stretch:* an Infinity datasource panel that calls Flagsmith's `GET .../experiments/<id>/results/` and shows win probability next to the guardrails.

### 3.10 Alerting: Feature Health, mark unhealthy only

- Grafana alert rule:
  - `p95(variant) / p95(control) > 1.5` **or** `errors(variant)/requests(variant) > 2%`
  - for 2 minutes, with at least 50 requests per minute to avoid noise on low traffic
  - Labels: `flagsmith_feature=checkout_flow` and `flagsmith_environment=Development`
- The contact point is a webhook to the Feature Health provider URL that bootstrap creates or that the user pastes in. "Disable resolved message" stays **unchecked**, so the flag goes back to healthy when the alert resolves.
- *Why not an automatic kill switch* (your choice): While an experiment runs, the flag is **locked**, so an automatic change would conflict with the experiment and break its statistical validity. A person should decide. Release Pipelines can act on Feature Health later if a team wants that.
- *Why alert in Grafana instead of a custom watcher:* Feature Health already has a Grafana provider, so we write configuration, not code. Less code means fewer bugs in a 4-day build.

### 3.11 Bootstrap and doctor scripts

**Scope change:** Bootstrap automates only the **documented** endpoints, steps 1–9. Steps 10–11 (the Grafana integration and Feature Health provider) are **manual by default**. The README walks through them with screenshots and the exact labels `flagsmith_feature` and `flagsmith_environment`. They're automated only if the APIs are confirmed and time allows. Uncertain beta APIs must not be on the critical path.

`npm run bootstrap` (TypeScript using `fetch` and `tsx`):
1. Wait for `/health/liveness/`.
2. Check `/version/`, including `experimentation_enabled` and `has_users`.
3. Create the admin user, or log in with `.env` credentials.
4. Create the org, project, and Development and Production environments, reusing any that exist.
5. Create the warehouse connection for each environment.
6. Create a master API key and write `.env` plus `deploy/flagsmith.env`. Both are gitignored, with mode 600 where the OS supports it. **The key is never printed.**
7. Create flag `checkout_flow`, with value `control`, enabled, and variant `one_click` with **key** `one_click` and weight 0.
8. Create metrics: `purchase` (occurrence, up), `guardrail_latency_ms` (mean, down) and `guardrail_error` (occurrence, down).
9. Create the experiment: 100% rollout, 50/50, the primary metric plus the 2 guardrails, then start it.
10. Configure the Grafana integration (URL `http://grafana:3000` on the compose network, plus a service account token that Grafana makes at provisioning time or through its API).
11. Create the Feature Health provider and patch Grafana's contact point URL.
12. Print a summary with links.

- **Idempotent:** Every step checks for an existing object first, so you can run it again safely. That matters for judges who run it twice.
- *Why REST with `fetch` and not the CLI:* The Flagsmith CLI v2 installs differently on each OS (on Windows: `irm … install.ps1 | iex`). A judge on any OS needs only Node. The README **also** documents the official coding-agent prompt route (`set-up-with-a-coding-agent`) and CLI equivalents, so we show that path too.
- *Why not the Flagsmith MCP server:* The official setup prompt says it **can't start experiments**.
- **Unconfirmed REST paths** to check on Day 1 against the instance's OpenAPI at `http://localhost:8000/api/v1/docs/`: Grafana integration creation, Feature Health provider creation, and feature/variant creation. The fallback for each is a clearly written manual step in the README with screenshots.

`npm run doctor` checks each hop and prints ✅/❌ with how to fix it:
- Docker memory
- Ports 8000, 8001, 3000, 4318 and 9090
- Flagsmith health
- Warehouse connected
- The flag's variants have keys
- SDK version ≥ 9.1.0
- `eventsApiUrl` is not Cloud
- The Collector receives data
- Prometheus has `flagsmith_variant_*`
- Tempo has traces with flag attributes
- The Grafana annotation datasource is configured

It covers the docs' top failure causes: missing variant key, no identity, Cloud events URL, and unflushed events. It saves judges time and shows "easy to reuse".

### 3.12 Package API (public surface)

```ts
const flagsmith = instrumentFlagsmith(new Flagsmith({ environmentKey, enableEvents: true,
  apiUrl: 'http://localhost:8000/api/v1/', eventProcessorConfig: { eventsApiUrl: 'http://localhost:8000/api/' } }), {
  serviceFlags?: string[],          // allow-list; default: all
  recordValues?: false,
  maxVariantsPerFlag?: 10,
  guardrails?: { enabled: true, sampleRate: 1, latencyEvent: 'guardrail_latency_ms', errorEvent: 'guardrail_error' },
  propagateBaggage?: false,
});
app.use(flagsightMiddleware({ flagsmith, identify: (req) => req.header('x-user-id') ?? undefined }));
process.on('SIGTERM', async () => { await flagsmith.close(); await otelSdk.shutdown(); });
```

- **Dependencies:** `@opentelemetry/api` as a **peerDependency**, so there's one API instance (a classic OTel gotcha). `@flagsmith/nodejs` is a peer dependency `>=9.1.0`. Zero runtime dependencies otherwise.
- **Build:** `tsup` producing ESM + CJS + `.d.ts`. *Why dual format:* Many Express apps still use CJS. *Why tsup over raw tsc:* dual output with one config.
- *Why not publish to npm during the hackathon:* It's optional. Workspace linking is enough for the demo. Publish at the end if there's time. A `npm pack` tarball also works for reuse.

### 3.13 Testing strategy

- **Unit tests** (vitest):
  - Variant resolution
  - Cardinality guard
  - ALS isolation across concurrent requests, tested with interleaved async handlers
  - First-seen variant wins
  - Guardrail sampling
  - Events use the same identifier
  - Uses a fake Flagsmith client, plus `InMemorySpanExporter` and `InMemoryMetricExporter`.
- **Integration test:** `supertest` against a tiny Express app with a stubbed client. Checks span attributes and metric points.
- **End-to-end** is the `doctor` script plus the loadgen run (section 7).
- *Why vitest over jest:* native TS/ESM, fast, no Babel config.
- *Why not test against the live Flagsmith in CI:* A Flagsmith stack is too heavy for GitHub Actions in a hackathon. CI runs lint, typecheck and unit tests only.

---

## 3.14 Priorities (this decides every scope question)

| Priority | Item | Decision |
|---|---|---|
| P0 | Self-hosted Flagsmith with a running experiment and exposures | Must work |
| P0 | SDK wrapper with ALS: captured server span, finalize-once | Must work |
| P0 | OTel metrics labelled by variant: rate, errors, latency | Must work |
| P0 | Grafana dashboard and Tempo traces, with drill-down through search | Must work |
| P1 | Guardrail events into Flagsmith, with guardrail metrics on the experiment | Main differentiator |
| P1 | Feature Health from a Grafana alert (manual setup) | Target |
| P1 | Checkout demo app and loadgen (1,000 users) | Must work |
| P2 | Bootstrap for the documented endpoints only | Simplified |
| P2 | Doctor script with basic checks | Simplified |
| P3 | Exemplars from metrics to traces | **Dropped: OTel JS SDK has no exemplar support yet, see section 10.5** |
| P2 | Semconv log-record event (`emitLogEvent`) | Stretch |
| P1 | Guardrail results panel (Flagsmith results API → Grafana) and `flagsight report` CLI | **Added: Flagsmith UI shows only the primary metric, see section 12.2** |
| P3 | OpenFeature adapter, Fastify adapter, OTel auto-instrumentation, baggage demo, Loki, wrapping `getIdentityFlags` | **Dropped** |

## 4. Four-day schedule (solo, IST)

Day goals:
- **Day 1:** prove the experiment and exposures work
- **Day 2:** prove latency per variant shows up in Grafana
- **Day 3:** close the loop with Flagsmith
- **Day 4:** protected for docs, a clean-room test and the video

The details below follow those goals. Bootstrap work on Day 1 is limited to what the experiment needs.

**Day 1: Thu Nov 26, from 08:00. Foundations, risks first**
- **First:** `git init`, the skeleton workspace, and the compose stack running on this Windows machine (Docker memory check).
- Run the local setup flow and check all Section 1 assumptions against the live instance's OpenAPI docs: experiment endpoints, variant key field, Feature Health and Grafana integration APIs, and the `flag.variant`/`experiment` field names in SDK 9.1.
- Write the bootstrap steps 1–9.
- Demo app with the plain SDK and the experiment working end to end: exposures show up in the Flagsmith UI.
- **Exit criteria:** The experiment shows exposures for both variants from loadgen.

**Day 2: Fri Nov 27. The package**
- `context.ts`, `attributes.ts`, `instrument.ts`, `metrics.ts`, `express.ts`, and unit tests.
- Collector, Tempo and Prometheus wired up, with Flagsmith server OTel turned on.
- **Exit criteria:** The p95 per variant query works in Prometheus, and one trace runs from the demo app into Flagsmith's spans.

**Day 3: Sat Nov 28. Closing the loop**
- Guardrail events and the Flagsmith guardrail metrics showing results.
- Grafana dashboard JSON with exemplars.
- Built-in Grafana integration annotations.
- Alert rule → Feature Health marks the flag unhealthy.
- `doctor.ts`.
- **Exit criteria:** The full demo story works from `docker compose up` + `npm run bootstrap` + `npm run loadgen` on a **clean** run after `docker compose down -v`.

**Day 4: Sun Nov 29, deadline 20:00**
- Until about 12:00: README (quickstart, architecture diagram, how Flagsmith is used, tradeoffs, limitations), `docs/architecture.md` and polish. Optional `npm publish`.
- 12:00–16:00: record the **demo video (3–4 minutes)**, edit it and upload it.
- By 17:00: make the repo public and submit. Leave 3 hours of buffer before the deadline.

**Stretch goals, only if a day ends early:** the P2 items in section 3.14, in order (exemplars, then `emitLogEvent`). P3 items are out of scope for the hackathon and go in the README's roadmap.

---

## 5. Demo video script (3–4 minutes)

1. **Problem and answer in the first 30 seconds (0:00–0:30):** Show the result straight away: one-click raises conversion, but in Grafana its p95 is much higher, and the Flagsmith experiment page shows the latency guardrail getting worse. "Flagsight caught it and reported it back to Flagsmith." Then explain how.
2. **Setup (0:30–1:00):** `docker compose up`, `npm run bootstrap`, and the Flagsmith UI showing the self-hosted experiment.
3. **Traffic (1:00–1:45):** Run loadgen. In Grafana, p95 and error rate split by variant, with `one_click` clearly worse. Open a slow `one_click` trace from the Tempo search panel (or from an exemplar, if that stretch goal is done), which shows the N+1 fraud-check spans **and Flagsmith's own server spans** in the same trace.
4. **Flagsmith judges guardrails (1:45–2:30):** The experiment page shows `purchase` with a high chance (state the real number) that `one_click` wins, **and** `guardrail_latency_ms` and `guardrail_error` with a high chance it's worse.
5. **Closing the loop (2:30–3:15):** The Grafana alert fires and the flag is marked **Unhealthy** in Flagsmith. A person ends the experiment and switches the flag. The Grafana annotation appears and the lines recover.
6. **Reuse (3:15–3:45):** Show the 3 lines of code to add it to any Express app, and `npm run doctor`.

---

## 6. Risks and fallbacks

| Risk | Likelihood | Fallback |
|---|---|---|
| Experimentation is **beta**, so API or field names differ from the docs | Medium | Check everything on Day 1 against the instance's OpenAPI. Keep all API paths in one `flagsmithApi.ts` module. |
| **Feature Health** is beta and gated or missing on open-source self-hosted | Medium | Use its **Webhook** provider, or fall back to Grafana alert → small relay → Flagsmith annotation/tag. Say so honestly in the README. |
| The built-in Grafana integration isn't available on OSS, or needs a URL Flagsmith can reach | Low–Medium | Same compose network (`http://grafana:3000`). Otherwise, use a 40-line relay from environment flag-change webhooks to the Grafana annotations API. |
| Docker memory on Windows / WSL2 | Medium | Set `.wslconfig` to `memory=6GB`. Fall back to `grafana/otel-lgtm` (one container) through a `compose.lite.yml` profile. |
| Remote evaluation latency adds a Flagsmith API call to every request | Certain (by design) | Show it as a span in the trace. Document that experiments need remote evaluation today. Ordinary flags can use local evaluation. |
| Lost events on exit | Medium | `close()` on SIGINT/SIGTERM in the demo. `doctor` warns about it. |
| Prometheus label naming (dots → underscores, unit suffixes) | Low | Check the exact series names on Day 2, then write the dashboard JSON. |
| Running out of time | Medium | Day 3's exit criteria is the minimum. The video and README time on Day 4 is protected, and stretch goals are cut first. |

---

## 7. Verification (end to end)

1. `docker compose -f deploy/docker-compose.yml up -d`. All services are healthy, and `migrate-db` exits with code 0.
2. `npm run bootstrap`. It finishes with ✅. Running it **again** makes no duplicate objects.
3. `npm test`. Unit and integration tests pass, including the ALS concurrency test.
4. `npm run dev -w examples/checkout-demo` (with `.env` pointing at `localhost:4318` and `localhost:8000`) and `npm run loadgen -- --users 1000`.
5. **Flagsmith UI** (`localhost:8000` → Experiments): exposures for both variants, about 50/50, and no sample ratio mismatch warning. After the 5-minute refresh, `purchase`, `guardrail_latency_ms` and `guardrail_error` all show results.
6. **Prometheus** (`localhost:9090`): `flagsmith_variant_request_duration_seconds_bucket` exists with `feature_flag_result_variant` in {control, one_click}.
7. **Grafana** (`localhost:3000` → Flagsight dashboard): `one_click` p95 is about 350 ms higher. The Tempo search panel finds `one_click` traces. One shows the `feature_flag.evaluation` span event on the span where the evaluation happened, `flagsmith.flag.checkout_flow.variant` on the **root server span**, and Flagsmith API server spans in the same trace.
7a. **No double counting:** the total of `flagsmith_variant_requests_total` equals the number of requests loadgen sent, within the aborted count.
8. Within about 2–3 minutes the alert fires, and Flagsmith shows `checkout_flow` as **Unhealthy**.
9. Toggle or end the experiment in Flagsmith. A Grafana annotation tagged `flagsmith` appears.
10. `npm run doctor` shows all ✅.
11. **Clean-room check:** `docker compose down -v`, a fresh clone, and the README quickstart, timed under 10 minutes.

---

## 8. How this maps to the judging scorecard

- **Use of Flagsmith:**
  - Self-hosted open-source Flagsmith
  - A multivariate flag, a running experiment, and the Bayesian engine judging **three** metrics
  - Feature Health
  - The built-in Grafana integration
  - Flagsmith's own OTel tracing
  - Flagsmith is involved at every layer.
- **Impact:** It answers a real question every team running experiments has: did the winner slow things down? It's vendor-neutral through OTel and is 3 lines to add.
- **Creativity:** Guardrails measured in OTel and fed back into Flagsmith's experiment statistics, plus a single trace from app to Flagsmith to SQL. I haven't found anything else that does this.
- **Demo:** One clear story with a real decision at the end.
- **Track 3 "easy to reuse":** a library with peer dependencies, a one-command compose stack, an idempotent bootstrap, a doctor script, a dashboard driven by template variables, and an Apache-2.0 license.

## 9. Before Nov 26 (allowed by Rule 04: research and notes only)

- Register on WeMakeDevs and star Flagsmith on GitHub for the AirPods draw.
- Watch the Nov 23 webinar and ask, in this order:
  1. Is Feature Health fully supported in self-hosted open-source Flagsmith, including its Grafana provider?
  2. Can the Feature Health provider and the Grafana integration be managed through supported public REST APIs?
  3. Does self-hosted experimentation using the Flagsmith PostgreSQL database cover the whole guardrail workflow (mean and occurrence metrics, results) with no extra services?
  4. Are the Node SDK's experiment methods and event payloads stable enough for a reusable third-party wrapper?
  5. Is incoming `traceparent` propagation supported on both the API and the task processor?
- Set the Docker Desktop WSL2 memory to 6 GB and pre-pull images with `docker pull`. Pulling images isn't project code.
- Make sure Node 22 LTS and Git are installed.

---

## 10. Verification log (checked online, Nov 23 2026)

Each item below was checked against **source code or official docs**. Where it conflicts with earlier sections, **this section takes precedence**.

### 10.1 Node SDK (`@flagsmith/nodejs`, source on `main`, version 9.4.0)
- ✅ Package is ESM and CJS (`exports.import` / `exports.require`). Use `^9.4.0`.
- ✅ `getExperimentFlag(featureName, identifier, traits?)` → `Promise<Flag | DefaultFlag>`. It records an exposure **only if** the flag exists, is **enabled**, `flag.experiment?.inExperiment` is true, **and** `flag.variant !== undefined`. The exposure value is `flag.variant`, with `metadata.experiment_id`.
- ✅ `Flag` fields: `variant?: string`, `experiment?: { id, name, inExperiment }`, and `reason?: string` (for example `"SPLIT; weight=50"`, `"TARGETING_MATCH; segment=…"`, `"DEFAULT"`). Map `reason` to semconv `feature_flag.result.reason` by taking the part before `;` in lower case.
- ⚠️ **Correction:** *Identities outside the experiment's rollout are still put into a variant* (SDK source comment). **Attribute by variant only when `experiment.inExperiment` is true.** Otherwise label the variant `__not_enrolled__`, or skip metrics for that flag. If we don't, non-enrolled traffic gets mixed into variant numbers.
- ✅ `trackEvent(event, { identifier?, value?, traits?, metadata? })`. Event names starting with `$` are **reserved** and throw an error. Our names (`guardrail_latency_ms`, `guardrail_error`) are fine.
- ✅ `trackExposureEvent(featureName, { identifier, value?, … })`. Without an identifier it logs a warning and does nothing.
- ✅ `flushEvents()` and `close(timeoutMs?)` both exist.
- ✅ `getExperimentFlag` calls the **inner** client's `trackExposureEvent`, so wrapping both methods in our delegate **cannot double-count** exposures.
- ⚠️ **New risk:** The event buffer defaults to **1000 events and drops the oldest when full**, with a flush every **10 s**. Exposure, purchase and guardrail events at loadgen speed can fill it. **Demo setting:** `eventProcessorConfig: { maxBuffer: 10000, flushInterval: 2000 }`. The README must document this and `doctor` must warn about it.
- ℹ️ The SDK fetches flags over HTTP with Node `fetch` (undici). To pass `traceparent` to Flagsmith, the app needs `@opentelemetry/instrumentation-undici`, which is included in `@opentelemetry/auto-instrumentations-node`.

### 10.2 Feature Health and the Grafana integration in open-source Flagsmith
- ✅ Both live in the **core open-source code**, not the enterprise code: `api/features/feature_health/` and `api/integrations/grafana/`.
- ✅ **REST APIs exist**, so the bootstrap **can automate them**. Keep the manual README steps as a fallback.
  - Create a Feature Health provider: `POST /api/v1/projects/<project_id>/feature-health/providers/` with `{"name": "Grafana"}` (choices: `Grafana` or `Webhook`). The response includes `webhook_url`.
  - List events: `GET /api/v1/projects/<project_id>/feature-health/events/`. Dismiss one: `POST …/events/<id>/dismiss/`.
  - Webhook receiver: `/api/v1/feature-health/<path>`, with `AllowAny`, so it needs no auth header.
  - Grafana annotations: `POST /api/v1/projects/<project_id>/integrations/grafana/` with `{"base_url": "http://grafana:3000", "api_key": "<grafana service-account token>"}`. Flagsmith posts to `<base_url>/api/annotations` with `Authorization: Bearer <token>`. Bootstrap creates the token through Grafana's API: `POST /api/serviceaccounts`, then `POST /api/serviceaccounts/<id>/tokens`, using Grafana admin basic auth from `.env`.
- ✅ The Grafana provider reads alert **labels** `flagsmith_feature` (required) and `flagsmith_environment` (optional; this is the **environment name**, such as `Development`, not the key). Status `firing` marks the flag UNHEALTHY. Any other status marks it HEALTHY. The alert annotations `description`, `summary` and `runbook_url`, plus the dashboard and panel URLs, appear as the reason in Flagsmith.
- ⚠️ `webhook_url` is built from the **Host of the request that created the provider**. If bootstrap creates it through `localhost:8000`, the URL is `http://localhost:8000/...`, which **Grafana inside Docker can't reach**. Bootstrap rewrites the host to `http://flagsmith:8000` before writing it into Grafana's contact point. (This was already noted in §2.1a and is now confirmed.)
- ❓ **Not yet verified:** whether the dashboard **UI** hides Feature Health behind an internal flag on open-source installs. The API works either way. **Check this on Day 1, hour 1.** Fallback for the video: show `GET …/feature-health/events/` together with the Grafana alert.

### 10.3 Experimentation REST (source: `api/experimentation/`)
- ✅ The routes in §1 are confirmed:
  - `…/environments/<key>/warehouse-connections/`
  - `…/experiment-metrics/`
  - `…/experiments/` with nested `…/experiments/<id>/metrics/`
  - `start/`, `results/refresh/` and `results/`
- ✅ Metric `aggregation` values: `occurrence`, `count`, `sum`, `mean`. `direction` values: `up`, `down`, `informational`. `definition` must be `{"version": 1, "event": "<name>"}`.
- ✅ **Improvement:** `expected_direction` on an experiment metric can be `increase`, `decrease`, **`not_increase`** or `not_decrease`. **Use `not_increase` for both guardrails.** It's the exact meaning of a guardrail ("must not get worse") and shows Flagsmith working as intended, not being bent to fit.
- ✅ How **mean** works (from `results_query.py`): for each identity, it averages `value` over that identity's events of that name **after** its first exposure (`m.timestamp >= first_exposure`). Then it computes sum and sum of squares across identities in each variant. Our latency event is sent at request finish, after the exposure, so it's counted. Only enrolled identities count, so the `inExperiment` check above matters.
- ✅ Limits: event name ≤ 256 characters, value ≤ 128 KiB, metadata ≤ 8 KiB, batch ≤ 2 MiB, events must be within 10 days in the past and 24 hours in the future, and at most **1** audience segment.
- ✅ Variants: the `key` can **only** be set through `POST /api/v1/projects/<project_id>/features/<feature_id>/mv-options/`. It's read-only when nested in feature creation. The key `control` is **reserved**. Bootstrap must create the flag first and then each option through `mv-options`.

### 10.4 Images and Flagsmith server OTel
- ✅ Docker tags are `flagsmith/flagsmith:<major.minor.patch>`, for example `2.294.0` (released Nov 20, 2026). There are also `2.294` and `latest` tags. **Pin to the newest x.y.z on the morning of Nov 26** and write it in the snapshot header comment.
- ✅ OTel export arrived in **v2.227.0** for the API and **v2.228.0** for the task processor. Structlog OTel events arrived in v2.229.0. Any pin ≥ 2.229 supports everything in §3.8.
- ✅ Compose `include:` with `path: [base, override]` merges an override into an included file. It needs **Docker Compose ≥ 2.20**, and `doctor` checks for it.
- ⚠️ The upstream file sets a fixed `container_name: flagsmith_postgres`. If another Flagsmith is already running, this name clashes. `doctor` checks for it.

### 10.5 Observability stack
- ✅ The Prometheus OTLP receiver is enabled with `--web.enable-otlp-receiver`. Its path is `/api/v1/otlp/v1/metrics`, so the collector's `otlphttp` endpoint is `http://prometheus:9090/api/v1/otlp`.
- ✅ The default translation is `UnderscoreEscapingWithSuffixes`. Expected names are `flagsmith_variant_request_duration_seconds_bucket`, `flagsmith_variant_requests_total` and `flagsmith_variant_errors_total`, with label `feature_flag_result_variant`. Set the OTel instrument **unit to `s`** so `_seconds` is added.
- ❌ **Exemplars from Node are not possible today.** The OTel JS SDK has **no exemplar support**: issue open-telemetry/opentelemetry-js#5147 and PRs #6483 and #6830 are still **open** as of Nov 20, 2026. Exemplars move to **P3 / dropped**. The drill-down is the **Tempo search panel**: TraceQL `{ span.flagsmith.flag.checkout_flow.variant = "one_click" } | select(duration)`, plus a "slowest traces per variant" table. Remove `exemplar-storage` from the Prometheus flags.

### 10.6 Finding the server span more reliably (refines §2.2 and §3.2)
- With `@opentelemetry/instrumentation-express` turned on, `trace.getActiveSpan()` inside a middleware might return an Express **middleware/router span** rather than the HTTP server span.
- **Fix:** Give `@opentelemetry/instrumentation-http` a `requestHook: (span, req) => { req[FLAGSIGHT_SERVER_SPAN] = span }` (exported as `flagsightHttpRequestHook`). The Flagsight middleware reads the span from `req` and stores it in the ALS scope. It uses `getActiveSpan()` only as a fallback, with a one-time debug warning.
- This doesn't depend on how middleware spans are ordered, and it's one line in `otel.ts`.

### 10.7 Still open (check on Day 1, hour 1, or ask in tonight's webinar)
1. Is Feature Health visible in the open-source dashboard UI? (The API is confirmed.)
2. Do the experiment results show **all** attached metrics, guardrails included, with chance-to-be-best? Or does the page focus on one primary metric?
3. Does the Flagsmith server honour incoming `traceparent` on the **SDK endpoint** `/api/v1/identities/`? It's documented for HTTP generally, so confirm it with a real trace.
4. What's the Docker memory headroom on this Windows/WSL2 machine with the full stack running?

---

## 11. Findings from the hackathon resources page (crawled Nov 23 2026)

Sources: every link on wemakedevs.org/hackathons/flagsmith/resources, plus the WeMakeDevs and Flagsmith blog posts they link to. Where this conflicts with earlier sections, **this section takes precedence**.

### 11.1 Answers to open questions from §10.7
- ✅ **Q2 answered: guardrails are a built-in Flagsmith concept.** The Statistics Glossary defines a *guardrail metric* as one you "keep an eye on so the change doesn't make it worse". It also says a metric's expected direction (`up`, `down`, `not-increase`, `not-decrease`) "**sorts metrics into goals and guardrails**". The results scorecard reports lift, credible interval and chance to beat control **for each metric**. So `not_increase` (§10.3) makes Flagsmith itself show our latency and error metrics as guardrails. The pitch changes from "we fit guardrails into Flagsmith" to "**we feed Flagsmith's own guardrail feature with operational data it couldn't collect before**".
- Verdict thresholds: **winning** means over 95% chance to beat control, and **losing** means under 5%. For a guardrail, the outcome we want to show is *one_click losing on latency*.

### 11.2 New risk: the "collecting data" minimum also applies to guardrails
- Each arm needs **at least 50 identities**, and for occurrence metrics **at least 5 conversions per arm**, before results are shown. `guardrail_error` is an occurrence metric. If **control has 0% errors**, its arm never reaches 5 and the guardrail stays on "collecting data" for the whole demo.
- **Fix (demo design):**
  - Control gets a realistic **baseline error rate of about 1% per request**.
  - Each loadgen user makes about **3 requests** (browse, then cart, then checkout). That gives about 3% of control identities at least one error, or about 15 of 500, which is over 5.
  - `one_click` stays at about 3% per request, so about 9% of its identities.
- The README must say the baseline errors are simulated on purpose.
- SRM (sample ratio mismatch) is only checked once there are **at least 100 identities**. With 1,000 users this is fine.

### 11.3 Experiment lifecycle facts that affect rehearsals
- **A flag can only be in one active experiment at a time.** **An ended experiment can't be restarted**, so you have to create a new one. Every demo rehearsal therefore uses up an experiment.
  - Bootstrap gets a `--new-experiment` flag. It ends any running experiment on `checkout_flow` and creates `checkout_flow v<N>`. The demo always records against a fresh experiment.
- **Rollout:** identities outside the rollout keep the flag's normal behaviour and **aren't counted**. Bucketing is deterministic on the identity key. Keep the demo rollout at **100%**, so non-enrolled traffic (§10.1) only shows up when someone deliberately sets a lower rollout.
- While running, the **flag and variations are locked**, but the rollout percentage can be changed. This confirms the "human decides, no automatic kill switch" choice.

### 11.4 Advice from the organisers' blogs ("How to Win Toggle Wars", "Project Ideas", "Run a Real A/B Test")
- **The "delete Flagsmith" test:** If removing Flagsmith leaves the project working the same, it scores nothing on use of Flagsmith. Flagsight passes easily, because without Flagsmith there are no variants, exposures, guardrail statistics or Feature Health. **Say this in the video.**
- **The demo video is 25% of the score, and 2–3 minutes is plenty.** Spend about 15 seconds on the problem and most of the time on the thing working. Record it **on Saturday, not Sunday**.
  - **Schedule change (replaces §4 and §5):** Video target **3:00 maximum**. Record it on **Sat Nov 28 evening**. Sunday is buffer for README polish, a clean-room test and submitting by about 2 PM IST.
- **Track 3 scoring** values "a README somebody can follow, sane defaults and a working example" more than extra features. List every environment variable, give a real run command, and say what you should see when it works. This confirms the P2 priority for bootstrap and doctor and the protected time for the README.
- **Honest reading of results:** Show the credible interval, not just the win probability, and say clearly when it crosses zero. Their example: 502 visitors gave 84% and an interval of −14% to +44%, which counts as *not* a win. Our video must read the interval aloud and say that the traffic is **synthetic**, as the WeMakeDevs walkthrough does.
- **Guardrails are recommended:** "track one metric you do not expect to move, as a guardrail". Our core idea matches what the organisers already value.
- **Four wiring mistakes to guard against** (add each to `doctor` or the loadgen self-check):
  1. **Unstable identifier.** Loadgen keeps one ID per simulated user for all of that user's requests. `doctor` sends two requests with the same ID and checks the variant is the same both times.
  2. **Exposures on only one side.** `doctor` reads the experiment's exposures and warns if a variant has 0.
  3. **Exposures rising but no conversions.** Check that `purchase` uses the same identifier.
  4. **A boolean flag converted to multivariate late.** Bootstrap always creates the flag as multivariate.
- **Run an A/A test first:** Run identical variants for a while to see what noise looks like. The organisers recommend this before Nov 26. **Before the hackathon:** run Flagsmith's own docker-compose and its local-setup prompt on a throwaway instance, with no Flagsight code, and watch an A/A result move around. Environment prep is allowed under rule 04, and the organisers explicitly suggest it.
- **Keys:** Server-side environment keys are secret. `.env` is gitignored, and only `.env.example` is committed.
- **Ignore one piece of blog advice:** The ideas blog recommends **local evaluation** for backends. That is **wrong for experiments**, which work with remote evaluation only. Keep remote evaluation and explain the tradeoff in the README.
- **Fallback handler:** The walkthrough uses `default_flag_handler` so the app keeps working when Flagsmith can't be reached. The demo app passes `defaultFlagHandler` returning `control`. Flagsight then labels those requests `__default__` and sends no guardrail events.

### 11.5 Competition and positioning
- The organisers' Track 3 idea list includes "**a log annotator that tags every log line with the variation that user was served**". Expect several entries that tag telemetry with variants. **Flagsight must not be pitched as variant tagging.** Its three parts nobody else has are:
  1. Guardrail data going **back into Flagsmith's Bayesian engine**, shown as native guardrails
  2. **Variant-scoped** RED metrics and alerts through **Feature Health**
  3. One trace that runs from the app into Flagsmith's own server spans
- Flagsmith's "Monitoring Feature Flag Performance with Prometheus and Grafana" tutorial covers an **on/off** flag on a Next.js app with Feature Health. It isn't variant-aware and doesn't connect to Experimentation. Mention it in the README as existing work.
- **A good line for the README:** Flagsmith's own Edge API incident (Jan 22 2026, blog "When Canary Alerts Go Wrong") came down to alarms that **weren't scoped to the version**: errors from the old version kept the alarm firing and blocked the fix. Flagsight's alerts are **scoped to each variant by design**. Cite the post and don't overstate the connection.
- Flagsmith's own experiment on its sign-up page ("Dogfooding Experimentation") was set up so that the metric **should stay flat**, a non-inferiority test. That's the same "must not get worse" framing as our guardrails, and worth one line in the README.

### 11.6 Resources that couldn't be used
- `github.com/Flagsmith/experimentation-demo-app` returns **404**: the repo is private or not published yet. Check again on Nov 26. If it's public, use its Node patterns as a reference only and don't copy code.
- The Screen Studio demo video can't be read by tools. Watch it yourself (a few minutes) for how the results UI looks.
- Helm/Kubernetes and general "getting started with feature flags" pages: not relevant to this plan.

---

## 12. Hands-on sandbox rehearsal (Nov 23 2026, local throwaway instance, no Flagsight code)

**What ran:** Flagsmith's upstream `docker-compose.yml` (image **2.294.0**, open-source edition, `experimentation_enabled: true`) in a scratchpad folder outside the repo. Throwaway Node scripts using `@flagsmith/nodejs@9.4.0` performed the local-setup steps, ran an **A/A experiment** with 1,000 simulated users, attached a guardrail, and tested Feature Health. This was environment prep, which the organisers recommend before the start (rule 04). Where this conflicts with earlier sections, **this section takes precedence**.

### 12.1 Confirmed working end to end
- Every REST call in §10.3 worked **on the first try**: admin bootstrap, org, project, environment, warehouse `flagsmith_database` (`connected`), feature, `mv-options` with `key`, metric, experiment, `start/` (`running`), `results/refresh/` (202), and `results/`.
- **SDK at runtime:**
  - The control arm reports `flag.variant === "control"` and `reason: "SPLIT; weight=50.0"`, with `experiment: { id, name, inExperiment: true }`.
  - The same identifier gets the same variant every time.
  - 1,000 users took **8.7 s** with 20 concurrent workers.
- **Events:** the warehouse card counted 1,111 events received. Results showed about 1 minute after `close()`.
- **Adding a metric to a RUNNING experiment works:** `POST …/experiments/<id>/metrics/` with `{metric, expected_direction: "not_increase"}`. Guardrails can be added on Day 3 without restarting the experiment.
- **Memory:** Docker Desktop VM has **6.7 GB**. Flagsmith uses about **0.93 GB** in total (API 558 MB, task processor 254 MB, Postgres 117 MB). There's plenty of room for the Collector, Tempo, Prometheus and Grafana, so **no `.wslconfig` change is needed** and the `otel-lgtm` fallback isn't needed either.
- **What A/A noise looks like** (the organisers' recommended check): identical 10% conversion produced a 537/463 split, a lift of **−10.2%**, an interval of **[−42.2%, +21.8%]** and a **27%** chance to win. That's pure noise.

### 12.2 ⚠️ Finding: the results page shows ONLY the primary metric (changes deliverable #3)
- The **API** computes full Bayesian statistics for **every** attached metric. The latency guardrail (mean, `not_increase`, variant_b made 30% slower on purpose) came back as **lift +30.2%, CI [+29.1%, +31.3%], chance_to_win 0**.
- The **dashboard** (2.294.0, and also `main`'s source) renders only `experiment.metrics[0]` through `getPrimaryMetric()`. The guardrail doesn't appear anywhere on the experiment page. An unused `MetricsComparisonTable` component with "Primary/Secondary" rows exists in `frontend/web/components/experiments/`, so upstream is probably working on this.
- **What changes in the plan:**
  - Deliverable #3 becomes "**Guardrail results computed by Flagsmith's own Bayesian engine**, read from Flagsmith's results API and shown in the Flagsight Grafana dashboard **and** a `flagsight report` CLI command". Guardrail events still go into Flagsmith, and the statistics are still Flagsmith's. Only the display is ours.
  - **Grafana panel:** an Infinity datasource (or a tiny JSON proxy in the demo app) calling `GET /api/v1/environments/<key>/experiments/<id>/results/`. Show one table per metric: lift, CI, chance to win, and a verdict that treats `not_increase`/`not_decrease` as guardrails. This moves from P3 to **P1**.
  - **`flagsight report`:** prints each metric with its verdict, for example "Purchase rate: variant +12% (95% to win) | Latency guardrail: FAILING, +30% [29%, 31%]". It's a good video moment and useful in CI.
  - **Optional P2 upstream contribution:** a small PR or issue to Flagsmith that renders the non-primary metrics using the existing `MetricsComparisonTable`. This fits "Build on Open Source Flagsmith" well. Mention it in the video only if it's opened. Don't depend on it being merged.
  - **Ask in tonight's webinar:** "Are secondary or guardrail metrics coming to the results page soon?"
- **Experiment metric order:** the **first** metric attached is the primary. Bootstrap must attach `purchase` first and the guardrails after it.

### 12.3 ⚠️ Finding: Feature Health UI is hidden on open source, and Flagsmith-on-Flagsmith turns it on
- The API works: a Grafana-style `firing` alert to the provider's `webhook_url` gave **200** and created an `UNHEALTHY` event with our description, summary and dashboard/panel links. Sending `resolved` created **`HEALTHY`**.
- The **UI is hidden** by the dashboard's internal flag `feature_health` (`Utils.getFlagsmithHasFeature('feature_health')`). On a plain install there's no Feature Health tab in project settings and no badge on the feature.
- **Fix, tested and working:**
  1. Create a "Flagsmith on Flagsmith" project with flag `feature_health` enabled.
  2. Give the `flagsmith` container `FLAGSMITH_ON_FLAGSMITH_API_KEY=<that env's client key>` and `FLAGSMITH_ON_FLAGSMITH_API_URL=http://localhost:8000/api/v1/`.
  3. The feature list then shows a red **"Unhealthy"** badge: "This feature has 1 active alert. Check them in the 'Feature Health' tab", plus a warning icon on the environment.
- **Bootstrap order:** create the Flagsmith-on-Flagsmith org, project and flag, write the key to `.env`, then `docker compose up -d flagsmith` to recreate the container with the new environment. This is a nice Track 3 detail to show: **"Flagsight uses Flagsmith to switch on Flagsmith's own beta feature."**
- `webhook_url` came back as `http://localhost:8000/...`, which confirms that bootstrap must rewrite it to `http://flagsmith:8000` for Grafana's contact point (§10.2).

### 12.4 ⚠️ Finding: limits of the self-hosted free plan
- Organisation subscription on open-source self-hosted: `plan: free`, **`max_projects: 1`**, `max_seats: 1`, `max_api_calls: 50000`, `audit_log_visibility_days: 0`.
- Creating a second project in the same organisation returns **403**. **The design must fit in one project per organisation.** The demo project holds everything, and Flagsmith-on-Flagsmith lives in a **second organisation**. That worked, because organisation creation is allowed.
- It isn't yet verified whether `max_api_calls` is **enforced** on self-hosted. Loadgen makes about 3,000 flag calls per 1,000-user run, so many rehearsals could get near 50k. **Day 1:** check the Usage page after a run, and look for blocking. If it's enforced, use fewer rehearsal users, or turn on the SDK identity cache for repeat calls in the same request.
- `audit_log_visibility_days: 0` might hide the dashboard's audit log. The Grafana annotations integration works from audit records server-side, so check on Day 3 that annotations still arrive.

### 12.5 UX trap to address in the video and README
- At only **73%**, with an interval crossing zero, the dashboard shows a banner: "**Control is the winner… Consider rolling out Control to all users.**" Our A/A test proves this banner can recommend acting on noise. The video must read the **credible interval**, and `flagsight report` will print "inconclusive" whenever the CI crosses 0, whatever the banner says.

### 12.6 Answers to §10.7 open questions
1. Feature Health UI on open source: **hidden by default, and can be enabled with Flagsmith-on-Flagsmith** (§12.3). ✅
2. Results page with all metrics: **no, only the primary** (§12.2). The API has them all. ✅ answered, with a plan change.
3. `traceparent` on `/api/v1/identities/`: **still open**. It needs the OTel collector, so it's a Day 2 check.
4. Docker memory headroom: **plenty**, 6.7 GB with Flagsmith at about 0.93 GB. ✅

### 12.7 Sandbox state
- **Deleted on Nov 23** with `docker compose -p flagsmith-aa down -v`: containers, network and the `pgdata` volume are gone, and port 8000 is free.
- Stop and delete everything: `docker compose -p flagsmith-aa down -v`. The throwaway scripts and the local admin login (`sandbox.env`) are in the session scratchpad `aa-sandbox` folder and are not part of the repo.
