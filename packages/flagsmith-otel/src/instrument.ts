import { metrics, trace, type Attributes, type Meter } from '@opentelemetry/api';
import {
  ATTR,
  EVALUATION_EVENT,
  PROVIDER_NAME,
  flagSpanAttribute,
  resolveEvaluation,
  type Evaluation,
  type FlagLike,
} from './attributes.js';
import { getScope, type RequestScope } from './context.js';
import { FlagsightMetrics, type MetricsOptions, type Outcome } from './metrics.js';

/** The subset of the Flagsmith Node SDK (`@flagsmith/nodejs` 9.1+) that Flagsight uses. */
export interface FlagsmithClientLike {
  getExperimentFlag(featureName: string, identifier: string, traits?: Record<string, unknown>): Promise<FlagLike>;
  trackExposureEvent(featureName: string, opts: { identifier: string; value?: unknown; traits?: Record<string, unknown>; metadata?: Record<string, unknown> }): void;
  trackEvent(event: string, opts?: { identifier?: string; value?: unknown; traits?: Record<string, unknown>; metadata?: Record<string, unknown> }): void;
  flushEvents?(): Promise<void>;
  close(timeoutMs?: number): Promise<void>;
}

export interface GuardrailOptions {
  /** Send guardrail events to Flagsmith for enrolled identities. Default true. */
  enabled?: boolean;
  /** Fraction of requests that send guardrail events (0–1). Default 1. Lower it in production to cut event volume. */
  sampleRate?: number;
  /** Event carrying request latency in ms. Attach a `mean` metric with expected direction `not_increase`. */
  latencyEvent?: string;
  /** Event sent when a request fails. Attach an `occurrence` metric with expected direction `not_increase`. */
  errorEvent?: string;
}

export interface FlagsightOptions extends MetricsOptions {
  /** Only these flags are attributed. Default: all flags. */
  flags?: string[];
  /** Environment name or key, recorded as `feature_flag.set.id`. */
  environment?: string;
  guardrails?: GuardrailOptions;
  meter?: Meter;
  /** Used for guardrail sampling; injectable for tests. */
  random?: () => number;
}

export interface RequestInfo {
  route: string;
  outcome: Outcome;
}

/**
 * Wraps a Flagsmith client. Flag evaluations made inside a request are attributed to that request's
 * telemetry, and each finished request is reported per variant and (optionally) as guardrail events.
 *
 * Only exposure points are instrumented: `getExperimentFlag` and `trackExposureEvent`. Call
 * `getExperimentFlag` where the user actually experiences the variant: it records an exposure.
 */
export class InstrumentedFlagsmith {
  readonly metrics: FlagsightMetrics;
  private readonly tracer = trace.getTracer('@flagsight/flagsmith-otel');
  private readonly allowed?: Set<string>;
  private readonly guardrails: Required<GuardrailOptions>;
  private readonly random: () => number;

  constructor(readonly client: FlagsmithClientLike, private readonly opts: FlagsightOptions = {}) {
    this.metrics = new FlagsightMetrics(opts.meter ?? metrics.getMeter('@flagsight/flagsmith-otel'), opts);
    this.allowed = opts.flags ? new Set(opts.flags) : undefined;
    this.guardrails = {
      enabled: opts.guardrails?.enabled ?? true,
      sampleRate: opts.guardrails?.sampleRate ?? 1,
      latencyEvent: opts.guardrails?.latencyEvent ?? 'guardrail_latency_ms',
      errorEvent: opts.guardrails?.errorEvent ?? 'guardrail_error',
    };
    this.random = opts.random ?? Math.random;
  }

  /** Same as the SDK call (evaluates the flag and records the exposure), plus attribution. */
  async getExperimentFlag(featureName: string, identifier: string, traits?: Record<string, unknown>): Promise<FlagLike> {
    const flag = await this.client.getExperimentFlag(featureName, identifier, traits);
    this.attribute(resolveEvaluation(featureName, flag), identifier);
    return flag;
  }

  /** Same as the SDK call, plus attribution. Use it at the point of display for flags evaluated elsewhere. */
  trackExposureEvent(featureName: string, opts: { identifier: string; value?: unknown; traits?: Record<string, unknown>; metadata?: Record<string, unknown> }): void {
    this.client.trackExposureEvent(featureName, opts);
    if (!opts.identifier) return;
    this.attribute(
      { flagKey: featureName, variant: String(opts.value ?? 'unknown'), inExperiment: true, reason: 'split' },
      opts.identifier,
    );
  }

  trackEvent(event: string, opts?: { identifier?: string; value?: unknown; traits?: Record<string, unknown>; metadata?: Record<string, unknown> }): void {
    this.client.trackEvent(event, opts);
  }

  flushEvents(): Promise<void> {
    return this.client.flushEvents?.() ?? Promise.resolve();
  }

  /** Sends buffered events. Call before the process exits, or events are lost. */
  close(timeoutMs?: number): Promise<void> {
    return this.client.close(timeoutMs);
  }

  private attribute(ev: Evaluation, identifier: string): void {
    if (this.allowed && !this.allowed.has(ev.flagKey)) return;

    const attrs: Attributes = {
      [ATTR.KEY]: ev.flagKey,
      [ATTR.VARIANT]: ev.variant,
      [ATTR.REASON]: ev.reason,
      [ATTR.PROVIDER]: PROVIDER_NAME,
      [ATTR.CONTEXT_ID]: identifier,
      [ATTR.IN_EXPERIMENT]: ev.inExperiment,
      ...(this.opts.environment ? { [ATTR.SET_ID]: this.opts.environment } : {}),
      ...(ev.experimentId !== undefined ? { [ATTR.EXPERIMENT_ID]: ev.experimentId } : {}),
    };
    // On the span where the evaluation happened, so it shows inline in the trace.
    trace.getActiveSpan()?.addEvent(EVALUATION_EVENT, attrs);
    this.metrics.recordEvaluation(ev);

    const scope = getScope();
    if (!scope) return;
    scope.identity ??= identifier;
    if (scope.evaluations.has(ev.flagKey)) return; // first variant seen wins
    scope.evaluations.set(ev.flagKey, ev);
    // On the request's server span, so TraceQL can filter whole requests by variant.
    (scope.serverSpan ?? trace.getActiveSpan())?.setAttribute(flagSpanAttribute(ev.flagKey), ev.variant);
  }

  /**
   * Report a finished request exactly once: per-variant metrics, then guardrail events to Flagsmith.
   * Called by the framework middleware; returns false if the request was already finalized.
   */
  finalizeRequest(scope: RequestScope, info: RequestInfo, now = performance.now()): boolean {
    if (scope.finalized) return false;
    scope.finalized = true;
    if (scope.evaluations.size === 0) return true;

    const durationMs = now - scope.startTime;
    for (const ev of scope.evaluations.values()) {
      this.metrics.recordRequest(ev, info.route, info.outcome, durationMs / 1000);
    }

    // Guardrails: only for identities enrolled in an experiment, and never for client aborts.
    const enrolled = [...scope.evaluations.values()].some((e) => e.inExperiment);
    const g = this.guardrails;
    if (!g.enabled || !enrolled || !scope.identity || info.outcome === 'aborted') return true;
    if (g.sampleRate < 1 && this.random() >= g.sampleRate) return true;
    this.client.trackEvent(g.latencyEvent, { identifier: scope.identity, value: Math.round(durationMs) });
    if (info.outcome === 'error') this.client.trackEvent(g.errorEvent, { identifier: scope.identity });
    return true;
  }
}

export function instrumentFlagsmith(client: FlagsmithClientLike, opts?: FlagsightOptions): InstrumentedFlagsmith {
  return new InstrumentedFlagsmith(client, opts);
}
