import { context, diag, metrics, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { diagLogLevelFromString, W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { VERSION } from "./version.js";

export function startTelemetry() {
  const level = process.env.OTEL_LOG_LEVEL;
  if (level) {
    // stdout is reserved for MCP protocol frames.
    const write = (...args: unknown[]) => console.error(...args);
    diag.setLogger({ error: write, warn: write, info: write, debug: write, verbose: write },
      diagLogLevelFromString(level));
  }

  const resource = resourceFromAttributes({
    "service.name": "infracodebase-mcp",
    "service.version": VERSION,
  });
  const traces = new BasicTracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())],
  });
  const meters = new MeterProvider({
    resource,
    readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() })],
  });
  const manager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(manager);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(traces);
  metrics.setGlobalMeterProvider(meters);

  return {
    async shutdown() {
      try {
        await Promise.all([traces.shutdown(), meters.shutdown()]);
      } finally {
        manager.disable();
      }
    },
  };
}
