/**
 * Server-Log. Zwei Formate:
 *
 * - `text` (Standard ohne Tracing): wie bisher eine lesbare Zeile je Meldung.
 * - `json`: eine JSON-Zeile je Meldung mit `time`, `level`, `msg`, Feldern und, innerhalb eines
 *   Spans, `trace_id`/`span_id` (Grafana verlinkt darüber von Loki nach Tempo).
 *
 * `LOG_FORMAT` wählt ausdrücklich; ohne gilt `json`, sobald Tracing konfiguriert ist (dann
 * sammelt ohnehin ein Log-System), sonst `text`. So ändert sich für Installationen ohne Tracing
 * nichts.
 *
 * Datenschutz: Nie Beträge, Kontonamen, IBANs, Buchungstexte, Personennamen oder Tokens loggen.
 * Fehler gehen nur mit Name, Meldung und Stack hinaus, nicht mit Zusatzfeldern (Postgres legt
 * in `detail` Werte ab).
 */
import { trace } from '@opentelemetry/api'
import { tracesEndpoint } from './tracing.js'

type Env = Record<string, string | undefined>
export type LogFormat = 'text' | 'json'
type Level = 'info' | 'warn' | 'error'
type Fields = Record<string, string | number | boolean | null | undefined>

export function logFormatFrom(env: Env): LogFormat {
  const raw = env.LOG_FORMAT?.trim().toLowerCase()
  if (raw === 'json' || raw === 'text') return raw
  if (raw) throw new Error('Umgebungsvariable LOG_FORMAT muss json oder text sein')
  return tracesEndpoint(env) ? 'json' : 'text'
}

let format: LogFormat = 'text'
// Über console, damit Tests die Ausgabe wie bisher abfangen können.
let write: (level: Level, line: string) => void = (level, line) => {
  if (level === 'info') console.log(line)
  else console.error(line)
}

/** Format beim Start festlegen; `sink` ersetzt die Ausgabe (Tests). */
export function configureLogging(
  next: LogFormat,
  sink?: (level: Level, line: string) => void,
): void {
  format = next
  if (sink) write = sink
}

function errorFields(err: unknown): Record<string, string | undefined> {
  if (err instanceof Error) {
    return { 'error.type': err.name, 'error.message': err.message, 'error.stack': err.stack }
  }
  return { 'error.message': String(err) }
}

function emit(
  level: Level,
  msg: string,
  err: unknown,
  fields: Fields | undefined,
  stack = false,
): void {
  if (format === 'json') {
    const span = trace.getActiveSpan()?.spanContext()
    const record: Record<string, unknown> = {
      time: new Date().toISOString(),
      level,
      msg,
      ...fields,
      ...(err !== undefined ? errorFields(err) : {}),
    }
    if (span && trace.isSpanContextValid(span)) {
      record.trace_id = span.traceId
      record.span_id = span.spanId
    }
    write(level, JSON.stringify(record))
    return
  }
  const extra = fields
    ? Object.entries(fields)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => ` ${k}=${v}`)
        .join('')
    : ''
  let reason = ''
  if (err instanceof Error) reason = `: ${stack && err.stack ? err.stack : err.message}`
  else if (err !== undefined) reason = `: ${String(err)}`
  write(level, `${msg}${extra}${reason}`)
}

export const log = {
  info: (msg: string, fields?: Fields) => emit('info', msg, undefined, fields),
  warn: (msg: string, fields?: Fields) => emit('warn', msg, undefined, fields),
  /**
   * Mit `err` hängt die Meldung des Fehlers an der Zeile (JSON: Typ, Meldung und Stack; Text: den
   * Stack nur mit `stack`).
   */
  error: (msg: string, err?: unknown, fields?: Fields, options: { stack?: boolean } = {}) =>
    emit('error', msg, err, fields, options.stack),
}
