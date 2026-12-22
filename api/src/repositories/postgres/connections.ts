import type { CalendarConnection, ConnectionStatus, LeasedConnection } from '../../domain/types.js';
import type { CalendarConnectionRepository, LeaseRef, SyncPatch } from '../../repositories.js';
import { PersistenceError, type PgExecutor } from './executor.js';

const CORRUPT = '22P02';
const STATUSES: readonly string[] = ['ACTIVE', 'NEEDS_REAUTH', 'DISABLED'];

interface ConnectionRow {
  advisor_id: string;
  provider: string;
  calendar_id: string;
  status: string;
  connected_at: Date;
  sync_token: string | null;
  needs_full_sync: boolean;
  last_success_at: Date | null;
  consecutive_failures: number;
  lease_owner: string | null;
  lease_until: Date | null;
  lease_generation: string; // bigint llega como texto
}

const COLUMNS =
  'advisor_id, provider, calendar_id, status, connected_at, sync_token, needs_full_sync, last_success_at, consecutive_failures, lease_owner, lease_until, lease_generation';

/** La generación es bigint: solo se acepta un entero seguro (nunca se pierde precisión en silencio). */
function generationOf(raw: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new PersistenceError(CORRUPT);
  return n;
}

function toConnection(row: ConnectionRow): CalendarConnection {
  if (row.provider !== 'GOOGLE_CALENDAR' || !STATUSES.includes(row.status)) throw new PersistenceError(CORRUPT);
  if ((row.lease_owner === null) !== (row.lease_until === null)) throw new PersistenceError(CORRUPT);
  return {
    advisorId: row.advisor_id,
    provider: row.provider,
    calendarId: row.calendar_id,
    status: row.status as ConnectionStatus,
    connectedAt: row.connected_at,
    syncToken: row.sync_token,
    needsFullSync: row.needs_full_sync,
    lastSuccessAt: row.last_success_at,
    consecutiveFailures: row.consecutive_failures,
    lease:
      row.lease_owner === null || row.lease_until === null
        ? null
        : { owner: row.lease_owner, until: row.lease_until, generation: generationOf(row.lease_generation) },
  };
}

/**
 * Conexiones de calendario sobre PostgreSQL. Cada operación es UNA sentencia, atómica por sí misma.
 *
 * Fencing (decisión de diseño): la generación sube SOLO al adquirir y no se reutiliza jamás.
 * `commit` y `release` exigen propietario Y generación Y arrendamiento no liberado
 * (`lease_owner IS NOT NULL`). No comprueban caducidad: solo los titulares escriben la fila.
 * Todas las horas llegan por parámetro; ninguna consulta usa `now()` de la base.
 */
export class PgCalendarConnectionRepository implements CalendarConnectionRepository {
  constructor(private readonly db: PgExecutor) {}

  async get(advisorId: string): Promise<CalendarConnection | undefined> {
    const r = await this.db.query<ConnectionRow>(`SELECT ${COLUMNS} FROM calendar_connections WHERE advisor_id = $1`, [advisorId]);
    const row = r.rows[0];
    return row && toConnection(row);
  }

  async acquireLease(advisorId: string, owner: string, now: Date, until: Date): Promise<LeasedConnection | undefined> {
    const r = await this.db.query<ConnectionRow>(
      `UPDATE calendar_connections
          SET lease_owner = $2, lease_until = $4, lease_generation = lease_generation + 1
        WHERE advisor_id = $1 AND (lease_owner IS NULL OR lease_until <= $3)
        RETURNING ${COLUMNS}`,
      [advisorId, owner, now, until],
    );
    const row = r.rows[0];
    if (!row) return undefined;
    const connection = toConnection(row);
    if (connection.lease === null) throw new PersistenceError(CORRUPT);
    return connection as LeasedConnection;
  }

  /**
   * Parche con lista fija de columnas (sin SQL dinámico con datos): `undefined` deja el campo y
   * `null` lo anula (solo `syncToken`). Un parche vacío solo comprueba que el arrendamiento siga vigente.
   */
  async commit(advisorId: string, lease: LeaseRef, patch: SyncPatch): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE calendar_connections
          SET status               = CASE WHEN $4::boolean THEN $5 ELSE status END,
              sync_token           = CASE WHEN $6::boolean THEN $7 ELSE sync_token END,
              needs_full_sync      = CASE WHEN $8::boolean THEN $9 ELSE needs_full_sync END,
              last_success_at      = CASE WHEN $10::boolean THEN $11 ELSE last_success_at END,
              consecutive_failures = CASE WHEN $12::boolean THEN $13 ELSE consecutive_failures END
        WHERE advisor_id = $1 AND lease_owner = $2 AND lease_generation = $3`,
      [
        advisorId,
        lease.owner,
        lease.generation,
        patch.status !== undefined,
        patch.status ?? null,
        patch.syncToken !== undefined,
        patch.syncToken ?? null,
        patch.needsFullSync !== undefined,
        patch.needsFullSync ?? null,
        patch.lastSuccessAt !== undefined,
        patch.lastSuccessAt ?? null,
        patch.consecutiveFailures !== undefined,
        patch.consecutiveFailures ?? null,
      ],
    );
    return r.rowCount === 1;
  }

  /** Libera con el mismo filtro que `commit`; no toca la generación y repetirla no hace nada. */
  async release(advisorId: string, lease: LeaseRef): Promise<void> {
    await this.db.query(
      `UPDATE calendar_connections SET lease_owner = NULL, lease_until = NULL
        WHERE advisor_id = $1 AND lease_owner = $2 AND lease_generation = $3`,
      [advisorId, lease.owner, lease.generation],
    );
  }
}
