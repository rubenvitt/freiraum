import { serve } from '@hono/node-server'
import { API_VERSION, createApp } from './app.js'
import { loadConfig } from './config.js'
import { createDb } from './db/client.js'
import { migrate } from './db/migrate.js'
import { configureLogging, log, logFormatFrom } from './telemetry/log.js'
import { backgroundRun, startTelemetry } from './telemetry/tracing.js'

// Zuerst: Tracing (nur mit OTEL_EXPORTER_OTLP_ENDPOINT) und Log-Format.
const telemetry = startTelemetry(process.env, { version: API_VERSION })
configureLogging(logFormatFrom(process.env))
if (telemetry) log.info('Tracing an', { 'service.name': telemetry.serviceName })

const config = loadConfig()
const db = createDb(config.databaseUrl)

if (config.migrateOnStart) {
  const applied = await migrate(db)
  if (applied.length > 0) log.info(`Migrationen angewendet: ${applied.join(', ')}`)
}

const { app, auth, categorize } = createApp({ db, config })

const purge = setInterval(
  () =>
    backgroundRun('auth.purge_expired', () => auth.purgeExpired()).catch((err) =>
      log.error('Abgelaufene Sitzungen aufräumen fehlgeschlagen', err),
    ),
  60 * 60 * 1000,
)
purge.unref()

if (config.llm) {
  log.info(`LLM-Vorschläge mit ${config.llm.model} über ${new URL(config.llm.baseUrl).host}`)
  // Vorschläge nachholen, die am Modell gescheitert sind oder bei einem Neustart liegen blieben.
  let retrying = false
  const retryLlm = async () => {
    if (retrying) return
    retrying = true
    try {
      await backgroundRun('llm.retry_suggestions', async (span) => {
        const suggested = await categorize.retryLlmSuggestions()
        span.setAttribute('freiraum.llm.suggested', suggested)
      })
    } catch (err) {
      log.error('LLM-Vorschläge nachholen fehlgeschlagen', err)
    } finally {
      retrying = false
    }
  }
  void retryLlm()
  const retry = setInterval(retryLlm, 15 * 60 * 1000)
  retry.unref()
}

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  log.info(`Freiraum-Backend hört auf Port ${info.port} (RP-ID ${config.webauthn.rpId})`)
})

const shutdown = () => {
  server.close(async () => {
    await db.end({ timeout: 5 })
    // Offene Spans noch senden; ein nicht erreichbarer Empfänger hält das Beenden nicht auf.
    await telemetry?.shutdown().catch(() => {})
    process.exit(0)
  })
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
