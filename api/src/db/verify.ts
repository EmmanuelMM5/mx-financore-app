import type { Queryable } from './errors.js';
import { sanitizeDbError } from './errors.js';
import { SCHEMA_SHAPE } from './guard.js';
import { planMigrations, type Migration } from './migrate.js';

export interface VerifyReport {
  schema: string;
  schemaExists: boolean;
  applied: number[];
  pending: number[];
  /** null = la tabla o la columna no existen todavía. */
  keyIdNotNull: boolean | null;
  /** null = no aplica (la columna no existe). Con `NOT NULL` siempre es 0. */
  tokensWithoutKeyId: number | null;
  problems: string[];
  ok: boolean;
}

/**
 * Verificación de SOLO LECTURA (`db:verify`): migraciones aplicadas frente a los archivos locales y estado de
 * `booking_tokens.key_id`. No es un `backfill`: en PostgreSQL `key_id` es `NOT NULL` desde 0001, así que no
 * puede haber códigos sin `keyId` y no hay nada que rellenar; el comando lo demuestra en vez de ocultarlo.
 * Todo corre en transacciones `READ ONLY`; ninguna sentencia escribe.
 */
export async function verifyDatabase(db: Queryable, migrations: readonly Migration[], schema: string): Promise<VerifyReport> {
  if (!SCHEMA_SHAPE.test(schema)) throw sanitizeDbError({ code: 'SCHEMA_SHAPE' }, 'Verificación');
  const plan = await planMigrations(db, migrations, schema); // BEGIN READ ONLY ... ROLLBACK
  let keyIdNotNull: boolean | null = null;
  let tokensWithoutKeyId: number | null = null;
  try {
    await db.query('BEGIN READ ONLY');
    const column = await db.query(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'booking_tokens' AND column_name = 'key_id'`,
      [schema],
    );
    const row = column.rows[0] as { is_nullable?: string } | undefined;
    if (row) {
      keyIdNotNull = row.is_nullable === 'NO';
      const count = await db.query(`SELECT count(*)::int AS n FROM "${schema}".booking_tokens WHERE key_id IS NULL`);
      tokensWithoutKeyId = Number((count.rows[0] as { n?: unknown } | undefined)?.n ?? 0);
    }
  } catch (error) {
    throw sanitizeDbError(error, 'Verificación');
  } finally {
    try {
      await db.query('ROLLBACK');
    } catch {
      // La conexión ya falló; nada que revertir.
    }
  }

  const problems: string[] = [];
  if (!plan.schemaExists) problems.push('El esquema destino no existe.');
  if (plan.pending.length > 0) {
    problems.push(`Migraciones pendientes: ${plan.pending.map((m) => String(m.version).padStart(4, '0')).join(', ')}.`);
  }
  if (plan.schemaExists && keyIdNotNull === null) problems.push('No existe booking_tokens.key_id.');
  if (keyIdNotNull === false) problems.push('booking_tokens.key_id admite NULL (debe ser NOT NULL).');
  if (tokensWithoutKeyId !== null && tokensWithoutKeyId > 0) problems.push(`Hay ${tokensWithoutKeyId} código(s) sin keyId.`);
  return {
    schema,
    schemaExists: plan.schemaExists,
    applied: plan.applied.map((m) => m.version),
    pending: plan.pending.map((m) => m.version),
    keyIdNotNull,
    tokensWithoutKeyId,
    problems,
    ok: problems.length === 0,
  };
}
