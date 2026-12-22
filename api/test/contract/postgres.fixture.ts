import type pg from 'pg';
import { createPool } from '../../src/db/pool.js';
import { applyMigrations, loadMigrations } from '../../src/db/migrate.js';
import { createPostgresRepositories } from '../../src/repositories/postgres/index.js';
import { connect, closeClient, newTempSchema, testConfig } from '../db/harness.js';
import type { ContractFixture } from './repositories.contract.js';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

/** Conexiones suficientes para los casos de concurrencia real del contrato (hasta 12 llamadas). */
const POOL_MAX = 14;

/**
 * Fixture de PostgreSQL para el contrato B1.0 (FA-03 B1.2).
 *
 * Cada prueba recibe un esquema temporal `ft_<12 hex>` NUEVO dentro de `financore_test`, con todas
 * las migraciones reales aplicadas, y un pool propio fijado a ese esquema (sin `public`). `dispose`
 * cierra el pool y borra SOLO el esquema que esta fixture creó.
 *
 * Los asesores y las conexiones se siembran con SQL directo en el esquema temporal: el contrato no
 * puede crearlos por las interfaces (alta de asesores queda fuera de B1.2; conexiones, en B1.3).
 */
export async function createPostgresFixture(): Promise<ContractFixture> {
  const schema = newTempSchema();
  const admin = await connect();
  await applyMigrations(admin, loadMigrations(MIGRATIONS_DIR), schema);
  await closeClient(admin);

  const pool: pg.Pool = createPool(testConfig(), { schema, max: POOL_MAX });
  return {
    repos: createPostgresRepositories(pool),

    async seedAdvisor({ id, tenantId }) {
      await pool.query(
        "INSERT INTO advisors (id, tenant_id, status, booking_config, contact_channels) VALUES ($1, $2, 'ACTIVE', NULL, ARRAY['EMAIL']::text[])",
        [id, tenantId],
      );
    },

    async seedConnection(c) {
      await pool.query(
        `INSERT INTO calendar_connections (advisor_id, provider, calendar_id, status, connected_at, sync_token, needs_full_sync, last_success_at, consecutive_failures)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [c.advisorId, c.provider, c.calendarId, c.status, c.connectedAt, c.syncToken, c.needsFullSync, c.lastSuccessAt, c.consecutiveFailures],
      );
    },

    supportsLegacyTokens: false, // key_id NOT NULL: no existen tokens heredados
    async seedLegacyToken() {
      throw new Error('PostgreSQL no admite tokens sin keyId (key_id NOT NULL).');
    },

    async dispose() {
      await pool.end().catch(() => undefined);
      // El esquema se borra al final de la ejecución con `dropOwnSchemas` (solo los registrados).
    },
  };
}
