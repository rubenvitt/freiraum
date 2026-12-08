/**
 * Tracing mit OpenTelemetry (FREI-36). Aus, solange `OTEL_EXPORTER_OTLP_ENDPOINT` (oder
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) fehlt: Dann bleibt die API ein No-op, und die App sendet
 * nichts (lokal, Tests, CI, fremde Installationen).
 *
 * Datenschutz: Spans tragen nur Technisches (Route-Vorlage, Status, SQL-Text ohne Werte,
 * Anzahlen). Nie Beträge, Kontonamen, IBANs, Buchungstexte, Personennamen, Tokens oder Bodies.
 */
import {
  type Attributes,
  type Context,
  context,
  type Link,
  propagation,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  type SpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import { ApiError } from '../errors.js'
import { traceQueries } from './db.js'

type Env = Record<string, string | undefined>

export const DEFAULT_SERVICE_NAME = 'freiraum'

export interface Telemetry {
  serviceName: string
  /** Offene Spans senden und den Exporter schließen (beim Herunterfahren). */
  shutdown(): Promise<void>
}

/** Ziel für Traces aus der Umgebung; `null` = Tracing aus. */
export function tracesEndpoint(env: Env): string | null {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true') return null
  const specific = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()
  if (specific) return specific
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
  if (!base) return null
  return `${base.replace(/\/+$/, '')}/v1/traces`
}

/**
 * Tracing einschalten, falls konfiguriert; sonst `null` und nichts passiert. `processor` ersetzt
 * den OTLP-Export (Tests).
 */
export function startTelemetry(
  env: Env = process.env,
  options: { processor?: SpanProcessor; version?: string } = {},
): Telemetry | null {
  const url = tracesEndpoint(env)
  const processor =
    options.processor ??
    (url ? new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url }) }) : null)
  if (!processor) return null

  const serviceName = env.OTEL_SERVICE_NAME?.trim() || DEFAULT_SERVICE_NAME
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      'service.name': serviceName,
      ...(options.version ? { 'service.version': options.version } : {}),
    }),
    sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
    spanProcessors: [processor],
    spanLimits: { attributeValueLengthLimit: 8192 },
  })
  const contextManager = new AsyncLocalStorageContextManager().enable()
  context.setGlobalContextManager(contextManager)
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  trace.setGlobalTracerProvider(provider)
  const untraceQueries = traceQueries()

  return {
    serviceName,
    async shutdown() {
      untraceQueries()
      try {
        await provider.shutdown()
      } finally {
        trace.disable()
        propagation.disable()
        context.disable()
      }
    },
  }
}

export const tracer = () => trace.getTracer('freiraum')

/**
 * Fehler am Span festhalten: Ereignis `exception` und Status `error`. Fachliche Ablehnungen
 * (`ApiError` mit 4xx) sind keine Fehler des Dienstes und bleiben ohne Markierung.
 */
export function recordError(span: Span, err: unknown): void {
  if (err instanceof ApiError && err.status < 500) return
  if (err instanceof Error) {
    span.recordException(err)
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
  } else {
    span.recordException({ name: 'Error', message: String(err) })
    span.setStatus({ code: SpanStatusCode.ERROR })
  }
}

export interface SpanOptions {
  kind?: SpanKind
  attributes?: Attributes
  /** Eigener Trace statt Kind des aktiven Spans (Hintergrundläufe). */
  root?: boolean
  links?: Link[]
}

/**
 * `run` in einem aktiven Span ausführen. Wirft `run`, landet der Fehler am Span und wird
 * weitergeworfen.
 */
export async function withSpan<T>(
  name: string,
  options: SpanOptions,
  run: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer().startActiveSpan(name, options, async (span) => {
    try {
      return await run(span)
    } catch (err) {
      recordError(span, err)
      throw err
    } finally {
      span.end()
    }
  })
}

/**
 * Hintergrundlauf (Zeitgeber, Warteschlange) als eigener Trace. Ist beim Einreihen ein Span
 * aktiv (etwa der Import, der den Lauf ausgelöst hat), verweist der neue Trace per Link darauf.
 */
export function backgroundRun<T>(
  name: string,
  run: (span: Span) => Promise<T>,
  options: { attributes?: Attributes; trigger?: Context } = {},
): Promise<T> {
  const trigger = trace.getSpanContext(options.trigger ?? context.active())
  return withSpan(
    name,
    {
      kind: SpanKind.INTERNAL,
      root: true,
      attributes: options.attributes,
      links: trigger ? [{ context: trigger }] : [],
    },
    run,
  )
}

export { SpanKind, SpanStatusCode }
