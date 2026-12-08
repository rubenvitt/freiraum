/**
 * Server-Span je eingehender Anfrage. Der Elternkontext kommt aus `traceparent` (Traefik). Der
 * Span heißt nach der Route-Vorlage (`POST /v1/accounts/:accountId/imports`), damit keine IDs im
 * Namen stehen; Pfad mit IDs, Query-String, Header und Bodies bleiben draußen.
 */
import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import type { MiddlewareHandler } from 'hono'
import { routePath } from 'hono/route'
import { recordError, tracer } from './tracing.js'

const headerGetter = {
  keys: (h: Headers) => [...h.keys()],
  get: (h: Headers, key: string) => h.get(key) ?? undefined,
}

export function traceRequests(): MiddlewareHandler {
  return async (c, next) => {
    const parent = propagation.extract(context.active(), c.req.raw.headers, headerGetter)
    const method = c.req.method
    const span = tracer().startSpan(
      method,
      {
        kind: SpanKind.SERVER,
        attributes: { 'http.request.method': method },
      },
      parent,
    )
    try {
      // Aktiver Span für alles darunter (Datenbank, LLM, Logs).
      await context.with(trace.setSpan(parent, span), next)
    } finally {
      const route = routePath(c, -1)
      if (route && route !== '*' && route !== '/*') {
        span.setAttribute('http.route', route)
        span.updateName(`${method} ${route}`)
      }
      const status = c.res.status
      span.setAttribute('http.response.status_code', status)
      if (c.error) recordError(span, c.error)
      if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
      span.end()
    }
  }
}
