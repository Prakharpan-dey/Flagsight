import { createHash } from 'node:crypto';
import type { ExperimentReport, MetricResult, VariantResult } from './results.js';
import type { SplitCheck } from './srm.js';

/**
 * The promotion gate: decides whether a variant may go to 100% based on its guardrail metrics.
 *
 * Flagsmith's Bayesian engine stays the judge: Flagsight never computes its own posterior. It applies a
 * tolerance margin to Flagsmith's 95% credible interval on lift (a non-inferiority test), plus checks
 * that stop a decision from being made on too little, too early, stale or broken data.
 */

/** A tolerance margin: a relative change (0.05 = 5% worse is acceptable), or an absolute one for rates. */
export type Margin = number | { absolute: number };

export type GuardrailVerdict = 'pass' | 'fail' | 'inconclusive' | 'insufficient';
export type GateStatus = 'pass' | 'fail' | 'undecidable' | 'srm' | 'error';

/** Exit codes used by `flagsight gate` and the GitHub Action. */
export const EXIT_CODES = { pass: 0, fail: 1, error: 2, undecidable: 3, srm: 4 } as const satisfies Record<GateStatus, number>;

export interface GateConfig {
  /** Each arm needs at least this many identities before any verdict. Required by `flagsight gate`. */
  minExposures?: number;
  /** The experiment must have run this long before any verdict (ms). Required by `flagsight gate`. */
  minRuntimeMs?: number;
  /** Results older than this are stale (ms). Default 2 hours. */
  maxAgeMs?: number;
  /** Margin for guardrails without their own. Default 5%. */
  defaultMargin?: Margin;
  /** Per-metric margins, keyed by the Flagsmith metric name. */
  margins?: Record<string, Margin>;
  /** A sample-ratio-mismatch p-value below this invalidates the experiment. Default 0.001. */
  srmThreshold?: number;
}

export interface GuardrailCheck {
  metric: string;
  variant: string;
  direction: string;
  margin: Margin;
  verdict: GuardrailVerdict;
  ciLow?: number;
  ciHigh?: number;
  /** One sentence explaining the verdict. */
  detail: string;
}

export interface GateResult {
  status: GateStatus;
  exitCode: number;
  experimentId: number;
  experimentName: string;
  asOf?: string;
  /** Why the status is what it is, most important first. */
  reasons: string[];
  /** Checks that could not run. They don't change the status, but a pass is weaker without them. */
  warnings: string[];
  checks: GuardrailCheck[];
}

export const DEFAULT_MARGIN = 0.05;
export const DEFAULT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_SRM_THRESHOLD = 0.001;
/** Flagsmith itself shows no result below 50 identities per arm; never go lower. */
export const FLAGSMITH_MIN_IDENTITIES = 50;

const isGuardrail = (direction: string) => direction === 'not_increase' || direction === 'not_decrease';

export const formatMargin = (m: Margin) =>
  typeof m === 'number' ? `${(m * 100).toFixed(m * 100 < 1 ? 1 : 0)}%` : `${(m.absolute * 100).toFixed(2)} points`;
const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

/** 45_000 → "45 s", 600_000 → "10 min", 7_200_000 → "2 h", 604_800_000 → "7 days". Rounds down, so it never overstates. */
export function formatDuration(ms: number): string {
  const [size, unit] = ms >= 2 * 86_400_000 ? [86_400_000, 'days'] : ms >= 2 * 3_600_000 ? [3_600_000, 'h'] : ms >= 60_000 ? [60_000, 'min'] : [1000, 's'];
  return `${Math.floor((ms / size) * 10) / 10} ${unit}`;
}

/**
 * Non-inferiority verdict for one guardrail and one variant.
 *
 * `interval` is Flagsmith's 95% credible interval on lift (variant / control − 1, not flipped for direction).
 * For "should not increase": PASS when the whole interval is at or below +δ, FAIL when it is entirely above
 * +δ, otherwise INCONCLUSIVE. "Should not decrease" mirrors it. An absolute margin is converted with the
 * control's value; when the control is zero the relative interval is meaningless, so the verdict is
 * INCONCLUSIVE rather than a guess.
 */
export function guardrailVerdict(
  direction: string,
  interval: { ciLow?: number; ciHigh?: number } | undefined,
  margin: Margin,
  controlValue?: number,
): { verdict: GuardrailVerdict; detail: string } {
  if (!interval || typeof interval.ciLow !== 'number' || typeof interval.ciHigh !== 'number' ||
      !Number.isFinite(interval.ciLow) || !Number.isFinite(interval.ciHigh)) {
    return { verdict: 'insufficient', detail: 'Flagsmith has not computed an interval yet' };
  }
  let delta: number;
  if (typeof margin === 'number') delta = margin;
  else if (controlValue && controlValue > 0) delta = margin.absolute / controlValue;
  else return { verdict: 'inconclusive', detail: 'control rate is 0, so an absolute margin cannot be checked yet; collect more exposures' };

  const { ciLow, ciHigh } = interval;
  const range = `95% interval [${pct(ciLow)}, ${pct(ciHigh)}]`;
  const sign = direction === 'not_decrease' ? '−' : '+';
  const limit = typeof margin === 'number'
    ? `${sign}${(delta * 100).toFixed(1)}%`
    : `${sign}${(delta * 100).toFixed(1)}% (${(margin.absolute * 100).toFixed(2)} points on control's ${((controlValue ?? 0) * 100).toFixed(2)}%)`;
  if (direction === 'not_decrease') {
    if (ciLow >= -delta) return { verdict: 'pass', detail: `${range} stays above ${limit}` };
    if (ciHigh < -delta) return { verdict: 'fail', detail: `${range} is entirely worse than ${limit}` };
    return { verdict: 'inconclusive', detail: `${range} straddles the ${limit} margin` };
  }
  if (ciHigh <= delta) return { verdict: 'pass', detail: `${range} stays below ${limit}` };
  if (ciLow > delta) return { verdict: 'fail', detail: `${range} is entirely worse than ${limit}` };
  return { verdict: 'inconclusive', detail: `${range} straddles the ${limit} margin` };
}

/** Goal metrics are reported, not gated: winning or losing only when the interval clears zero. */
export function goalVerdict(v: Pick<VariantResult, 'chanceToWin' | 'ciLow' | 'ciHigh'>): 'winning' | 'losing' | 'inconclusive' | 'collecting data' {
  if (v.chanceToWin === undefined || v.ciLow === undefined || v.ciHigh === undefined) return 'collecting data';
  const crossesZero = v.ciLow < 0 && v.ciHigh > 0;
  if (!crossesZero && v.chanceToWin > 0.95) return 'winning';
  if (!crossesZero && v.chanceToWin < 0.05) return 'losing';
  return 'inconclusive';
}

function marginFor(metric: MetricResult, config: GateConfig): Margin {
  return config.margins?.[metric.name] ?? config.defaultMargin ?? DEFAULT_MARGIN;
}

/**
 * Evaluate the gate for an experiment report. Precedence, most serious first:
 * error (no guardrails) → SRM → not decidable yet (too early, too few exposures, stale) → FAIL →
 * inconclusive or insufficient → PASS. "Too early" and "too few exposures" override FAIL on purpose:
 * a decision made before the planned point is a peek.
 */
export function evaluateGate(report: ExperimentReport, config: GateConfig = {}, now: Date = new Date()): GateResult {
  const base = { experimentId: report.experimentId, experimentName: report.name, asOf: report.asOf };
  const warnings: string[] = [];
  const done = (status: GateStatus, reasons: string[], checks: GuardrailCheck[] = []): GateResult =>
    ({ ...base, status, exitCode: EXIT_CODES[status], reasons, warnings, checks });

  const guardrails = report.metrics.filter((m) => isGuardrail(m.expectedDirection));
  if (guardrails.length === 0) {
    return done('error', ['the experiment has no guardrail metrics (expected direction "should not increase" or "should not decrease")']);
  }

  const checks: GuardrailCheck[] = [];
  for (const m of guardrails) {
    const margin = marginFor(m, config);
    if (m.variants.length === 0) {
      checks.push({ metric: m.name, variant: '(all)', direction: m.expectedDirection, margin, verdict: 'insufficient', detail: 'no results yet' });
      continue;
    }
    for (const v of m.variants) {
      const { verdict, detail } = guardrailVerdict(m.expectedDirection, v, margin, m.control?.mean);
      checks.push({ metric: m.name, variant: v.variant, direction: m.expectedDirection, margin, verdict, ciLow: v.ciLow, ciHigh: v.ciHigh, detail });
    }
  }

  const srmThreshold = config.srmThreshold ?? DEFAULT_SRM_THRESHOLD;
  if (typeof report.srmPValue !== 'number') {
    warnings.push(`the traffic split was not checked (sample ratio mismatch): ${report.split?.skipped ?? 'Flagsmith returned no value'}`);
  } else if (report.srmPValue < srmThreshold) {
    const p = report.srmPValue < 1e-15 ? '< 1e-15' : `= ${report.srmPValue.toPrecision(2)}`;
    const reasons = [`sample ratio mismatch (p ${p}, threshold ${srmThreshold}): the traffic split is broken, so no metric can be trusted`];
    if (report.split?.arms) reasons.push(`traffic: ${describeSplit(report.split.arms)}. If the split was changed while the experiment ran, start a new experiment`);
    return done('srm', reasons, checks);
  }

  const notYet: string[] = [];
  if (!report.asOf) notYet.push('Flagsmith has never computed results for this experiment');
  else {
    const ageMs = now.getTime() - Date.parse(report.asOf);
    const maxAge = config.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    if (ageMs > maxAge) notYet.push(`results are stale (computed ${formatDuration(ageMs)} ago, limit ${formatDuration(maxAge)}); run with --refresh`);
  }
  if (config.minRuntimeMs !== undefined) {
    if (!report.startedAt) notYet.push('the experiment start time is unknown, so the minimum runtime cannot be checked');
    else {
      const ranMs = now.getTime() - Date.parse(report.startedAt);
      if (ranMs < config.minRuntimeMs) {
        notYet.push(`the experiment has run for ${formatDuration(ranMs)} of the required ${formatDuration(config.minRuntimeMs)}`);
      }
    }
  }
  const minExposures = Math.max(config.minExposures ?? FLAGSMITH_MIN_IDENTITIES, FLAGSMITH_MIN_IDENTITIES);
  const smallest = smallestArm(guardrails);
  if (smallest === undefined || smallest.n < minExposures) {
    notYet.push(`each arm needs ${minExposures} identities; ${smallest ? `${smallest.arm} has ${smallest.n}` : 'no arm has data yet'}`);
  }
  if (notYet.length) return done('undecidable', notYet, checks);

  const failing = checks.filter((c) => c.verdict === 'fail');
  if (failing.length) {
    return done('fail', failing.map((c) => `${c.metric} (${c.variant}) is worse than its ${formatMargin(c.margin)} margin: ${c.detail}`), checks);
  }
  const open = checks.filter((c) => c.verdict === 'inconclusive' || c.verdict === 'insufficient');
  if (open.length) {
    return done('undecidable', open.map((c) => `${c.metric} (${c.variant}) is ${c.verdict}: ${c.detail}${widthHint(c)}`), checks);
  }
  return done('pass', ['every guardrail stays within its margin'], checks);
}

/** "control 765 (51.0%, expected 50%), one_click 735 (49.0%, expected 50%)" */
export function describeSplit(arms: NonNullable<SplitCheck['arms']>): string {
  const total = arms.reduce((sum, a) => sum + a.n, 0);
  const share = (x: number) => `${Number((x * 100).toFixed(2))}%`;
  return arms.map((a) => `${a.arm} ${a.n} (${total ? ((a.n / total) * 100).toFixed(1) : '0.0'}%, expected ${share(a.expectedShare)})`).join(', ');
}

function smallestArm(metrics: MetricResult[]): { arm: string; n: number } | undefined {
  let best: { arm: string; n: number } | undefined;
  for (const m of metrics) {
    const arms = [...(m.control ? [{ arm: 'control', n: m.control.n }] : []), ...m.variants.map((v) => ({ arm: v.variant, n: v.n }))];
    for (const a of arms) if (!best || a.n < best.n) best = a;
  }
  return best;
}

/** Tells the user how far the interval is from deciding, so INCONCLUSIVE is actionable. */
function widthHint(c: GuardrailCheck): string {
  if (c.ciLow === undefined || c.ciHigh === undefined) return '';
  const half = (c.ciHigh - c.ciLow) / 2;
  return ` (interval half-width ±${(half * 100).toFixed(1)}%; it narrows roughly with the square root of the sample size)`;
}

/** A stable fingerprint of the settings that affect a verdict, so a sticky FAIL is reset only by a config change. */
export function configHash(config: GateConfig): string {
  return createHash('sha256').update(canonical(config)).digest('hex').slice(0, 12);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
