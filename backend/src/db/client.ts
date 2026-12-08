import postgres, { type Sql } from 'postgres'
import { traceTransactions } from '../telemetry/db.js'

export type Db = Sql

export function createDb(databaseUrl: string): Db {
  return traceTransactions(
    postgres(databaseUrl, {
      max: 10,
      onnotice: () => {},
      // Datenbank läuft in UTC; Zeitpunkte sind überall timestamptz.
      connection: { TimeZone: 'UTC' },
    }),
  )
}
