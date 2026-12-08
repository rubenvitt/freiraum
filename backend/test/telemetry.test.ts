import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { OpenRouterCategorizer } from '../src/categorize/openrouter.js'
import { configureLogging, log, logFormatFrom } from '../src/telemetry/log.js'
import {
  backgroundRun,
  startTelemetry,
  type Telemetry,
  tracesEndpoint,
  withSpan,
} from '../src/telemetry/tracing.js'
import { setupTestApp } from './helpers/app.js'

describe('Tracing ausgeschaltet', () => {
  it('startet ohne OTEL_EXPORTER_OTLP_ENDPOINT keinen Exporter', () => {
    expect(startTelemetry({})).toBeNull()
    expect(startTelemetry({ OTEL_SERVICE_NAME: 'freiraum' })).toBeNull()
    expect(
      startTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x:4318', OTEL_SDK_DISABLED: 'true' }),
    ).toBeNull()
    // Die API bleibt ein No-op: Spans zeichnen nichts auf.
    const span = trace.getTracer('test').startSpan('x')
    expect(span.isRecording()).toBe(false)
    span.end()
  })

  it('leitet das Ziel aus der Umgebung ab', () => {
    expect(tracesEndpoint({})).toBeNull()
    expect(tracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-gateway:4318/' })).toBe(
      'http://otel-gateway:4318/v1/traces',
    )
    expect(
      tracesEndpoint({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://a:4318',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://b:4318/eigen',
      }),
    ).toBe('http://b:4318/eigen')
  })

  it('loggt ohne Tracing weiter als Text, mit Tracing als JSON', () => {
    expect(logFormatFrom({})).toBe('text')
    expect(logFormatFrom({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x:4318' })).toBe('json')
    expect(
      logFormatFrom({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x:4318', LOG_FORMAT: 'text' }),
    ).toBe('text')
    expect(logFormatFrom({ LOG_FORMAT: 'json' })).toBe('json')
    expect(() => logFormatFrom({ LOG_FORMAT: 'xml' })).toThrow(/LOG_FORMAT/)
  })
})

describe('Tracing eingeschaltet', () => {
  const exporter = new InMemorySpanExporter()
  let telemetry: Telemetry
  const { db, app, request } = setupTestApp()
  const lines: string[] = []

  beforeAll(() => {
    const started = startTelemetry({}, { processor: new SimpleSpanProcessor({ exporter }) })
    if (!started) throw new Error('Tracing sollte an sein')
    telemetry = started
    configureLogging('json', (_level, line) => lines.push(line))
  })
  afterEach(() => {
    exporter.reset()
    lines.length = 0
  })
  afterAll(async () => {
    configureLogging('text', (level, line) =>
      level === 'info' ? console.log(line) : console.error(line),
    )
    await telemetry.shutdown()
    await db.end()
  })

  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
  const parentId = '00f067aa0ba902b7'

  it('übernimmt traceparent und benennt den Span nach der Route', async () => {
    const traced = await app.request('/health', {
      headers: { traceparent: `00-${traceId}-${parentId}-01` },
    })
    expect(traced.status).toBe(200)
    const spans = exporter.getFinishedSpans()
    const server = spans.find((s) => s.kind === SpanKind.SERVER)
    expect(server?.name).toBe('GET /health')
    expect(server?.spanContext().traceId).toBe(traceId)
    expect(server?.parentSpanContext?.spanId).toBe(parentId)
    expect(server?.attributes['http.route']).toBe('/health')
    expect(server?.attributes['http.response.status_code']).toBe(200)
    const query = spans.find((s) => s.attributes['db.system.name'] === 'postgresql')
    expect(query?.kind).toBe(SpanKind.CLIENT)
    expect(query?.spanContext().traceId).toBe(traceId)
  })

  it('markiert fachliche Ablehnungen (4xx) nicht als Fehler', async () => {
    const res = await request('GET', '/v1/me')
    expect(res.status).toBe(401)
    const server = exporter.getFinishedSpans().find((s) => s.kind === SpanKind.SERVER)
    expect(server?.attributes['http.response.status_code']).toBe(401)
    expect(server?.status.code).not.toBe(SpanStatusCode.ERROR)
  })

  it('schreibt SQL ohne Werte an den Span und hängt Abfragen unter die Transaktion', async () => {
    await withSpan('test', {}, () =>
      db.begin(async (tx) => {
        await tx`select ${'geheimer-verwendungszweck'}::text as x`
      }),
    )
    const spans = exporter.getFinishedSpans()
    const transaction = spans.find((s) => s.name === 'transaction')
    const select = spans.find((s) => s.attributes['db.operation.name'] === 'SELECT')
    expect(select?.parentSpanContext?.spanId).toBe(transaction?.spanContext().spanId)
    expect(select?.attributes['db.query.text']).toBe('select $1::text as x')
    expect(JSON.stringify(spans.map((s) => [s.attributes, s.events]))).not.toContain('geheim')
  })

  it('hält Fehler als Ereignis exception und Status error fest', async () => {
    await expect(
      withSpan('kaputt', {}, async () => {
        throw new Error('kaputt')
      }),
    ).rejects.toThrow('kaputt')
    const span = exporter.getFinishedSpans().find((s) => s.name === 'kaputt')
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.events.map((e) => e.name)).toContain('exception')
  })

  it('startet Hintergrundläufe als eigenen Trace mit Link zum Auslöser', async () => {
    let trigger = ''
    await withSpan('auslöser', {}, async (span) => {
      trigger = span.spanContext().spanId
      await backgroundRun('hintergrund', async () => {})
    })
    const run = exporter.getFinishedSpans().find((s) => s.name === 'hintergrund')
    expect(run?.parentSpanContext).toBeUndefined()
    expect(run?.links[0]?.context.spanId).toBe(trigger)
  })

  it('macht aus dem LLM-Aufruf einen Client-Span ohne Buchungsdaten und reicht traceparent weiter', async () => {
    let headers: Record<string, string> = {}
    const llm = new OpenRouterCategorizer(
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-test-nicht-echt',
        model: 'beispiel/modell',
        timeoutMs: 200,
        zeroDataRetention: true,
      },
      {
        fetch: async (_url, init = {}) => {
          headers = init.headers as Record<string, string>
          return new Response('kaputt', { status: 502 })
        },
      },
    )
    await expect(
      llm.suggest({
        // Erfunden.
        transactions: [
          {
            bookingDate: '2026-11-02',
            amountCents: -4_250,
            counterpartyName: 'Supermarkt Beispiel',
            purpose: 'Einkauf',
          },
        ],
        options: [{ kind: 'umbuchung', potId: null, label: 'Umbuchung', groupName: null }],
      }),
    ).rejects.toThrow('HTTP 502')
    const span = exporter.getFinishedSpans().find((s) => s.kind === SpanKind.CLIENT)
    expect(span?.name).toBe('chat beispiel/modell')
    expect(span?.attributes['server.address']).toBe('openrouter.ai')
    expect(span?.attributes['http.response.status_code']).toBe(502)
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(headers.traceparent).toContain(span?.spanContext().traceId)
    const dump = JSON.stringify([span?.attributes, span?.events])
    expect(dump).not.toMatch(/Supermarkt|Einkauf|4250|42,50|sk-test/)
  })

  it('schreibt trace_id und span_id in JSON-Logzeilen', async () => {
    let ids = { traceId: '', spanId: '' }
    await withSpan('mit-log', {}, async (span) => {
      ids = span.spanContext()
      log.info('innen', { anzahl: 3 })
    })
    log.error('außen', new Error('fehler'))
    const [inner, outer] = lines.map((l) => JSON.parse(l))
    expect(inner).toMatchObject({
      level: 'info',
      msg: 'innen',
      anzahl: 3,
      trace_id: ids.traceId,
      span_id: ids.spanId,
    })
    expect(lines[0]).toContain(`"trace_id":"${ids.traceId}"`)
    expect(outer.trace_id).toBeUndefined()
    expect(outer['error.message']).toBe('fehler')
  })
})
