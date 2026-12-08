/**
 * Datenbank-Spans. postgres.js meldet jede Abfrage auf dem Diagnosekanal `postgres:query`; ein
 * Abonnent daraus macht Client-Spans (Muster aus der README von postgres.js). Ohne Abonnent
 * meldet postgres.js nichts, ohne Tracing kostet das also nichts.
 *
 * `db.query.text` ist der gesendete SQL-Text mit Platzhaltern (`$1`, `$2`); die Werte
 * (`parameters`) gibt postgres.js nur mit `debug: true` heraus und sie landen nie am Span.
 * Fehler nur mit Code und Meldung, nicht mit `detail` (dort stünden Werte).
 */
import dc from 'node:diagnostics_channel'
import { type Span, SpanKind, SpanStatusCode } from '@opentelemetry/api'
import type { Db } from '../db/client.js'
import { tracer, withSpan } from './tracing.js'

interface QueryTrace {
  query?: string | null
  database?: string | null
  host?: string | null
  port?: number | null
  command?: string | null
  count?: number | null
  error?: (Error & { code?: string; severity?: string }) | null
}

const MAX_QUERY_TEXT = 4000

const queryText = (x: QueryTrace) =>
  x.query ? x.query.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_TEXT) : undefined

/** Abonniert den Kanal; die Rückgabe meldet wieder ab. */
export function traceQueries(): () => void {
  const spans = new WeakMap<object, Span>()
  const handlers = {
    start(x: QueryTrace) {
      spans.set(
        x,
        tracer().startSpan('postgresql', {
          kind: SpanKind.CLIENT,
          attributes: {
            'db.system.name': 'postgresql',
            ...(x.database ? { 'db.namespace': x.database } : {}),
          },
        }),
      )
    },
    end() {},
    asyncStart() {},
    error(x: QueryTrace) {
      const span = spans.get(x)
      const err = x.error
      if (!span || !err) return
      // Nur Typ und Meldung: `detail`, `query` und `parameters` des Fehlers bleiben draußen.
      span.addEvent('exception', {
        'exception.type': err.code ?? err.name,
        'exception.message': err.message,
      })
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
      span.setAttribute('error.type', err.code ?? err.name)
      if (err.severity && err.code) span.setAttribute('db.response.status_code', err.code)
    },
    asyncEnd(x: QueryTrace) {
      const span = spans.get(x)
      if (!span) return
      spans.delete(x)
      const text = queryText(x)
      if (text) span.setAttribute('db.query.text', text)
      if (x.command) {
        span.setAttribute('db.operation.name', x.command)
        span.updateName(x.command)
      }
      if (typeof x.count === 'number') span.setAttribute('db.response.returned_rows', x.count)
      if (x.host) span.setAttribute('server.address', x.host)
      if (typeof x.port === 'number') span.setAttribute('server.port', x.port)
      span.end()
    },
  }
  const channel = dc.tracingChannel('postgres:query')
  channel.subscribe(handlers as unknown as Parameters<typeof channel.subscribe>[0])
  return () => channel.unsubscribe(handlers as unknown as Parameters<typeof channel.subscribe>[0])
}

/**
 * Transaktionen als eigener Span, aktiv für den Rückruf: Die Abfragen darin hängen darunter.
 * (Der Kanal `postgres:transaction` reicht dafür nicht, er macht den Span nicht aktiv.)
 */
export function traceTransactions(db: Db): Db {
  const begin = db.begin.bind(db) as (...args: unknown[]) => Promise<unknown>
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'begin') return Reflect.get(target, prop, receiver)
      return (...args: unknown[]) =>
        withSpan(
          'transaction',
          { kind: SpanKind.INTERNAL, attributes: { 'db.system.name': 'postgresql' } },
          () => begin(...args),
        )
    },
  })
}
