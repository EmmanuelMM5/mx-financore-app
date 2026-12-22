import pg from 'pg';
import { createPasswordProvider, type DbConnectionConfig } from './config.js';
import { MigrationError } from './errors.js';
import { assertConnectionAllowed, assertServerIdentity, resolveSchema } from './guard.js';

/**
 * Fábrica del pool de PostgreSQL (FA-03 B1.2). La usa `createRuntime` (B1.4) solo con destino dev.
 *
 * Garantías:
 *  - Antes de abrir nada pasa por `assertConnectionAllowed` (solo loopback, base del destino y
 *    rol `financore_app`) y `resolveSchema` (solo `financore` o, en pruebas, `ft_<12 hex>`).
 *  - `search_path` se fija explícito al esquema destino, sin `public`, en cada conexión.
 *  - `verifyPool` comprueba en el SERVIDOR base, rol, puerto, versión 18, que no sea superusuario
 *    y el `search_path` efectivo. Se llama al arrancar (B1.4) y en las pruebas.
 *  - La contraseña sale del lector propio de pgpass; nunca de la configuración, el entorno ni logs.
 *  - Tiempos máximos por sentencia y por transacción inactiva, para que una transacción colgada no
 *    retenga bloqueos.
 *  - Los errores del pool (conexiones inactivas que caen) se absorben sin imprimirse: el mensaje de
 *    `pg` puede contener datos de conexión.
 */

export interface PoolOptions {
  schema?: string;
  /** Conexiones máximas. Cloud Run escala por instancia: valores pequeños. */
  max?: number;
  statementTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_POOL_MAX = 5;
const MAX_POOL_MAX = 50;

export function createPool(config: DbConnectionConfig, options: PoolOptions = {}): pg.Pool {
  assertConnectionAllowed(config);
  const schema = resolveSchema(config.target, options.schema);
  const max = options.max ?? DEFAULT_POOL_MAX;
  if (!Number.isInteger(max) || max < 1 || max > MAX_POOL_MAX) {
    throw new RangeError(`max debe ser un entero entre 1 y ${MAX_POOL_MAX}.`);
  }

  const pool = new pg.Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: createPasswordProvider(config, options.env ?? process.env),
    ssl: false, // solo loopback: no hay tráfico de red que cifrar
    max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    application_name: 'financore-api',
    statement_timeout: options.statementTimeoutMs ?? 15_000,
    idle_in_transaction_session_timeout: options.idleInTransactionTimeoutMs ?? 15_000,
    options: `-c search_path=${quoteIdent(schema)},pg_temp`,
  });

  // Una conexión inactiva que muere emite 'error'. Sin manejador, Node terminaría el proceso; con
  // uno que imprimiera el mensaje, podría filtrar datos. Se absorbe: la próxima operación reconecta.
  pool.on('error', () => {});
  return pool;
}

/** Verifica el pool contra el servidor: identidad y `search_path` efectivo sin `public`. */
export async function verifyPool(pool: pg.Pool, config: DbConnectionConfig, schema: string): Promise<void> {
  const client = await pool.connect();
  try {
    await assertServerIdentity(client, config);
    const r = await client.query('SELECT current_schema() AS s, current_setting($1) AS sp, to_regnamespace($2) IS NOT NULL AS found', ['search_path', schema]);
    const row = r.rows[0] as { s: string | null; sp: string; found: boolean } | undefined;
    // Con un esquema inexistente, `current_schema()` cae en el esquema temporal: se distingue antes.
    if (row && !row.found) {
      throw new MigrationError('SCHEMA_MISSING', 'El esquema destino no existe. Aplica las migraciones con db:migrate antes de arrancar.');
    }
    if (!row || row.s !== schema || /\bpublic\b/.test(row.sp)) {
      throw new MigrationError('SEARCH_PATH_MISMATCH', 'El search_path de la conexión no es el esperado.');
    }
  } finally {
    client.release();
  }
}

/** Identificador entre comillas dobles para `-c search_path`. El nombre ya pasó `resolveSchema`. */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
