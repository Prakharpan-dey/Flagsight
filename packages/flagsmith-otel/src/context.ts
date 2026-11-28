import { AsyncLocalStorage } from 'node:async_hooks';
import type { Span } from '@opentelemetry/api';
import type { Evaluation } from './attributes.js';

/** Everything Flagsight remembers about one in-flight request. */
export interface RequestScope {
  /** The HTTP server span for this request (captured when the request starts). */
  serverSpan?: Span;
  /** Identity used for flag evaluation; guardrail events reuse it so Flagsmith can join them to exposures. */
  identity?: string;
  /** First evaluation per flag wins, matching Flagsmith's "first variation seen" exposure rule. */
  evaluations: Map<string, Evaluation>;
  startTime: number;
  error: boolean;
  /** Guards against recording a request twice (`finish` and `close` both fire for normal responses). */
  finalized: boolean;
}

const storage = new AsyncLocalStorage<RequestScope>();

export function createScope(serverSpan?: Span): RequestScope {
  return { serverSpan, evaluations: new Map(), startTime: performance.now(), error: false, finalized: false };
}

export function runWithScope<T>(scope: RequestScope, fn: () => T): T {
  return storage.run(scope, fn);
}

export function getScope(): RequestScope | undefined {
  return storage.getStore();
}

/** Where the HTTP server span is stashed on the incoming request object. */
export const SERVER_SPAN = Symbol.for('flagsight.serverSpan');

/**
 * Pass as `requestHook` to `@opentelemetry/instrumentation-http`. It stores the HTTP server span on
 * the request, so the middleware tags the right span even when Express middleware spans are active.
 *
 *   getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-http': { requestHook: flagsightHttpRequestHook } })
 */
export function flagsightHttpRequestHook(span: Span, request: unknown): void {
  if (request && typeof request === 'object') (request as Record<symbol, unknown>)[SERVER_SPAN] = span;
}
