import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { MigrationError, sanitizeDbError, type Queryable } from './errors.js';
import { SCHEMA_SHAPE } from './guard.js';

/**
 * Ejecutor de migraciones SQL versionadas (FA-03 B1.1c).
 *  - Archivos `migrations/NNNN_nombre.sql`, numeración contigua desde 0001.
 *  - Checksum SHA-256 (saltos de línea normalizados) guardado en `schema_migrations`: una
 *    migración ya aplicada que cambia aborta.
 *  - Cada migración corre en SU transacción junto con su fila en `schema_migrations`.
 *  - `pg_advisory_lock` de sesión, retenido en la MISMA conexión que aplica las migraciones.
 *  - `search_path` explícito (esquema destino, sin `public`).
 *  - Solo hacia adelante. Los errores se reducen al SQLSTATE: nunca SQL, valores ni credenciales.
 */

export interface Migration {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
}

export interface PendingMigration {
  version: number;
  name: string;
  checksum: string;
  /** Objetos que crea (tablas e índices), solo informativo para el resumen previo. */
  objects: string[];
}

export interface MigrationPlan {
  schema: string;
  schemaExists: boolean;
  /** Si el rol puede crear el esquema (o crear en él). Informativo en la simulación; bloquea al aplicar. */
  canCreate: boolean;
  applied: AppliedMigration[];
  pending: PendingMigration[];
}

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export function normalizeSql(sql: string): string {
  return sql.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

export function checksumOf(sql: string): string {
  return createHash('sha256').update(normalizeSql(sql), 'utf8').digest('hex');
}

const stripComments = (sql: string): string => sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');

const FORBIDDEN: readonly (readonly [RegExp, string])[] = [
  [/\bconcurrently\b/i, 'CONCURRENTLY no se permite: la migración corre dentro de una transacción'],
  [/\bpublic\s*\./i, 'no se permite referirse a public: el esquema lo fija el ejecutor'],
  [/\bsearch_path\b/i, 'no se permite cambiar search_path: lo fija el ejecutor'],
  [/\bcreate\s+schema\b/i, 'el esquema lo crea el ejecutor'],
  [/^\s*(begin|commit|rollback|start\s+transaction)\b/im, 'las transacciones las gestiona el ejecutor'],
  [/\b(drop\s+(table|schema|database)|truncate)\b/i, 'las operaciones destructivas requieren autorización separada'],
];

/** Problemas de una migración según las reglas del ejecutor. Vacío = correcta. */
export function lintMigrationSql(sql: string): string[] {
  const body = stripComments(sql);
  return FORBIDDEN.filter(([pattern]) => pattern.test(body)).map(([, message]) => message);
}

/** Lee y valida el directorio: nombres, numeración contigua desde 1, sin duplicados y reglas de lint. */
export function loadMigrations(dir: string): Migration[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const migrations: Migration[] = [];
  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match) throw new MigrationError('MIGRATION_NAME', `Nombre de migración no válido: ${file}`);
    const sql = readFileSync(path.join(dir, file), 'utf8');
    const problems = lintMigrationSql(sql);
    if (problems.length > 0) throw new MigrationError('MIGRATION_LINT', `${file}: ${problems.join('; ')}`);
    migrations.push({ version: Number(match[1]), name: match[2] as string, sql, checksum: checksumOf(sql) });
  }
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new MigrationError('MIGRATION_NUMBERING', 'La numeración de migraciones debe ser contigua desde 0001, sin huecos ni duplicados.');
    }
  });
  return migrations;
}

/** Tablas e índices que crea una migración, para el resumen previo. */
export function summarizeObjects(sql: string): string[] {
  const objects: string[] = [];
  const pattern = /^\s*create\s+(?:unique\s+)?(table|index)\s+(?:if\s+not\s+exists\s+)?([a-z_][a-z0-9_]*)/gim;
  for (const m of stripComments(sql).matchAll(pattern)) objects.push(`${(m[1] as string).toLowerCase()} ${m[2] as string}`);
  return objects;
}

/** Clave del bloqueo asesor, derivada del esquema (esquemas distintos no se bloquean entre sí). */
export function migrationLockKey(schema: string): string {
  const digest = createHash('sha256').update(`financore:migrate:${schema}`, 'utf8').digest();
  return BigInt.asIntN(64, digest.readBigUInt64BE(0)).toString();
}

function quoteSchema(schema: string): string {
  if (!SCHEMA_SHAPE.test(schema)) throw new MigrationError('SCHEMA_NOT_ALLOWED', 'Nombre de esquema no válido.');
  return `"${schema}"`;
}

/** Verifica que lo aplicado es un prefijo contiguo de los archivos y que ningún checksum cambió. */
export function verifyApplied(applied: readonly AppliedMigration[], migrations: readonly Migration[]): void {
  applied.forEach((row, i) => {
    if (row.version !== i + 1) throw new MigrationError('APPLIED_NOT_CONTIGUOUS', 'Las migraciones aplicadas no son un prefijo contiguo.');
    const file = migrations.find((m) => m.version === row.version);
    if (!file) throw new MigrationError('APPLIED_UNKNOWN', 'Hay una migración aplicada que ya no existe en los archivos.');
    if (file.checksum !== row.checksum || file.name !== row.name) {
      throw new MigrationError('CHECKSUM_MISMATCH', `La migración ${String(row.version).padStart(4, '0')} ya aplicada fue modificada; se aborta sin tocar nada.`);
    }
  });
}

async function schemaExists(db: Queryable, schema: string): Promise<boolean> {
  const r = await db.query('SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS found', [schema]);
  return r.rows[0]?.found === true;
}

async function readApplied(db: Queryable, schema: string): Promise<AppliedMigration[]> {
  const reg = await db.query('SELECT to_regclass($1) IS NOT NULL AS found', [`${quoteSchema(schema)}.schema_migrations`]);
  if (reg.rows[0]?.found !== true) return [];
  const r = await db.query(`SELECT version, name, checksum FROM ${quoteSchema(schema)}.schema_migrations ORDER BY version`);
  return r.rows.map((row) => ({ version: Number(row.version), name: String(row.name), checksum: String(row.checksum) }));
}

/**
 * Simulación: SOLO LECTURA (transacción `READ ONLY`, sin bloqueo, sin escrituras). Devuelve lo que
 * se aplicaría. Es el modo por omisión del comando.
 */
export async function planMigrations(db: Queryable, migrations: readonly Migration[], schema: string): Promise<MigrationPlan> {
  quoteSchema(schema);
  try {
    await db.query('BEGIN READ ONLY');
    const exists = await schemaExists(db, schema);
    const applied = exists ? await readApplied(db, schema) : [];
    verifyApplied(applied, migrations);
    const privilege = exists
      ? await db.query("SELECT has_schema_privilege(current_user, $1, 'CREATE') AS ok", [schema])
      : await db.query("SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS ok");
    const pending = migrations
      .filter((m) => m.version > applied.length)
      .map((m) => ({ version: m.version, name: m.name, checksum: m.checksum, objects: summarizeObjects(m.sql) }));
    return { schema, schemaExists: exists, canCreate: privilege.rows[0]?.ok === true, applied, pending };
  } catch (error) {
    throw sanitizeDbError(error, 'Simulación de migraciones');
  } finally {
    try {
      await db.query('ROLLBACK');
    } catch {
      // La conexión ya falló; nada que revertir.
    }
  }
}

const CREATE_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version    integer PRIMARY KEY CHECK (version >= 1),
  name       text NOT NULL,
  checksum   text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

/**
 * Aplica las migraciones pendientes. `db` DEBE ser una única conexión dedicada (no un pool): el
 * bloqueo asesor de sesión y las transacciones viven en ella. Una segunda ejecución concurrente
 * espera el bloqueo y, al obtenerlo, ya no encuentra nada pendiente.
 */
export async function applyMigrations(
  db: Queryable,
  migrations: readonly Migration[],
  schema: string,
): Promise<{ appliedNow: number[] }> {
  const quoted = quoteSchema(schema);
  const key = migrationLockKey(schema);
  const appliedNow: number[] = [];
  let locked = false;
  try {
    await db.query('SELECT pg_advisory_lock($1::bigint)', [key]);
    locked = true;

    if (!(await schemaExists(db, schema))) await db.query(`CREATE SCHEMA ${quoted}`);
    await db.query(`SET search_path TO ${quoted}, pg_temp`);
    await db.query(CREATE_MIGRATIONS_TABLE);

    const applied = await readApplied(db, schema);
    verifyApplied(applied, migrations);

    for (const migration of migrations.filter((m) => m.version > applied.length)) {
      const label = `Migración ${String(migration.version).padStart(4, '0')}`;
      await db.query('BEGIN');
      try {
        await db.query("SET LOCAL lock_timeout = '10s'");
        await db.query(migration.sql);
        await db.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
          migration.version,
          migration.name,
          migration.checksum,
        ]);
        await db.query('COMMIT');
        appliedNow.push(migration.version);
      } catch (error) {
        try {
          await db.query('ROLLBACK');
        } catch {
          // La conexión ya falló; el servidor revierte al cerrarla.
        }
        throw sanitizeDbError(error, label);
      }
    }
    return { appliedNow };
  } catch (error) {
    throw sanitizeDbError(error, 'Aplicación de migraciones');
  } finally {
    if (locked) {
      try {
        await db.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
      } catch {
        // Si la conexión murió, el servidor libera el bloqueo de sesión.
      }
    }
  }
}
