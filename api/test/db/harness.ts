import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createPasswordProvider, loadDbConfig, type DbConnectionConfig } from '../../src/db/config.js';
import { assertConnectionAllowed, assertServerIdentity, resolveSchema } from '../../src/db/guard.js';

/**
 * Arnés de pruebas contra PostgreSQL REAL (FA-03 B1.1c, C3).
 *
 * Salvaguardas (cada una verificada antes de tocar nada):
 *  - Solo el destino `test` (base financore_test), host de loopback y rol financore_app: pasa por la
 *    misma guardia que el comando de migraciones (incluida la verificación en el servidor).
 *  - Solo crea esquemas `ft_<12 hex>` propios, y solo borra los que ESTA ejecución creó. Nunca
 *    toca `financore`, `public` ni esquemas ajenos (aunque empiecen con `ft_`).
 *  - Nunca imprime contraseñas, cadenas de conexión ni mensajes originales de la base.
 */

const envFile = fileURLToPath(new URL('../../.env.local', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

/** Hay configuración de pruebas si se definió PGPORT (variable no secreta). Si no, se omiten con aviso. */
export const DB_TESTS_CONFIGURED = Boolean(process.env.PGPORT);

let cached: DbConnectionConfig | undefined;
export function testConfig(): DbConnectionConfig {
  if (!cached) {
    const config = loadDbConfig(process.env, 'test');
    assertConnectionAllowed(config);
    cached = config;
  }
  return cached;
}

function newClient(config: DbConnectionConfig): pg.Client {
  const client = new pg.Client({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: createPasswordProvider(config),
    ssl: false,
    connectionTimeoutMillis: 5000,
    application_name: 'financore-db-tests',
  });
  // Una conexión terminada a propósito emite 'error'; sin manejador tumbaría el proceso.
  client.on('error', () => undefined);
  return client;
}

const open = new Set<pg.Client>();
const createdSchemas = new Set<string>();

/** Conexión nueva, verificada contra el servidor. `schema` fija el search_path (sin public). */
export async function connect(schema?: string): Promise<pg.Client> {
  const config = testConfig();
  const client = newClient(config);
  await client.connect();
  open.add(client);
  try {
    await assertServerIdentity(client, config);
    if (schema !== undefined) {
      if (!createdSchemas.has(schema)) throw new Error('Esquema que no creó esta ejecución.');
      await client.query(`SET search_path TO "${resolveSchema('test', schema)}", pg_temp`);
    }
  } catch (error) {
    await closeClient(client);
    throw error;
  }
  return client;
}

export async function closeClient(client: pg.Client): Promise<void> {
  open.delete(client);
  await client.end().catch(() => undefined);
}

/** Nombre de un esquema temporal nuevo (aún no existe). Queda registrado como propio. */
export function newTempSchema(): string {
  const name = resolveSchema('test', `ft_${randomBytes(6).toString('hex')}`);
  createdSchemas.add(name);
  return name;
}

/** Elimina SOLO esquemas registrados por esta ejecución. */
export async function dropOwnSchemas(): Promise<void> {
  for (const client of [...open]) await closeClient(client);
  if (createdSchemas.size === 0) return;
  const config = testConfig();
  const client = newClient(config);
  await client.connect();
  try {
    await assertServerIdentity(client, config);
    for (const schema of createdSchemas) {
      resolveSchema('test', schema); // revalida la forma ft_<12 hex>
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    createdSchemas.clear();
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** ¿Existe el esquema? (lectura del catálogo). */
export async function schemaExists(client: pg.Client, schema: string): Promise<boolean> {
  const r = await client.query('SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS found', [schema]);
  return r.rows[0]?.found === true;
}
