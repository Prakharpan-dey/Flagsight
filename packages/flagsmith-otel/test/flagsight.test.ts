import { context, metrics, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  NOT_ENROLLED,
  DEFAULT_VARIANT,
  OTHER,
  flagsightErrorHandler,
  flagsightMiddleware,
  instrumentFlagsmith,
  resolveEvaluation,
  identityBucket,
  type FlagLike,
  type FlagsmithClientLike,
} from '../src/index.js';
import { createScope, runWithScope } from '../src/context.js';

// --- OTel test setup --------------------------------------------------------------------------
const spans = new InMemorySpanExporter();
const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] } as never);
(tracerProvider as unknown as { addSpanProcessor?: (p: unknown) => void }).addSpanProcessor?.(new SimpleSpanProcessor(spans));
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
const meterProvider = new MeterProvider({ readers: [reader] });

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);
});

async function collect() {
  const { resourceMetrics } = await reader.collect();
  const out: Record<string, { attributes: Record<string, unknown>; value: unknown }[]> = {};
  for (const sm of resourceMetrics.scopeMetrics) {
    for (const m of sm.metrics) {
      out[m.descriptor.name] = m.dataPoints.map((dp) => ({ attributes: dp.attributes, value: dp.value }));
    }
  }
  return out;
}

// --- Fake Flagsmith client ------------------------------------------------------------------------
type Tracked = { event: string; identifier?: string; value?: unknown };
function fakeClient(flagFor: (id: string) => FlagLike) {
  const tracked: Tracked[] = [];
  const exposures: Tracked[] = [];
  const client: FlagsmithClientLike = {
    async getExperimentFlag(_name, identifier) {
      return flagFor(identifier);
    },
    trackExposureEvent(name, opts) {
      exposures.push({ event: name, identifier: opts.identifier, value: opts.value });
    },
    trackEvent(event, opts) {
      tracked.push({ event, identifier: opts?.identifier, value: opts?.value });
    },
    async close() {},
  };
  return { client, tracked, exposures };
}

const enrolled = (variant: string): FlagLike => ({
  enabled: true, value: variant, variant, reason: 'SPLIT; weight=50.0',
  experiment: { id: 7, name: 'exp', inExperiment: true },
});

// --- Tests ----------------------------------------------------------------------------------------
describe('resolveEvaluation', () => {
  it('uses the variant key for enrolled identities', () => {
    expect(resolveEvaluation('f', enrolled('one_click'))).toMatchObject({ variant: 'one_click', inExperiment: true, reason: 'split', experimentId: 7 });
  });
  it('labels identities outside the rollout as not enrolled, even though the SDK bucketed them', () => {
    const flag = { ...enrolled('one_click'), experiment: { id: 7, name: 'exp', inExperiment: false } };
    expect(resolveEvaluation('f', flag).variant).toBe(NOT_ENROLLED);
  });
  it('labels default-handler flags', () => {
    expect(resolveEvaluation('f', { enabled: false, value: null, isDefault: true }).variant).toBe(DEFAULT_VARIANT);
  });
  it('uses on/off for boolean flags and hashes raw values', () => {
    expect(resolveEvaluation('f', { enabled: true, value: null }).variant).toBe('on');
    const hashed = resolveEvaluation('f', { enabled: true, value: 'secret@example.com' }).variant;
    expect(hashed).toMatch(/^v_[0-9a-f]{8}$/);
    expect(hashed).not.toContain('secret');
  });
});

describe('request attribution and guardrails', () => {
  let tracked: Tracked[];
  let fs: ReturnType<typeof instrumentFlagsmith>;

  beforeEach(() => {
    const fake = fakeClient((id) => enrolled(id.startsWith('b') ? 'one_click' : 'control'));
    tracked = fake.tracked;
    fs = instrumentFlagsmith(fake.client);
    spans.reset();
  });

  it('keeps concurrent requests isolated and records each request exactly once', async () => {
    const run = (id: string, delay: number) => {
      const scope = createScope();
      return runWithScope(scope, async () => {
        await new Promise((r) => setTimeout(r, delay));
        await fs.getExperimentFlag('checkout_flow', id);
        await new Promise((r) => setTimeout(r, delay));
        return scope;
      });
    };
    const [a, b] = await Promise.all([run('a1', 20), run('b1', 5)]);
    expect(a.identity).toBe('a1');
    expect(a.evaluations.get('checkout_flow')?.variant).toBe('control');
    expect(b.identity).toBe('b1');
    expect(b.evaluations.get('checkout_flow')?.variant).toBe('one_click');

    // finish then close: second call is ignored
    expect(fs.finalizeRequest(a, { route: '/x', outcome: 'ok' })).toBe(true);
    expect(fs.finalizeRequest(a, { route: '/x', outcome: 'aborted' })).toBe(false);
    expect(tracked.filter((t) => t.identifier === 'a1')).toHaveLength(1);
  });

  it('keeps the first variant seen when a flag is evaluated twice in one request', async () => {
    let n = 0;
    const fake = fakeClient(() => enrolled(n++ === 0 ? 'control' : 'one_click'));
    const local = instrumentFlagsmith(fake.client);
    const scope = createScope();
    await runWithScope(scope, async () => {
      await local.getExperimentFlag('f', 'u');
      await local.getExperimentFlag('f', 'u');
    });
    expect(scope.evaluations.get('f')?.variant).toBe('control');
  });

  it('sends latency and error guardrail events with the evaluation identity', async () => {
    const scope = createScope();
    await runWithScope(scope, () => fs.getExperimentFlag('checkout_flow', 'b2'));
    fs.finalizeRequest(scope, { route: '/checkout', outcome: 'error' }, scope.startTime + 412.4);
    expect(tracked).toEqual([
      { event: 'guardrail_latency_ms', identifier: 'b2', value: 412 },
      { event: 'guardrail_error', identifier: 'b2', value: undefined },
    ]);
  });

  it('sends no guardrail events for aborted requests or non-enrolled identities', async () => {
    const aborted = createScope();
    await runWithScope(aborted, () => fs.getExperimentFlag('checkout_flow', 'a3'));
    fs.finalizeRequest(aborted, { route: '/x', outcome: 'aborted' });

    const fake = fakeClient(() => ({ ...enrolled('control'), experiment: { id: 7, name: 'e', inExperiment: false } }));
    const notEnrolled = instrumentFlagsmith(fake.client);
    const scope = createScope();
    await runWithScope(scope, () => notEnrolled.getExperimentFlag('checkout_flow', 'z'));
    notEnrolled.finalizeRequest(scope, { route: '/x', outcome: 'ok' });

    expect(tracked).toHaveLength(0);
    expect(fake.tracked).toHaveLength(0);
  });

  it('samples guardrail events per identity, so a sampled user sends events for every request', async () => {
    const fake = fakeClient(() => enrolled('control'));
    const sampled = instrumentFlagsmith(fake.client, { guardrails: { sampleRate: 0.5 } });
    const ids = Array.from({ length: 40 }, (_, i) => 'user-' + i);
    const inSample = ids.filter((id) => identityBucket(id) < 0.5);
    for (const id of ids) {
      for (let r = 0; r < 2; r++) {
        const scope = createScope();
        await runWithScope(scope, () => sampled.getExperimentFlag('f', id));
        sampled.finalizeRequest(scope, { route: '/x', outcome: 'ok' });
      }
    }
    expect(inSample.length).toBeGreaterThan(5);
    expect(inSample.length).toBeLessThan(35);
    expect(new Set(fake.tracked.map((t) => t.identifier))).toEqual(new Set(inSample));
    expect(fake.tracked).toHaveLength(inSample.length * 2); // both requests of each sampled user
    expect(() => instrumentFlagsmith(fake.client, { guardrails: { sampleRate: 2 } })).toThrow(RangeError);
  });

  it('sends the slow-request guardrail as 1 or 0 when a threshold is set', async () => {
    const fake = fakeClient(() => enrolled('one_click'));
    const slow = instrumentFlagsmith(fake.client, { guardrails: { slowThresholdMs: 250 } });
    for (const ms of [120, 400]) {
      const scope = createScope();
      await runWithScope(scope, () => slow.getExperimentFlag('f', 'u1'));
      slow.finalizeRequest(scope, { route: '/x', outcome: 'ok' }, scope.startTime + ms);
    }
    expect(fake.tracked.filter((t) => t.event === 'guardrail_slow').map((t) => t.value)).toEqual([0, 1]);
  });

  it('never uses a raw exposure value as a metric label', async () => {
    const fake = fakeClient(() => enrolled('control'));
    const local = instrumentFlagsmith(fake.client);
    const scope = createScope();
    runWithScope(scope, () => {
      local.trackExposureEvent('banner', { identifier: 'u', value: 'Hello, jane@example.com!' });
      local.trackExposureEvent('layout', { identifier: 'u', value: 'grid_v2' });
    });
    expect(scope.evaluations.get('banner')?.variant).toMatch(/^v_[0-9a-f]{8}$/);
    expect(scope.evaluations.get('layout')?.variant).toBe('grid_v2');
  });

  it('adds the semconv evaluation event to the active span', async () => {
    const tracer = trace.getTracer('test');
    await tracer.startActiveSpan('work', async (span) => {
      await fs.getExperimentFlag('checkout_flow', 'b9');
      span.end();
    });
    const event = spans.getFinishedSpans()[0].events.find((e) => e.name === 'feature_flag.evaluation');
    expect(event?.attributes).toMatchObject({
      'feature_flag.key': 'checkout_flow',
      'feature_flag.result.variant': 'one_click',
      'feature_flag.provider.name': 'flagsmith',
      'feature_flag.result.reason': 'split',
    });
  });
});

describe('cardinality guard', () => {
  it('buckets extra variants as __other__', () => {
    const fs = instrumentFlagsmith(fakeClient(() => enrolled('x')).client, { maxVariantsPerFlag: 2 });
    expect(fs.metrics.label('f', 'a')).toBe('a');
    expect(fs.metrics.label('f', 'b')).toBe('b');
    expect(fs.metrics.label('f', 'c')).toBe(OTHER);
    expect(fs.metrics.label('f', 'a')).toBe('a');
  });
});

describe('express middleware', () => {
  let server: ReturnType<express.Express['listen']>;
  let base: string;
  let tracked: Tracked[];

  beforeAll(async () => {
    const fake = fakeClient((id) => enrolled(id.startsWith('b') ? 'one_click' : 'control'));
    tracked = fake.tracked;
    const fs = instrumentFlagsmith(fake.client, { flags: ['checkout_flow'] });
    const app = express();
    app.use(flagsightMiddleware({ flagsmith: fs }));
    app.get('/api/checkout/:step', async (req, res, next) => {
      try {
        const flag = await fs.getExperimentFlag('checkout_flow', String(req.header('x-user-id')));
        if (req.params.step === 'boom') throw new Error('boom');
        res.json({ flow: flag.value });
      } catch (e) {
        next(e);
      }
    });
    app.get('/api/products', (_req, res) => res.json([]));
    app.use(flagsightErrorHandler);
    app.use(((_err, _req, res, _next) => res.status(500).json({ error: 'failed' })) as express.ErrorRequestHandler);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it('records per-variant metrics with the matched route and outcome, once per request', async () => {
    await fetch(`${base}/api/checkout/summary`, { headers: { 'x-user-id': 'a1' } });
    await fetch(`${base}/api/checkout/summary`, { headers: { 'x-user-id': 'b1' } });
    await fetch(`${base}/api/checkout/boom`, { headers: { 'x-user-id': 'b2' } });
    await fetch(`${base}/api/products`);
    await new Promise((r) => setTimeout(r, 50));

    const m = await collect();
    // The meter is global across tests, so look only at this app's routes.
    const requests = m['flagsmith.variant.requests'].filter((dp) => String(dp.attributes['http.route']).startsWith('/api/'));
    const total = requests.reduce((s, dp) => s + Number(dp.value), 0);
    expect(total).toBe(3); // the /api/products request evaluated no flag, so it is not counted
    expect(requests).toContainEqual(expect.objectContaining({
      attributes: expect.objectContaining({ 'feature_flag.result.variant': 'one_click', 'http.route': '/api/checkout/:step', 'flagsight.outcome': 'error' }),
    }));
    const errors = m['flagsmith.variant.errors'].filter((dp) => String(dp.attributes['http.route']).startsWith('/api/'));
    expect(errors).toHaveLength(1);
    expect(errors[0].attributes['feature_flag.result.variant']).toBe('one_click');
    expect(tracked.filter((t) => t.event === 'guardrail_error').map((t) => t.identifier)).toEqual(['b2']);
    expect(tracked.filter((t) => t.event === 'guardrail_latency_ms')).toHaveLength(3);
  });
});
