import { otelSdk } from './otel'; // must be first
import { need } from './env';
import {
  flagsightErrorHandler,
  flagsightMiddleware,
  instrumentFlagsmith,
  startResultsExporter,
} from '@flagsight/flagsmith-otel';
import { Flagsmith } from '@flagsmith/nodejs';
import { metrics, trace } from '@opentelemetry/api';
import express, { type NextFunction, type Request, type Response } from 'express';
import { join } from 'node:path';

const FLAG = process.env.FLAGSIGHT_FLAG ?? 'checkout_flow';
const PORT = Number(process.env.PORT ?? 3001);

/*
 * SIMULATION NOTICE: the latency, error rates and conversion behaviour in this demo are simulated so the
 * experiment shows a realistic trade-off within minutes:
 *   - control  (classic 2-step checkout): ~80 ms, 2% of requests fail
 *   - one_click (1-click checkout):       an N+1 "fraud check" adds ~6 × 55 ms, 5% of requests fail
 * Conversion rates live in scripts/loadgen.ts. Nothing here is real payment code.
 *
 * ONE_CLICK_FIXED=1 (or `npm run demo:fixed`) simulates shipping the fix the trace points at: one_click makes a
 * single batched fraud check, only when the order is placed, and runs it in parallel with payment authorization,
 * so it is off the critical path. It also retries a failed check, so it fails as rarely as control. Use it with
 * `npm run bootstrap -- --new-experiment` to show the guardrails passing on a fresh experiment.
 * (Batching alone was not enough: an experiment showed latency still +77% vs control, so the guardrail kept failing.)
 */
const ONE_CLICK_FIXED = process.env.ONE_CLICK_FIXED === '1' || process.argv.includes('--fixed');
const SIM = {
  control: { checks: 0, fixed: false, errorRate: 0.02 },
  one_click: ONE_CLICK_FIXED
    ? { checks: 6, fixed: true, errorRate: 0.02 }
    : { checks: 6, fixed: false, errorRate: 0.05 },
} as const;

// 1. The real Flagsmith SDK, configured for self-hosted experimentation (events go to the Flagsmith API).
const sdk = new Flagsmith({
  environmentKey: need('FLAGSMITH_ENVIRONMENT_KEY'),
  apiUrl: process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1/',
  enableEvents: true,
  eventProcessorConfig: {
    eventsApiUrl: process.env.FLAGSMITH_EVENTS_URL ?? 'http://localhost:8000/api/',
    // The default buffer (1,000 events, flushed every 10 s) drops the oldest events under load.
    maxBuffer: 10_000,
    flushInterval: 2_000,
  },
  // If Flagsmith is unreachable, everyone gets the classic checkout. Flagsight labels these "__default__".
  defaultFlagHandler: () => ({ enabled: true, value: 'control', isDefault: true }) as never,
});

// 2. Flagsight wraps it: per-variant metrics, trace attribution and guardrail events back to Flagsmith.
const flagsmith = instrumentFlagsmith(sdk as never, {
  flags: [FLAG],
  environment: 'Development',
  // Also report each user's share of requests slower than 250 ms (the 'Slow-request rate' guardrail).
  guardrails: { slowThresholdMs: 250 },
});

// 3. Optional: publish Flagsmith's own experiment results (guardrails included) as metrics for Grafana.
if (process.env.FLAGSMITH_ADMIN_API_KEY) {
  startResultsExporter({
    apiUrl: process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1/',
    apiKey: process.env.FLAGSMITH_ADMIN_API_KEY,
    environmentKey: need('FLAGSMITH_ENVIRONMENT_KEY'),
    flag: FLAG,
    meter: metrics.getMeter('checkout-demo'),
  });
}

const tracer = trace.getTracer('checkout-demo');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms * (0.8 + Math.random() * 0.4);

async function fraudChecks(count: number, batched: boolean) {
  if (count <= 0) return;
  if (batched) {
    // The fix: one call for the whole cart.
    await tracer.startActiveSpan('fraud-check.batch', { attributes: { 'cart.items': count } }, async (span) => {
      await sleep(jitter(55));
      span.end();
    });
    return;
  }
  // Deliberate N+1: one sequential call per cart item instead of one batched call.
  for (let i = 0; i < count; i++) {
    await tracer.startActiveSpan('fraud-check', { attributes: { 'cart.item_index': i } }, async (span) => {
      await sleep(jitter(55));
      span.end();
    });
  }
}

async function chargeCard() {
  await tracer.startActiveSpan('payment.authorize', async (span) => {
    await sleep(jitter(60));
    span.end();
  });
}

const app = express();
app.use(express.json());
app.use(flagsightMiddleware({ flagsmith }));
app.use(express.static(join(__dirname, '..', 'public')));

const userOf = (req: Request) => {
  const id = req.header('x-user-id');
  if (!id) throw Object.assign(new Error('x-user-id header required'), { status: 400 });
  return id;
};

/** The variant this user sees. getExperimentFlag records the exposure, so call it where the checkout is shown. */
async function flowFor(req: Request): Promise<keyof typeof SIM> {
  const flag = await flagsmith.getExperimentFlag(FLAG, userOf(req));
  return flag.value === 'one_click' ? 'one_click' : 'control';
}

const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(next);

app.get('/api/products', (_req, res) => {
  res.json([
    { id: 'tee', name: 'Flagsight tee', price: 25 },
    { id: 'mug', name: 'Feature flag mug', price: 12 },
  ]);
});

// Checkout page data: this is where the user sees the checkout experience (exposure point).
app.get('/api/checkout/summary', wrap(async (req, res) => {
  const flow = await flowFor(req);
  await sleep(jitter(40));
  // The original one_click pre-checks the cart up front, one item at a time. The fix moves the check to the order.
  if (!SIM[flow].fixed) await fraudChecks(SIM[flow].checks / 2, false);
  if (Math.random() < SIM[flow].errorRate) throw new Error(`summary failed (${flow})`);
  res.json({ flow, total: 37, steps: flow === 'one_click' ? 1 : 2 });
}));

// Placing the order. Records the conversion event that the experiment's primary metric counts.
app.post('/api/checkout', wrap(async (req, res) => {
  const user = userOf(req);
  const flow = await flowFor(req); // same variant again; Flagsmith de-duplicates the exposure
  if (SIM[flow].fixed) {
    // The fix: one batched check, in parallel with payment authorization.
    await Promise.all([fraudChecks(SIM[flow].checks, true), chargeCard()]);
  } else {
    await fraudChecks(SIM[flow].checks / 2, false);
    await chargeCard();
  }
  if (Math.random() < SIM[flow].errorRate) throw new Error(`checkout failed (${flow})`);
  flagsmith.trackEvent('purchase', { identifier: user, value: 37 });
  res.json({ ok: true, flow });
}));

app.use(flagsightErrorHandler);
app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.status ?? 500).json({ error: err.message });
});

const server = app.listen(PORT, () => {
  console.log(`checkout-demo on http://localhost:${PORT}  (flag "${FLAG}", Flagsmith ${process.env.FLAGSMITH_API_URL})${ONE_CLICK_FIXED ? '  [one_click FIXED: one batched fraud check, parallel with payment]' : ''}`);
});
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use: another checkout-demo is probably still running. Stop it, or set PORT=3002.`);
    process.exit(1);
  }
  throw err;
});

// Send buffered Flagsmith events and telemetry before exiting, or they are lost.
async function shutdown() {
  server.close();
  await flagsmith.close().catch(() => undefined);
  await otelSdk.shutdown().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
