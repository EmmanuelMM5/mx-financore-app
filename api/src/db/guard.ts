import { APP_ROLE, DB_NAMES, DEFAULT_SCHEMA, LOOPBACK_HOSTS, type DbConnectionConfig, type DbTarget } from './config.js';
import { MigrationError, type Queryable } from './errors.js';

/**
 * Guardia previa a cualquier operación con la base (FA-03 B1.1c). Dos capas:
 *  1. `assertConnectionAllowed` y `resolveSchema`: puras, antes de abrir ninguna conexión.
 *  2. `assertServerIdentity`: tras conectar, comprueba en el SERVIDOR que es la base, el rol, el
 *     puerto y la versión esperados, que la conexión es de loopback y que el rol no es superusuario.
 */

export const SCHEMA_SHAPE = /^[a-z_][a-z0-9_]{0,62}$/;
const TEMP_TEST_SCHEMA = /^ft_[0-9a-f]{12}$/;

/** Rechaza todo lo que no sea: host de loopback, rol `financore_app` y la base del destino. */
export function assertConnectionAllowed(config: DbConnectionConfig): void {
  if (!LOOPBACK_HOSTS.includes(config.host)) {
    throw new MigrationError('HOST_NOT_ALLOWED', 'Solo se permiten conexiones a localhost (127.0.0.1, localhost o ::1).');
  }
  if (config.database !== DB_NAMES[config.target]) {
    throw new MigrationError('DATABASE_NOT_ALLOWED', 'La base no corresponde al destino elegido.');
  }
  if (config.user !== APP_ROLE) {
    throw new MigrationError('ROLE_NOT_ALLOWED', `Solo se permite el rol ${APP_ROLE}.`);
  }
}

/**
 * Esquema destino. `financore` en ambas bases; solo la base de pruebas admite además esquemas
 * temporales `ft_<12 hex>` (las pruebas destructivas viven ahí y nunca en `financore` ni en dev).
 */
export function resolveSchema(target: DbTarget, requested: string | undefined): string {
  const schema = requested ?? DEFAULT_SCHEMA;
  if (!SCHEMA_SHAPE.test(schema)) throw new MigrationError('SCHEMA_NOT_ALLOWED', 'Nombre de esquema no válido.');
  if (schema === DEFAULT_SCHEMA) return schema;
  if (target === 'test' && TEMP_TEST_SCHEMA.test(schema)) return schema;
  throw new MigrationError('SCHEMA_NOT_ALLOWED', 'Esquema no permitido para este destino.');
}

export interface ServerIdentity {
  database: string;
  user: string;
  versionNum: number;
  port: number;
  serverAddress: string | null;
  superuser: boolean;
}

/** Comprueba la identidad real del servidor. Nada de lo devuelto es secreto. */
export async function assertServerIdentity(db: Queryable, config: DbConnectionConfig): Promise<ServerIdentity> {
  const result = await db.query(
    `SELECT current_database() AS database,
            current_user AS usr,
            current_setting('server_version_num')::int AS version_num,
            current_setting('port')::int AS port,
            host(inet_server_addr()) AS server_address,
            COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS superuser`,
  );
  const row = result.rows[0];
  if (!row) throw new MigrationError('IDENTITY_UNKNOWN', 'No se pudo verificar la identidad del servidor.');
  const identity: ServerIdentity = {
    database: String(row.database),
    user: String(row.usr),
    versionNum: Number(row.version_num),
    port: Number(row.port),
    serverAddress: row.server_address === null || row.server_address === undefined ? null : String(row.server_address),
    superuser: row.superuser === true,
  };
  if (identity.database !== DB_NAMES[config.target]) {
    throw new MigrationError('DATABASE_MISMATCH', 'El servidor reporta una base distinta de la esperada.');
  }
  if (identity.user !== APP_ROLE) throw new MigrationError('ROLE_MISMATCH', 'El servidor reporta un rol distinto del esperado.');
  if (identity.port !== config.port) throw new MigrationError('PORT_MISMATCH', 'El puerto del servidor no coincide con la configuración.');
  if (identity.versionNum < 180000 || identity.versionNum >= 190000) {
    throw new MigrationError('VERSION_NOT_SUPPORTED', 'Se requiere PostgreSQL 18.');
  }
  if (identity.superuser) {
    throw new MigrationError('ROLE_IS_SUPERUSER', 'El rol de la aplicación no debe ser superusuario.');
  }
  if (identity.serverAddress === null || !['127.0.0.1', '::1'].includes(identity.serverAddress)) {
    throw new MigrationError('SERVER_NOT_LOOPBACK', 'La conexión no es de loopback.');
  }
  return identity;
}
