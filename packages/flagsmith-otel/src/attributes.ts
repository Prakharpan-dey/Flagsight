import { createHash } from 'node:crypto';

/**
 * Attribute names. The `feature_flag.*` names follow the OpenTelemetry semantic conventions for
 * feature flags (v1.45, status: development). Those conventions define the evaluation as a *log
 * record* event; Flagsight also records it as a span event so it shows inline in trace views.
 */
export const ATTR = {
  KEY: 'feature_flag.key',
  VARIANT: 'feature_flag.result.variant',
  REASON: 'feature_flag.result.reason',
  PROVIDER: 'feature_flag.provider.name',
  CONTEXT_ID: 'feature_flag.context.id',
  SET_ID: 'feature_flag.set.id',
  IN_EXPERIMENT: 'flagsmith.in_experiment',
  EXPERIMENT_ID: 'flagsmith.experiment.id',
  ROUTE: 'http.route',
  OUTCOME: 'flagsight.outcome',
} as const;

export const EVALUATION_EVENT = 'feature_flag.evaluation';
export const PROVIDER_NAME = 'flagsmith';

/** Span attribute set on the request's server span, one per flag: `flagsmith.flag.<key>.variant`. */
export const flagSpanAttribute = (flagKey: string) => `flagsmith.flag.${flagKey}.variant`;

/** Identity is outside the experiment's rollout. The SDK still buckets it into a variant, so we must not count it as one. */
export const NOT_ENROLLED = '__not_enrolled__';
/** The flag came from a default flag handler (Flagsmith unreachable or flag missing). */
export const DEFAULT_VARIANT = '__default__';
/** Cardinality guard bucket. */
export const OTHER = '__other__';

/** The parts of a Flagsmith Node SDK `Flag` / `DefaultFlag` that Flagsight reads. */
export interface FlagLike {
  enabled: boolean;
  value: unknown;
  isDefault?: boolean;
  variant?: string;
  reason?: string;
  experiment?: { id: number; name: string; inExperiment: boolean };
}

export interface Evaluation {
  flagKey: string;
  variant: string;
  inExperiment: boolean;
  reason: string;
  experimentId?: number;
}

/**
 * Turn an SDK flag into the variant label Flagsight attributes telemetry to.
 *
 * - Experiment flags: the variant key (`control` or a variation key) when the identity is enrolled,
 *   otherwise `__not_enrolled__` (the SDK buckets non-enrolled identities too, see ExperimentMetadata).
 * - Plain multivariate flags: the variant key.
 * - Plain boolean flags: `on` / `off`.
 * - Anything else: a short hash of the value, so raw (possibly sensitive) values never become labels.
 */
export function resolveEvaluation(flagKey: string, flag: FlagLike): Evaluation {
  const reason = normaliseReason(flag);
  if (flag.isDefault) return { flagKey, variant: DEFAULT_VARIANT, inExperiment: false, reason };

  const experiment = flag.experiment;
  const inExperiment = !!experiment?.inExperiment;
  let variant: string;
  if (experiment && !inExperiment) variant = NOT_ENROLLED;
  else if (flag.variant) variant = flag.variant;
  else if (flag.value === null || flag.value === undefined || flag.value === '') variant = flag.enabled ? 'on' : 'off';
  else variant = `v_${createHash('sha256').update(String(flag.value)).digest('hex').slice(0, 8)}`;

  return { flagKey, variant, inExperiment, reason, experimentId: experiment?.id };
}

/** `"SPLIT; weight=50.0"` → `"split"`, `"TARGETING_MATCH; segment=x"` → `"targeting_match"`. */
export function normaliseReason(flag: Pick<FlagLike, 'reason' | 'isDefault'>): string {
  if (flag.reason) return flag.reason.split(';')[0].trim().toLowerCase();
  return flag.isDefault ? 'default' : 'unknown';
}
