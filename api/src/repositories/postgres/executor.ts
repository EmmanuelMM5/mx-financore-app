import type pg from 'pg';
import { AppointmentInvariantError, ConsentInvariantError } from '../../repositories.js';

/**
 * Ejecutor de transacciones de los adaptadores PostgreSQL (FA-03 B1.2).
 *
 * - `run(fn)`: una transacción completa (BEGIN ... COMMIT); ante cualquier error hace ROLLBACK y
 *   vuelve a lanzar un `PersistenceError`, que SOLO lleva el SQLSTATE. Nunca el mensaje de `pg`
 *   (puede incluir valores, ids o nombres de restricciones).
 * - Reintenta únicamente la transacción COMPLETA ante `40001` (serialización) y `40P01` (bloqueo
 *   mutuo), con espera corta y acotada. Con el orden de bloqueo fijo de estos adaptadores no
 *   deberían ocurrir; es una red de seguridad, no el mecanismo de concurrencia.
 * - `query(sql, params)`: una sentencia suelta fuera de transacción explícita (lecturas y UPDATE
 *   atómicos de una sola sentencia).
 */

export class PersistenceError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`Error de persistencia (SQLSTATE ${code}).`);
    this.name = 'PersistenceError';
    this.code = code;
  }
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const RETRYABLE = new Set(['40001', '40P01']);
const MAX_ATTEMPTS = 4;

/** Código SQLSTATE de un error de `pg`, o `XX000` si no es reconocible. Nunca el mensaje. */
export function sqlState(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined;
  return typeof code === 'string' && SQLSTATE.test(code) ? code : 'XX000';
}

/** Código de sistema de red (ECONNREFUSED, ETIMEDOUT, EPIPE...) o fin de espera del pool, sin SQLSTATE. */
function isNetworkFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^E[A-Z0-9]{2,20}$/.test(code)) return true;
  // pg-pool no asigna código cuando se agota la espera por una conexión; el texto solo se compara, nunca se reenvía.
  return (error as { message?: unknown }).message === 'timeout exceeded when trying to connect';
}

/** SQLSTATE de un fallo de conexión: los errores de red sin SQLSTATE cuentan como `08006` (conexión caída). */
function connectionCode(error: unknown): string {
  const code = sqlState(error);
  return code === 'XX000' && isNetworkFailure(error) ? '08006' : code;
}

/**
 * ¿El fallo indica que la base no está disponible o está saturada (reintentar más tarde puede servir)?
 * Clases 08 (conexión), 53 (recursos), 57 (apagado, cancelación, tiempo de sentencia), 40001 y 40P01
 * (serialización e interbloqueo agotados) y 55P03 (bloqueo no disponible). El resto (23xxx integridad,
 * 42xxx programación, XX000 desconocido) NO es indisponibilidad: es un defecto.
 */
export function isUnavailableCode(code: string): boolean {
  return /^(08|53|57)/.test(code) || code === '40001' || code === '40P01' || code === '55P03';
}

export interface Tx {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: readonly unknown[]): Promise<pg.QueryResult<R>>;
}

/** Lo único que el ejecutor necesita del pool (permite probarlo con un doble determinista). */
export type PoolLike = Pick<pg.Pool, 'connect' | 'query'>;

export class PgExecutor {
  constructor(private readonly pool: PoolLike) {}

  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: readonly unknown[] = []): Promise<pg.QueryResult<R>> {
    try {
      return await this.pool.query<R>(sql, params as unknown[]);
    } catch (error) {
      throw new PersistenceError(connectionCode(error));
    }
  }

  /**
   * Cada intento adquiere un cliente NUEVO y lo libera exactamente una vez, en el `finally`
   * (único punto de liberación): con `true` si el ROLLBACK falló (conexión rota, se descarta) y
   * sin argumento en los demás casos. La espera previa a un reintento ocurre DESPUÉS de liberar.
   */
  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      let client: pg.PoolClient;
      try {
        client = await this.pool.connect();
      } catch (error) {
        throw new PersistenceError(connectionCode(error)); // sin cliente: nada que liberar
      }

      let discard = false;
      let failure: unknown;
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED'); // explícito: las reglas de bloqueo lo suponen
        const result = await fn({ query: (sql, params = []) => client.query(sql, params as unknown[]) as never });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        failure = error;
        // El ROLLBACK no debe ocultar el error original; si falla, la conexión se descarta.
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
      } finally {
        client.release(discard ? true : undefined);
      }

      // Solo se llega aquí por un fallo (el éxito retornó arriba). El cliente ya fue liberado.
      if (failure instanceof PersistenceError || failure instanceof ConsentInvariantError || failure instanceof AppointmentInvariantError) throw failure;
      const code = sqlState(failure);
      if (!RETRYABLE.has(code) || attempt >= MAX_ATTEMPTS) throw new PersistenceError(code);
      await new Promise((r) => setTimeout(r, 5 * attempt + Math.floor(Math.random() * 10)));
    }
  }
}
