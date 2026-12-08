import { diag } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { core, metrics, NodeSDK, resources, tracing } from "@opentelemetry/sdk-node";
import { VERSION } from "./version.js";

export function startTelemetry(): NodeSDK {
  const level = process.env.OTEL_LOG_LEVEL;
  if (level) {
    // The SDK's default diagnostic logger can use stdout. Route all levels
    // to stderr and suppress the SDK's logger setup during construction.
    const verbose = (...args: unknown[]) => console.error(...args);
    diag.setLogger({ error: verbose, warn: verbose, info: verbose, debug: verbose, verbose },
      core.diagLogLevelFromString(level));
  }
  delete process.env.OTEL_LOG_LEVEL;
  try {
    const sdk = new NodeSDK({
      resource: resources.resourceFromAttributes({
        "service.name": "infracodebase-mcp",
        "service.version": VERSION,
      }),
      autoDetectResources: false,
      textMapPropagator: new core.W3CTraceContextPropagator(),
      spanProcessors: [new tracing.BatchSpanProcessor(new OTLPTraceExporter())],
      metricReaders: [new metrics.PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() })],
      logRecordProcessors: [],
    });
    sdk.start();
    return sdk;
  } finally {
    if (level !== undefined) process.env.OTEL_LOG_LEVEL = level;
  }
}
