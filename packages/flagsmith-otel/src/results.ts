import type { Meter, ObservableCallback, ObservableGauge, ObservableResult } from '@opentelemetry/api';
import { describeSplit, evaluateGate, goalVerdict, formatMargin, type GateConfig, type GateResult } from './gate.js';
import { checkSplit, type SplitCheck } from './srm.js';

/**
 * Reads experiment results computed by Flagsmith's own Bayesian engine, including guardrail metrics.
 * (Flagsmith's results page currently shows only the primary metric; the API returns all of them.)
 *
 * The experiments API is in beta and not formally documented, so every response is checked against the
 * shape Flagsight relies on. An unexpected shape is an error, never a silent "no data".
 */

export interface ResultsClientOptions {
  /** e.g. http://localhost:8000/api/v1/ */
  apiUrl: string;
  /** Organisation API key that can read experiments. Never logged. */
  apiKey: string;
  environmentKey: string;
  fetch?: typeof fetch;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /** Retries for 429 and 5xx on reads. Default 3. */
  retries?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export type Role = 'goal' | 'guardrail' | 'informational';

export interface VariantResult {
  variant: string;
  n: number;
  mean: number;
  lift?: number;
  ciLow?: number;
  ciHigh?: number;
  chanceToWin?: number;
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
  /** When the experiment started, if Flagsmith reports it (ISO 8601). */
  startedAt?: string;
  /** When Flagsmith last computed these results (ISO 8601). */
  asOf?: string;
  /** Sample ratio mismatch p-value. Null when the check could not run; `split.skipped` says why. */
  srmPValue?: number | null;
  /** How users split between the arms, compared with the experiment's rollout. */
  split?: SplitCheck;
  metrics: MetricResult[];
}

export interface ExperimentSummary {
  id: number;
  name: string;
  status: string;
  flag?: string;
}

/** An HTTP or shape problem talking to Flagsmith. The message never contains the API key. */
export class FlagsmithApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

type Json = any;

export function roleOf(expectedDirection: string): Role {
  if (expectedDirection === 'not_increase' || expectedDirection === 'not_decrease') return 'guardrail';
  if (expectedDirection === 'increase' || expectedDirection === 'decrease') return 'goal';
  return 'informational';
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class FlagsmithResultsClient {
  private readonly fetch: typeof fetch;
  private readonly root: string;
  private readonly base: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: ResultsClientOptions) {
    this.fetch = opts.fetch ?? fetch;
    this.root = opts.apiUrl.replace(/\/+$/, '');
    this.base = `${this.root}/environments/${encodeURIComponent(opts.environmentKey)}/experiments`;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  private async request(url: string, method: 'GET' | 'POST', allow429 = false): Promise<{ status: number; body: Json }> {
    const retries = method === 'GET' ? this.opts.retries ?? 3 : 0;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetch(url, {
          method,
          headers: { Authorization: `Api-Key ${this.opts.apiKey}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
        });
      } catch (e) {
        if (attempt < retries) { await this.sleep(500 * 2 ** attempt); continue; }
        throw new FlagsmithApiError(`cannot reach Flagsmith at ${this.root} (${(e as Error).name === 'TimeoutError' ? 'timed out' : (e as Error).message})`);
      }
      if (res.status === 429 && allow429) return { status: 429, body: null };
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const wait = Number(res.headers.get('retry-after')) * 1000 || 500 * 2 ** attempt;
        await this.sleep(Math.min(wait, 10_000));
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        const hint = res.status === 401 || res.status === 403 ? ' (check the API key and that it can read this environment)' : '';
        throw new FlagsmithApiError(`Flagsmith ${method} ${url.replace(this.root, '')} returned ${res.status}${hint}: ${text.slice(0, 200)}`, res.status);
      }
      try {
        return { status: res.status, body: text ? JSON.parse(text) : null };
      } catch {
        throw new FlagsmithApiError(`Flagsmith ${method} ${url.replace(this.root, '')} returned non-JSON: ${text.slice(0, 120)}`, res.status);
      }
    }
  }

  /** All experiments in the environment, following pagination. */
  async listExperiments(): Promise<ExperimentSummary[]> {
    const out: ExperimentSummary[] = [];
    let url: string | null = `${this.base}/`;
    for (let page = 0; url && page < 100; page++) {
      const { body } = await this.request(url, 'GET');
      const items: Json[] = Array.isArray(body) ? body : Array.isArray(body?.results) ? body.results : (() => {
        throw new FlagsmithApiError('unexpected response listing experiments: expected a list');
      })();
      for (const e of items) {
        if (typeof e?.id !== 'number') throw new FlagsmithApiError('unexpected experiment in list: missing numeric id');
        out.push({ id: e.id, name: String(e.name ?? ''), status: String(e.status ?? ''), flag: flagName(e) });
      }
      url = Array.isArray(body) ? null : body?.next ?? null;
    }
    return out;
  }

  /**
   * The experiment to judge for a flag: the running one, otherwise the most recent. Returns undefined
   * when the flag has no experiment. It never falls back to another flag's experiment.
   */
  async findExperiment(flag: string): Promise<ExperimentSummary | undefined> {
    const forFlag = (await this.listExperiments()).filter((e) => e.flag === flag);
    return forFlag.find((e) => e.status === 'running') ?? forFlag.sort((a, b) => b.id - a.id)[0];
  }

  /** Ask Flagsmith to recompute results. Allowed once every 5 minutes; returns false when rate limited. */
  async refresh(experimentId: number): Promise<boolean> {
    const { status } = await this.request(`${this.base}/${experimentId}/results/refresh/`, 'POST', true);
    return status !== 429;
  }

  /**
   * Refresh, then wait until Flagsmith reports newer results (or `timeoutMs` passes).
   * Returns the newest report and whether it is newer than before.
   */
  async refreshAndWait(experimentId: number, timeoutMs = 120_000, pollMs = 5_000): Promise<{ report: ExperimentReport; refreshed: boolean; rateLimited: boolean }> {
    const before = await this.report(experimentId);
    if (!(await this.refresh(experimentId))) return { report: before, refreshed: false, rateLimited: true };
    const deadline = Date.now() + timeoutMs;
    let latest = before;
    while (Date.now() < deadline) {
      await this.sleep(pollMs);
      latest = await this.report(experimentId);
      if (latest.asOf && latest.asOf !== before.asOf) return { report: latest, refreshed: true, rateLimited: false };
    }
    return { report: latest, refreshed: false, rateLimited: false };
  }

  async report(experimentId: number): Promise<ExperimentReport> {
    const [{ body: exp }, { body: res }] = await Promise.all([
      this.request(`${this.base}/${experimentId}/`, 'GET'),
      this.request(`${this.base}/${experimentId}/results/`, 'GET'),
    ]);
    return parseReport(experimentId, exp, res);
  }
}

function flagName(e: Json): string | undefined {
  if (typeof e?.feature === 'string') return e.feature;
  return e?.feature?.name ?? e?.feature_name ?? undefined;
}

/** Turns Flagsmith's experiment detail and results payloads into a report. Throws on an unexpected shape. */
export function parseReport(experimentId: number, exp: Json, res: Json): ExperimentReport {
  if (!exp || typeof exp !== 'object' || !Array.isArray(exp.metrics)) {
    throw new FlagsmithApiError(`unexpected experiment ${experimentId} response: expected an object with a "metrics" list`);
  }
  const results = res?.results ?? null;
  const payload = results?.payload ?? null;
  if (payload !== null && (typeof payload !== 'object' || (payload.metrics !== undefined && !Array.isArray(payload.metrics)))) {
    throw new FlagsmithApiError(`unexpected results for experiment ${experimentId}: "payload.metrics" is not a list`);
  }
  const metrics: MetricResult[] = exp.metrics.map((m: Json, index: number) => {
    if (typeof m?.metric !== 'number' || typeof m?.expected_direction !== 'string') {
      throw new FlagsmithApiError(`unexpected metric in experiment ${experimentId}: needs a numeric "metric" and an "expected_direction"`);
    }
    const r = (payload?.metrics ?? []).find((x: Json) => x?.metric_id === m.metric) ?? {};
    const variants: Json = r.variants ?? {};
    const stat = (v?: Json) => (v && typeof v.n === 'number' ? { n: v.n, mean: v.n ? Number(v.sum ?? 0) / v.n : 0 } : undefined);
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
    return {
      metricId: m.metric,
      name: String(m.metric_name ?? `metric ${m.metric}`),
      aggregation: String(m.aggregation ?? ''),
      expectedDirection: m.expected_direction,
      role: roleOf(m.expected_direction),
      // Flagsmith treats the first metric attached as the primary one.
      primary: index === 0,
      control: stat(variants.control),
      variants: Object.keys(variants)
        .filter((k) => k !== 'control' && stat(variants[k]))
        .map((k) => {
          const inf = r.inference?.[k];
          return {
            variant: k,
            ...stat(variants[k])!,
            lift: num(inf?.lift),
            ciLow: num(inf?.ci_low),
            ciHigh: num(inf?.ci_high),
            chanceToWin: num(inf?.chance_to_win),
          };
        }),
    };
  });
  const counts: Record<string, number> = {};
  for (const m of metrics) {
    for (const a of [...(m.control ? [{ variant: 'control', n: m.control.n }] : []), ...m.variants]) {
      counts[a.variant] = Math.max(counts[a.variant] ?? 0, a.n);
    }
  }
  const split = checkSplit(counts, exp, typeof payload?.srm_p_value === 'number' ? payload.srm_p_value : null);
  return {
    experimentId,
    name: String(exp.name ?? `experiment ${experimentId}`),
    status: String(exp.status ?? ''),
    flag: flagName(exp),
    startedAt: exp.started_at ?? exp.start_date ?? exp.date_started ?? undefined,
    asOf: results?.as_of ?? undefined,
    srmPValue: split.pValue,
    split,
    metrics,
  };
}

const pct = (x?: number) => (x === undefined ? '   —  ' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);

/**
 * Human-readable report. Goals show Flagsmith's verdict; guardrails show the gate's non-inferiority
 * verdict against their margin (pass the gate result to include it).
 */
export function formatReport(r: ExperimentReport, gate: GateResult = evaluateGate(r)): string {
  const lines = [
    `Experiment: ${r.name}  (id ${r.experimentId}, ${r.status}${r.flag ? `, flag ${r.flag}` : ''})`,
    `Results as of ${r.asOf ?? 'never (refresh needed)'}  ·  computed by Flagsmith's Bayesian engine`,
    ...(r.split?.arms ? [`Traffic split: ${describeSplit(r.split.arms)}`] : []),
    '',
  ];
  for (const m of r.metrics) {
    const tag = m.primary ? 'PRIMARY' : m.role.toUpperCase();
    lines.push(`[${tag}] ${m.name}  (${m.aggregation}, expected: ${m.expectedDirection.replace('_', ' ')})`);
    if (m.control) lines.push(`    control      n=${m.control.n}  value=${m.control.mean.toFixed(3)}`);
    for (const v of m.variants) {
      const ci = v.ciLow === undefined ? '' : `  95% CI [${pct(v.ciLow)}, ${pct(v.ciHigh)}]`;
      const p = v.chanceToWin === undefined ? '' : `  chance to beat control ${(v.chanceToWin * 100).toFixed(0)}%`;
      const check = gate.checks.find((c) => c.metric === m.name && c.variant === v.variant);
      const verdict = check ? `${check.verdict.toUpperCase()} (margin ${formatMargin(check.margin)})` : goalVerdict(v).toUpperCase();
      lines.push(`    ${v.variant.padEnd(12)} n=${v.n}  value=${v.mean.toFixed(3)}  lift ${pct(v.lift)}${ci}${p}  → ${verdict}`);
    }
    if (!m.variants.length) lines.push('    no results yet');
    lines.push('');
  }
  lines.push(`Gate: ${gate.status.toUpperCase()}`);
  for (const reason of gate.reasons) lines.push(`  - ${reason}`);
  for (const warning of gate.warnings) lines.push(`  ! ${warning}`);
  return lines.join('\n');
}

const GUARDRAIL_SCORE = { pass: 1, inconclusive: 0, insufficient: 0, fail: -1 } as const;
const GOAL_SCORE = { winning: 1, inconclusive: 0, 'collecting data': 0, losing: -1 } as const;

/**
 * Publishes Flagsmith's experiment results as OTel gauges, so Grafana can show guardrails next to
 * request metrics: flagsmith.experiment.{lift,ci_low,ci_high,chance_to_win,verdict,results_age_seconds}.
 * Re-reads results every `pollMs` and asks Flagsmith to recompute every `refreshMs` (min 5 min).
 * Run it in one process (for example `flagsight export`), not in every app replica.
 */
export function startResultsExporter(
  opts: ResultsClientOptions & { flag: string; meter: Meter; pollMs?: number; refreshMs?: number; gate?: GateConfig },
): () => void {
  const client = new FlagsmithResultsClient(opts);
  let latest: ExperimentReport | undefined;
  let latestGate: GateResult | undefined;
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
      latestGate = evaluateGate(latest, opts.gate);
    } catch {
      /* keep the last good report; the exporter must never crash the app. results_age_seconds shows staleness. */
    }
  };

  const attrsFor = (m: MetricResult, v: VariantResult) => ({
    'flagsmith.experiment.id': latest!.experimentId,
    'flagsmith.experiment.name': latest!.name,
    'flagsmith.metric.name': m.name,
    'flagsmith.metric.role': m.primary ? 'primary' : m.role,
    'feature_flag.result.variant': v.variant,
  });
  const observe = (pick: (m: MetricResult, v: VariantResult) => number | undefined): ObservableCallback => (result: ObservableResult) => {
    for (const m of latest?.metrics ?? []) {
      for (const v of m.variants) {
        const value = pick(m, v);
        if (value !== undefined) result.observe(value, attrsFor(m, v));
      }
    }
  };
  const verdictScore = (m: MetricResult, v: VariantResult) => {
    const check = latestGate?.checks.find((c) => c.metric === m.name && c.variant === v.variant);
    return check ? GUARDRAIL_SCORE[check.verdict] : GOAL_SCORE[goalVerdict(v)];
  };

  const meter = opts.meter;
  const registered: [ObservableGauge, ObservableCallback][] = [];
  const gauge = (name: string, description: string, cb: ObservableCallback) => {
    const g = meter.createObservableGauge(name, { description });
    g.addCallback(cb);
    registered.push([g, cb]);
  };
  gauge('flagsmith.experiment.lift', 'Relative lift vs control (Flagsmith)', observe((_m, v) => v.lift));
  gauge('flagsmith.experiment.ci_low', '95% credible interval low (Flagsmith)', observe((_m, v) => v.ciLow));
  gauge('flagsmith.experiment.ci_high', '95% credible interval high (Flagsmith)', observe((_m, v) => v.ciHigh));
  gauge('flagsmith.experiment.chance_to_win', 'Chance to beat control (Flagsmith)', observe((_m, v) => v.chanceToWin));
  gauge('flagsmith.experiment.verdict', '1 winning/pass, 0 inconclusive, -1 losing/fail (guardrails use the gate margin)', observe(verdictScore));
  gauge('flagsmith.experiment.results_age_seconds', 'Seconds since Flagsmith last computed the results', (result) => {
    if (latest?.asOf) result.observe(Math.max(0, (Date.now() - Date.parse(latest.asOf)) / 1000), { 'flagsmith.experiment.id': latest.experimentId });
  });

  void tick();
  const timer = setInterval(tick, opts.pollMs ?? 30_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    for (const [g, cb] of registered) g.removeCallback(cb);
  };
}
