import type { Meter, ObservableResult } from '@opentelemetry/api';

/**
 * Reads experiment results computed by Flagsmith's own Bayesian engine, including guardrail metrics.
 * (The Flagsmith dashboard currently shows only the primary metric; the API returns all of them.)
 */

export interface ResultsClientOptions {
  /** e.g. http://localhost:8000/api/v1/ */
  apiUrl: string;
  /** Organisation (master) API key */
  apiKey: string;
  environmentKey: string;
  fetch?: typeof fetch;
}

export type Role = 'goal' | 'guardrail' | 'informational';
export type Verdict = 'winning' | 'losing' | 'inconclusive' | 'passing' | 'holding' | 'failing' | 'collecting data';

export interface VariantResult {
  variant: string;
  n: number;
  mean: number;
  lift?: number;
  ciLow?: number;
  ciHigh?: number;
  chanceToWin?: number;
  verdict: Verdict;
}

export interface MetricResult {
  metricId: number;
  name: string;
  aggregation: string;
  expectedDirection: string;
  role: Role;
  primary: boolean;
  control?: { n: number; mean: number };
  variants: VariantResult[];
}

export interface ExperimentReport {
  experimentId: number;
  name: string;
  status: string;
  flag?: string;
  asOf?: string;
  srmPValue?: number | null;
  metrics: MetricResult[];
}

type Json = any;

export function roleOf(expectedDirection: string): Role {
  if (expectedDirection === 'not_increase' || expectedDirection === 'not_decrease') return 'guardrail';
  if (expectedDirection === 'increase' || expectedDirection === 'decrease') return 'goal';
  return 'informational';
}

/**
 * Verdict for one variant vs control. `chanceToWin` from Flagsmith already accounts for the metric's
 * direction (higher-is-better or lower-is-better). A credible interval that crosses zero is never a win.
 */
export function verdictFor(role: Role, inference?: { lift: number; ci_low: number; ci_high: number; chance_to_win: number }): Verdict {
  if (!inference) return 'collecting data';
  const crossesZero = inference.ci_low < 0 && inference.ci_high > 0;
  const p = inference.chance_to_win;
  if (role === 'guardrail') {
    if (p < 0.05 && !crossesZero) return 'failing';
    if (p > 0.95 && !crossesZero) return 'passing';
    // For a guardrail, an interval that crosses zero means no evidence of harm: it is holding.
    return crossesZero ? 'holding' : p < 0.5 ? 'failing' : 'passing';
  }
  if (p > 0.95 && !crossesZero) return 'winning';
  if (p < 0.05 && !crossesZero) return 'losing';
  return 'inconclusive';
}

export class FlagsmithResultsClient {
  private readonly fetch: typeof fetch;
  private readonly base: string;

  constructor(private readonly opts: ResultsClientOptions) {
    this.fetch = opts.fetch ?? fetch;
    this.base = `${opts.apiUrl.replace(/\/+$/, '')}/environments/${opts.environmentKey}/experiments`;
  }

  private async call(path: string, method = 'GET'): Promise<{ status: number; body: Json }> {
    const res = await this.fetch(`${this.base}${path}`, {
      method,
      headers: { Authorization: `Api-Key ${this.opts.apiKey}`, 'Content-Type': 'application/json' },
    });
    const text = await res.text();
    let body: Json = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!res.ok && res.status !== 429) throw new Error(`Flagsmith ${method} experiments${path} → ${res.status}: ${String(text).slice(0, 300)}`);
    return { status: res.status, body };
  }

  /** The running experiment for a flag (or the latest one if none is running). */
  async findExperiment(flag: string): Promise<Json | undefined> {
    const { body } = await this.call('/');
    const all: Json[] = Array.isArray(body) ? body : body?.results ?? [];
    const forFlag = all.filter((e) => (e.feature?.name ?? e.feature_name) === flag || e.feature === flag);
    const pool = forFlag.length ? forFlag : all;
    return pool.find((e) => e.status === 'running') ?? pool.sort((a, b) => b.id - a.id)[0];
  }

  /** Ask Flagsmith to recompute results. Allowed once every 5 minutes; returns false when rate limited. */
  async refresh(experimentId: number): Promise<boolean> {
    const { status } = await this.call(`/${experimentId}/results/refresh/`, 'POST');
    return status !== 429;
  }

  async report(experimentId: number): Promise<ExperimentReport> {
    const [{ body: exp }, { body: res }] = await Promise.all([
      this.call(`/${experimentId}/`),
      this.call(`/${experimentId}/results/`),
    ]);
    const payload = res?.results?.payload;
    const metricsMeta: Json[] = exp.metrics ?? [];
    const metrics: MetricResult[] = metricsMeta.map((m, index) => {
      const role = roleOf(m.expected_direction);
      const r = payload?.metrics?.find((x: Json) => x.metric_id === m.metric) ?? {};
      const variants: Json = r.variants ?? {};
      const stat = (v?: Json) => (v ? { n: v.n, mean: v.n ? v.sum / v.n : 0 } : undefined);
      return {
        metricId: m.metric,
        name: m.metric_name ?? `metric ${m.metric}`,
        aggregation: m.aggregation,
        expectedDirection: m.expected_direction,
        role,
        primary: index === 0,
        control: stat(variants.control),
        variants: Object.keys(variants)
          .filter((k) => k !== 'control')
          .map((k) => {
            const inf = r.inference?.[k];
            return {
              variant: k,
              ...stat(variants[k])!,
              lift: inf?.lift,
              ciLow: inf?.ci_low,
              ciHigh: inf?.ci_high,
              chanceToWin: inf?.chance_to_win,
              verdict: verdictFor(role, inf),
            };
          }),
      };
    });
    return {
      experimentId,
      name: exp.name,
      status: exp.status,
      flag: exp.feature?.name,
      asOf: res?.results?.as_of,
      srmPValue: payload?.srm_p_value,
      metrics,
    };
  }
}

const pct = (x?: number) => (x === undefined ? '   —  ' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);

export function formatReport(r: ExperimentReport): string {
  const lines = [
    `Experiment: ${r.name}  (id ${r.experimentId}, ${r.status}${r.flag ? `, flag ${r.flag}` : ''})`,
    `Results as of ${r.asOf ?? 'never (refresh needed)'}  ·  computed by Flagsmith's Bayesian engine`,
    '',
  ];
  for (const m of r.metrics) {
    const tag = m.primary ? 'PRIMARY' : m.role.toUpperCase();
    lines.push(`[${tag}] ${m.name}  (${m.aggregation}, expected: ${m.expectedDirection.replace('_', ' ')})`);
    if (m.control) lines.push(`    control      n=${m.control.n}  value=${m.control.mean.toFixed(3)}`);
    for (const v of m.variants) {
      const ci = v.ciLow === undefined ? '' : `  95% CI [${pct(v.ciLow)}, ${pct(v.ciHigh)}]`;
      const p = v.chanceToWin === undefined ? '' : `  chance to beat control ${(v.chanceToWin * 100).toFixed(0)}%`;
      lines.push(`    ${v.variant.padEnd(12)} n=${v.n}  value=${v.mean.toFixed(3)}  lift ${pct(v.lift)}${ci}${p}  → ${v.verdict.toUpperCase()}`);
    }
    if (!m.variants.length) lines.push('    no results yet');
    lines.push('');
  }
  const failing = r.metrics.filter((m) => m.role === 'guardrail' && m.variants.some((v) => v.verdict === 'failing'));
  if (failing.length) lines.push(`⚠  Guardrail failing: ${failing.map((m) => m.name).join(', ')}. Do not roll out on the primary metric alone.`);
  return lines.join('\n');
}

const VERDICT_SCORE: Record<Verdict, number> = {
  winning: 1, passing: 1, holding: 0, inconclusive: 0, 'collecting data': 0, losing: -1, failing: -1,
};

/**
 * Publishes Flagsmith's experiment results as OTel gauges, so Grafana can show guardrails next to
 * request metrics: flagsmith.experiment.{lift,ci_low,ci_high,chance_to_win,verdict}.
 * Re-reads results every `pollMs` and asks Flagsmith to recompute every `refreshMs` (min 5 min).
 */
export function startResultsExporter(opts: ResultsClientOptions & { flag: string; meter: Meter; pollMs?: number; refreshMs?: number }): () => void {
  const client = new FlagsmithResultsClient(opts);
  let latest: ExperimentReport | undefined;
  let lastRefresh = 0;
  const refreshMs = Math.max(opts.refreshMs ?? 300_000, 300_000);

  const tick = async () => {
    try {
      const exp = await client.findExperiment(opts.flag);
      if (!exp) return;
      if (Date.now() - lastRefresh >= refreshMs && exp.status === 'running') {
        if (await client.refresh(exp.id)) lastRefresh = Date.now();
      }
      latest = await client.report(exp.id);
    } catch {
      /* keep the last good report; exporter must never crash the app */
    }
  };

  const observe = (pick: (v: VariantResult) => number | undefined) => (result: ObservableResult) => {
    for (const m of latest?.metrics ?? []) {
      for (const v of m.variants) {
        const value = pick(v);
        if (value === undefined) continue;
        result.observe(value, {
          'flagsmith.experiment.id': latest!.experimentId,
          'flagsmith.experiment.name': latest!.name,
          'flagsmith.metric.name': m.name,
          'flagsmith.metric.role': m.primary ? 'primary' : m.role,
          'feature_flag.result.variant': v.variant,
        });
      }
    }
  };

  const meter = opts.meter;
  meter.createObservableGauge('flagsmith.experiment.lift', { description: 'Relative lift vs control (Flagsmith)' }).addCallback(observe((v) => v.lift));
  meter.createObservableGauge('flagsmith.experiment.ci_low', { description: '95% credible interval low (Flagsmith)' }).addCallback(observe((v) => v.ciLow));
  meter.createObservableGauge('flagsmith.experiment.ci_high', { description: '95% credible interval high (Flagsmith)' }).addCallback(observe((v) => v.ciHigh));
  meter.createObservableGauge('flagsmith.experiment.chance_to_win', { description: 'Chance to beat control (Flagsmith)' }).addCallback(observe((v) => v.chanceToWin));
  meter.createObservableGauge('flagsmith.experiment.verdict', { description: '1 winning/passing, 0 inconclusive, -1 losing/failing' }).addCallback(observe((v) => VERDICT_SCORE[v.verdict]));

  void tick();
  const timer = setInterval(tick, opts.pollMs ?? 30_000);
  timer.unref();
  return () => clearInterval(timer);
}
