import type { Attributes, Counter, Histogram, Meter } from '@opentelemetry/api';
import { ATTR, OTHER, type Evaluation } from './attributes.js';

/** Dense between 100 ms and 600 ms so a ~350 ms regression gives an accurate p95. */
export const DEFAULT_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.6, 0.75, 1, 1.5, 2.5, 5,
];

export type Outcome = 'ok' | 'error' | 'aborted';

export interface MetricsOptions {
  durationBuckets?: number[];
  /** Extra variants per flag beyond this are reported as `__other__`. Default 10. */
  maxVariantsPerFlag?: number;
  /** Extra flags beyond this are ignored for metrics. Default 50. */
  maxFlags?: number;
}

/**
 * Per-variant RED metrics (rate, errors, duration).
 * Labels are bounded: flag key, variant, route, outcome. Never identity or raw values.
 */
export class FlagsightMetrics {
  private readonly duration: Histogram;
  private readonly requests: Counter;
  private readonly errors: Counter;
  private readonly evaluations: Counter;
  private readonly seen = new Map<string, Set<string>>();
  private readonly maxVariants: number;
  private readonly maxFlags: number;

  constructor(meter: Meter, opts: MetricsOptions = {}) {
    this.maxVariants = opts.maxVariantsPerFlag ?? 10;
    this.maxFlags = opts.maxFlags ?? 50;
    this.duration = meter.createHistogram('flagsmith.variant.request.duration', {
      unit: 's',
      description: 'Duration of requests that evaluated the flag, by variant',
      advice: { explicitBucketBoundaries: opts.durationBuckets ?? DEFAULT_DURATION_BUCKETS },
    });
    this.requests = meter.createCounter('flagsmith.variant.requests', {
      description: 'Requests that evaluated the flag, by variant and outcome',
    });
    this.errors = meter.createCounter('flagsmith.variant.errors', {
      description: 'Failed requests (5xx or exception) that evaluated the flag, by variant',
    });
    this.evaluations = meter.createCounter('flagsmith.evaluations', {
      description: 'Flag evaluations by variant and experiment enrolment',
    });
  }

  /** Returns the bounded variant label, or undefined if the flag is over the flag limit. */
  label(flagKey: string, variant: string): string | undefined {
    let variants = this.seen.get(flagKey);
    if (!variants) {
      if (this.seen.size >= this.maxFlags) return undefined;
      variants = new Set();
      this.seen.set(flagKey, variants);
    }
    if (variants.has(variant)) return variant;
    if (variants.size >= this.maxVariants) return OTHER;
    variants.add(variant);
    return variant;
  }

  recordEvaluation(ev: Evaluation): void {
    const variant = this.label(ev.flagKey, ev.variant);
    if (variant === undefined) return;
    this.evaluations.add(1, { [ATTR.KEY]: ev.flagKey, [ATTR.VARIANT]: variant, [ATTR.IN_EXPERIMENT]: ev.inExperiment });
  }

  recordRequest(ev: Evaluation, route: string, outcome: Outcome, durationSeconds: number): void {
    const variant = this.label(ev.flagKey, ev.variant);
    if (variant === undefined) return;
    const attrs: Attributes = {
      [ATTR.KEY]: ev.flagKey,
      [ATTR.VARIANT]: variant,
      [ATTR.ROUTE]: route,
      [ATTR.IN_EXPERIMENT]: ev.inExperiment,
    };
    this.requests.add(1, { ...attrs, [ATTR.OUTCOME]: outcome });
    // Client disconnects say nothing about the variant: count them, but keep them out of latency and errors.
    if (outcome === 'aborted') return;
    this.duration.record(durationSeconds, attrs);
    if (outcome === 'error') this.errors.add(1, attrs);
  }
}
