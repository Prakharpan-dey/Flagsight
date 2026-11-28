import { trace, type Span } from '@opentelemetry/api';
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { SERVER_SPAN, createScope, getScope, runWithScope } from './context.js';
import type { InstrumentedFlagsmith } from './instrument.js';
import type { Outcome } from './metrics.js';

export interface MiddlewareOptions {
  flagsmith: InstrumentedFlagsmith;
}

function routeOf(req: Request): string {
  const path = (req.route as { path?: unknown } | undefined)?.path;
  return typeof path === 'string' ? `${req.baseUrl ?? ''}${path}` : 'unmatched';
}

/**
 * Express middleware. Opens a per-request scope; flag evaluations made through the instrumented
 * client inside the request are attributed to it. It never evaluates flags itself.
 *
 *   app.use(flagsightMiddleware({ flagsmith }))
 *   ...routes...
 *   app.use(flagsightErrorHandler)   // before your own error handler
 */
export function flagsightMiddleware({ flagsmith }: MiddlewareOptions): RequestHandler {
  return (req, res, next) => {
    const serverSpan = ((req as unknown as Record<symbol, Span | undefined>)[SERVER_SPAN]) ?? trace.getActiveSpan();
    const scope = createScope(serverSpan);

    const finalize = (outcome: Outcome) => flagsmith.finalizeRequest(scope, { route: routeOf(req), outcome });
    res.once('finish', () => finalize(res.statusCode >= 500 || scope.error ? 'error' : 'ok'));
    // `close` also fires after a normal `finish`; the scope's `finalized` guard keeps it to one record.
    res.once('close', () => {
      if (!res.writableFinished) finalize('aborted');
    });

    runWithScope(scope, next);
  };
}

/** Marks the request as failed when a route throws, then passes the error on. */
export const flagsightErrorHandler: ErrorRequestHandler = (err, _req, _res, next) => {
  const scope = getScope();
  if (scope) scope.error = true;
  next(err);
};
