# @flagsight/flagsmith-otel

Experiment-aware observability for [Flagsmith](https://github.com/Flagsmith/flagsmith): per-variant latency, errors and traces through OpenTelemetry, guardrail events that Flagsmith's own Bayesian engine judges, and a promotion gate you can trust.

```bash
npm install @flagsight/flagsmith-otel @flagsmith/nodejs @opentelemetry/api
```

```ts
import { instrumentFlagsmith, flagsightMiddleware } from '@flagsight/flagsmith-otel';

const flagsmith = instrumentFlagsmith(sdk, { flags: ['checkout_flow'], guardrails: { slowThresholdMs: 250 } });
app.use(flagsightMiddleware({ flagsmith }));
```

Decide once, before a variant goes to 100%:

```bash
flagsight gate --flag checkout_flow --refresh
# 0 pass · 1 a guardrail fails · 2 error · 3 not decidable yet · 4 sample ratio mismatch
```

Documentation, the configuration reference and a full demo stack: <https://github.com/Prakharpan-dey/Flagsight#readme>

Apache-2.0.
