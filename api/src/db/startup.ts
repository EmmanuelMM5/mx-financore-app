import type pg from 'pg';
import { assertKeyringRetainsUsableTokens, type HmacKeyring } from '../domain/booking-token.js';
import type { Repositories } from '../repositories.js';
import type { DbConnectionConfig } from './config.js';
import { MigrationError, sanitizeDbError } from './errors.js';
import { planMigrations, type Migration, type MigrationPlan } from './migrate.js';
import { verifyPool } from './pool.js';

/**
 * Verificación de arranque contra PostgreSQL (FA-03 B1.4). Es SOLO LECTURA y falla rápido: si algo
 * no cuadra, el servidor no llega a `listen`. Nunca aplica migraciones (eso es un paso aparte).
 *
 * Comprueba, en este orden:
 *  1. Identidad en el SERVIDOR (`verifyPool`): base, rol, puerto, PostgreSQL 18, no superusuario y
 *     `search_path` sin `public`.
 *  2. El esquema existe y las migraciones aplicadas son EXACTAMENTE las de los archivos locales: sin
 *     pendientes (incluida la 0002), sin checksum distinto y sin versiones desconocidas.
 *
 * Todos los errores son `MigrationError` con mensajes constantes: sin SQL, valores ni credenciales.
 */
export async function verifyStartup(
  pool: pg.Pool,
  config: DbConnectionConfig,
  schema: string,
  migrations: readonly Migration[],
): Promise<MigrationPlan> {
  try {
    await verifyPool(pool, config, schema);
    const client = await pool.connect();
    let plan: MigrationPlan;
    try {
      plan = await planMigrations(client, migrations, schema); // BEGIN READ ONLY ... ROLLBACK
    } finally {
      client.release();
    }
    if (!plan.schemaExists) {
      throw new MigrationError('SCHEMA_MISSING', 'El esquema destino no existe. Aplica las migraciones con db:migrate antes de arrancar.');
    }
    if (plan.pending.length > 0) {
      const versions = plan.pending.map((m) => String(m.version).padStart(4, '0')).join(', ');
      throw new MigrationError(
        'MIGRATION_PENDING',
        `Faltan migraciones por aplicar: ${versions}. Aplícalas con db:migrate antes de arrancar (el arranque nunca migra).`,
      );
    }
    return plan;
  } catch (error) {
    throw sanitizeDbError(error, 'Verificación de arranque');
  }
}

/**
 * Compatibilidad del llavero HMAC con los códigos de reserva vigentes (solo cuentas y versiones de clave,
 * nunca valores). Con llavero configurado es ESTRICTO: si retira una clave con códigos vigentes, lanza
 * error. Con el llavero intencionalmente deshabilitado devuelve una advertencia sanitizada si hay códigos
 * vigentes que no podrán validarse.
 */
export async function checkKeyring(repos: Repositories, keyring: HmacKeyring | null, now: Date): Promise<string[]> {
  if (keyring) {
    await assertKeyringRetainsUsableTokens(repos, keyring, now);
    return [];
  }
  const usable = await repos.bookingTokens.countUsableByKeyId(now);
  const total = Object.values(usable).reduce((sum, n) => sum + n, 0);
  return total > 0
    ? [`Aviso: hay ${total} código(s) de reserva vigentes que no podrán validarse porque el llavero HMAC está deshabilitado.`]
    : [];
}
