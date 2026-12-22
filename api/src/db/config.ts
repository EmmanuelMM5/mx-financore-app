import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { MigrationError } from './errors.js';

/**
 * Configuración de conexión a PostgreSQL (FA-03 B1.1c). Solo parámetros NO secretos: la contraseña
 * se lee de pgpass.conf (ver `createPasswordProvider`) y nunca pasa por el entorno, Git ni logs.
 */

export type DbTarget = 'dev' | 'test';

export const DB_NAMES: Readonly<Record<DbTarget, string>> = { dev: 'financore_dev', test: 'financore_test' };
export const APP_ROLE = 'financore_app';
export const DEFAULT_SCHEMA = 'financore';
export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '::1'];

export interface DbConnectionConfig {
  target: DbTarget;
  host: string;
  port: number;
  database: string;
  user: string;
}

/**
 * Lee host, puerto y rol. El puerto es OBLIGATORIO (no hay valor por omisión: una instalación
 * local puede usar uno no estándar y no debe adivinarse). La base la fija el destino; `PGDATABASE`
 * solo se acepta si coincide. Los errores nunca reproducen valores recibidos.
 */
export function loadDbConfig(env: NodeJS.ProcessEnv, target: DbTarget): DbConnectionConfig {
  const rawPort = env.PGPORT;
  if (rawPort === undefined || !/^\d{1,5}$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
    throw new MigrationError('CONFIG', 'PGPORT debe indicarse y ser un puerto válido (1 a 65535).');
  }
  const database = DB_NAMES[target];
  if (env.PGDATABASE !== undefined && env.PGDATABASE !== database) {
    throw new MigrationError('CONFIG', 'PGDATABASE no coincide con la base del destino elegido.');
  }
  return {
    target,
    host: env.PGHOST ?? '127.0.0.1',
    port: Number(rawPort),
    database,
    user: env.PGUSER ?? APP_ROLE,
  };
}

// ---------------------------------------------------------------------------------------------
// pgpass.conf
// ---------------------------------------------------------------------------------------------
// `pg` 8 solo lee pgpass si la contraseña es nula, lo marca como obsoleto (se elimina en pg 9) y,
// en Windows, no comprueba los permisos del archivo. Por eso se lee aquí con un lector propio y se
// entrega a `pg` como función asíncrona, que es la vía que `pg` recomienda.

export interface PgpassQuery {
  host: string;
  port: number;
  database: string;
  user: string;
}

/** Divide una línea `host:puerto:base:usuario:contraseña` respetando `\:` y `\\`. null si no tiene 5 campos. */
function splitPgpassLine(line: string): string[] | null {
  const fields: string[] = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (ch === '\\' && i + 1 < line.length) {
      current += line.charAt(++i);
    } else if (ch === ':') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields.length === 5 ? fields : null;
}

/** Primera entrada que coincide (como libpq). `*` es comodín. Devuelve undefined si no hay. */
export function findPgpassPassword(content: string, query: PgpassQuery): string | undefined {
  const wanted = [query.host, String(query.port), query.database, query.user];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const fields = splitPgpassLine(line);
    if (!fields) continue;
    const matches = wanted.every((value, i) => fields[i] === '*' || fields[i] === value);
    if (matches) return fields[4];
  }
  return undefined;
}

/** Ruta del archivo: PGPASSFILE, o %APPDATA%\postgresql\pgpass.conf (Windows) / ~/.pgpass. */
export function pgpassPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (env.PGPASSFILE) return env.PGPASSFILE;
  if (platform === 'win32') {
    if (!env.APPDATA) throw new MigrationError('CONFIG', 'APPDATA no está definida; indica PGPASSFILE.');
    return path.join(env.APPDATA, 'postgresql', 'pgpass.conf');
  }
  if (!env.HOME) throw new MigrationError('CONFIG', 'HOME no está definida; indica PGPASSFILE.');
  return path.join(env.HOME, '.pgpass');
}

/**
 * Proveedor de contraseña para `pg` (`password: () => Promise<string>`). Lee el archivo en el
 * momento de conectar. En POSIX exige permisos 0600 o más estrictos; en Windows `fs` no expone
 * ACL, así que NO puede verificarlo: queda como control manual documentado (README). Los errores
 * no incluyen la ruta ni el contenido.
 */
export function createPasswordProvider(
  query: PgpassQuery,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): () => Promise<string> {
  return async () => {
    const file = pgpassPath(env, platform);
    let content: string;
    try {
      if (platform !== 'win32') {
        const info = await stat(file);
        if ((info.mode & 0o077) !== 0) throw new Error('permisos');
      }
      content = await readFile(file, 'utf8');
    } catch {
      throw new MigrationError('CONFIG', 'No se pudo leer pgpass.conf (falta, o tiene permisos demasiado abiertos).');
    }
    const password = findPgpassPassword(content, query);
    if (password === undefined || password === '') {
      throw new MigrationError('CONFIG', 'pgpass.conf no tiene una entrada para esta conexión (host, puerto, base y rol).');
    }
    return password;
  };
}
