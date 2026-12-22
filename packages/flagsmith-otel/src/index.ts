export { instrumentFlagsmith, InstrumentedFlagsmith, identityBucket } from './instrument.js';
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
export {
  FlagsmithResultsClient,
  FlagsmithApiError,
  formatReport,
  parseReport,
  startResultsExporter,
  roleOf,
} from './results.js';
export type { ExperimentReport, ExperimentSummary, MetricResult, VariantResult, Role, ResultsClientOptions } from './results.js';
export {
  evaluateGate,
  guardrailVerdict,
  goalVerdict,
  configHash,
  formatMargin,
  EXIT_CODES,
  DEFAULT_MARGIN,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_SRM_THRESHOLD,
  FLAGSMITH_MIN_IDENTITIES,
} from './gate.js';
export type { GateConfig, GateResult, GateStatus, GuardrailCheck, GuardrailVerdict, Margin } from './gate.js';
export type { SplitCheck } from './srm.js';
export { loadConfig, parseConfig, parseMargin, parseDuration, ConfigError, CONFIG_FILES } from './config.js';
export type { FileConfig } from './config.js';
export { applyStickyState } from './state.js';
