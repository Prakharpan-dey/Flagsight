/**
 * OpenTelemetry setup. Imported first by server.ts so auto-instrumentation patches http/express/undici
 * before they are loaded.
 */
import './env';
import { flagsightHttpRequestHook } from '@flagsight/flagsmith-otel';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';

const endpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4318').replace(/\/+$/, '');

export const otelSdk = new NodeSDK({
  resource: new Resource({ 'service.name': 'checkout-demo', 'deployment.environment': 'development' }),
  traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
  metricReader: new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
    exportIntervalMillis: 5000,
  }),
  instrumentations: [
    getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-net': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },
      // Lets Flagsight tag the HTTP server span itself, not whichever Express middleware span is active.
      '@opentelemetry/instrumentation-http': { requestHook: flagsightHttpRequestHook },
    }),
  ],
});

otelSdk.start();
