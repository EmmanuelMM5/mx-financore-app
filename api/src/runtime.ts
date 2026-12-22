import { fileURLToPath } from 'node:url';
import type { Config } from './config.js';
import { createPool, DEFAULT_POOL_MAX } from './db/pool.js';
import { loadDbConfig, type DbConnectionConfig } from './db/config.js';
import { MigrationError } from './db/errors.js';
import { resolveSchema } from './db/guard.js';
import { loadMigrations } from './db/migrate.js';
import { checkKeyring, verifyStartup } from './db/startup.js';
import type { Repositories } from './repositories.js';
import { createInMemoryRepositories } from './repositories/in-memory.js';
import { createPostgresRepositories } from './repositories/postgres/index.js';
import { systemClock } from './shared/clock.js';

/** Repositorios ya verificados y la forma de cerrarlos. `warnings` son avisos sanitizados para el arranque. */
export interface Runtime {
  repos: Repositories;
  warnings: string[];
  close(): Promise<void>;
}

/**
 * Solo para pruebas: `main.ts` nunca pasa opciones. Sin `dbConfig`, el destino es SIEMPRE financore_dev
 * (el destino de pruebas no se usa desde main.ts) y el esquema, `financore`.
 */
export interface RuntimeOptions {
  env?: NodeJS.ProcessEnv;
  dbConfig?: DbConnectionConfig;
  schema?: string;
  migrationsDir?: string;
  poolMax?: number;
  statementTimeoutMs?: number;
  now?: () => Date;
}

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

/**
 * Construye la persistencia elegida y la VERIFICA antes de que nadie escuche en un puerto.
 * Con `postgres`: pool con la guardia de B1.2, identidad y migraciones al día (`verifyStartup`) y
 * llavero compatible con los códigos vigentes. Si algo falla, cierra el pool y relanza el error
 * (siempre con mensaje constante). Nunca aplica migraciones.
 */
export async function createRuntime(config: Config, options: RuntimeOptions = {}): Promise<Runtime> {
  const now = options.now ?? (() => systemClock.now());

  if (config.persistence.kind === 'memory') {
    const repos = createInMemoryRepositories();
    return { repos, warnings: await checkKeyring(repos, config.bookingTokenKeyring, now()), close: async () => undefined };
  }

  const dbConfig = options.dbConfig ?? loadDbConfig(options.env ?? process.env, 'dev');
  const schema = resolveSchema(dbConfig.target, options.schema);
  const migrations = loadMigrations(options.migrationsDir ?? MIGRATIONS_DIR);
  const pool = createPool(dbConfig, {
    schema,
    max: options.poolMax ?? DEFAULT_POOL_MAX,
    ...(options.statementTimeoutMs === undefined ? {} : { statementTimeoutMs: options.statementTimeoutMs }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  try {
    await verifyStartup(pool, dbConfig, schema, migrations);
    const repos = createPostgresRepositories(pool);
    const warnings = await checkKeyring(repos, config.bookingTokenKeyring, now());
    let closing: Promise<void> | undefined;
    return { repos, warnings, close: () => (closing ??= pool.end()) };
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}

/**
 * Mensaje seguro para la salida de un error de arranque. Los errores de la base de datos y de
 * configuración tienen mensajes constantes; cualquier otro se reduce a su código de sistema o a su nombre.
 */
export function startupMessage(error: unknown): string {
  if (error instanceof MigrationError) return error.message;
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,30}$/.test(code)) return `Error de arranque (${code}).`;
  if (error instanceof Error && error.constructor === Error) return error.message; // configuración: mensajes constantes
  return `Error de arranque (${error instanceof Error ? error.name : 'desconocido'}).`;
}
