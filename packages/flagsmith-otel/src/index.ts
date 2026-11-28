export { instrumentFlagsmith, InstrumentedFlagsmith } from './instrument.js';
export type { FlagsightOptions, GuardrailOptions, FlagsmithClientLike, RequestInfo } from './instrument.js';
export { flagsightMiddleware, flagsightErrorHandler } from './express.js';
export { flagsightHttpRequestHook, getScope, SERVER_SPAN } from './context.js';
export type { RequestScope } from './context.js';
export {
  ATTR,
  EVALUATION_EVENT,
  NOT_ENROLLED,
  DEFAULT_VARIANT,
  OTHER,
  flagSpanAttribute,
  resolveEvaluation,
} from './attributes.js';
export type { Evaluation, FlagLike } from './attributes.js';
export { FlagsightMetrics, DEFAULT_DURATION_BUCKETS } from './metrics.js';
export type { Outcome, MetricsOptions } from './metrics.js';
export { FlagsmithResultsClient, formatReport, startResultsExporter, verdictFor, roleOf } from './results.js';
export type { ExperimentReport, MetricResult, VariantResult, Verdict, Role } from './results.js';
