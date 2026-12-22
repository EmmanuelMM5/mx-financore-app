import type { BookingToken, BookingTokenRevocation } from '../../domain/types.js';
import type { BookingTokenRepository } from '../../repositories.js';
import { PersistenceError, type PgExecutor, type Tx } from './executor.js';

const CORRUPT = '22P02';
const STATUSES: readonly string[] = ['ACTIVE', 'LINKED', 'REVOKED'];
const REASONS: readonly string[] = ['REISSUED', 'CONSENT_REVOKED'];

interface TokenRow {
  id: string;
  request_id: string;
  user_id: string;
  advisor_id: string;
  hash: string;
  key_id: string;
  status: string;
  revoked_reason: string | null;
  issued_at: Date;
  expires_at: Date;
  linked_at: Date | null;
}

const COLUMNS = 'id, request_id, user_id, advisor_id, hash, key_id, status, revoked_reason, issued_at, expires_at, linked_at';

function toToken(row: TokenRow): BookingToken {
  if (!STATUSES.includes(row.status)) throw new PersistenceError(CORRUPT);
  if (row.revoked_reason !== null && !REASONS.includes(row.revoked_reason)) throw new PersistenceError(CORRUPT);
  return {
    id: row.id,
    requestId: row.request_id,
    userId: row.user_id,
    advisorId: row.advisor_id,
    hash: row.hash,
    keyId: row.key_id,
    status: row.status as BookingToken['status'],
    revokedReason: row.revoked_reason as BookingTokenRevocation | null,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    linkedAt: row.linked_at,
  };
}

/**
 * Tokens de reserva sobre PostgreSQL. Solo existe el HMAC (`hash`), nunca el código en claro.
 *
 * Concurrencia: `issue` toma un bloqueo asesor por solicitud (`tokreq:<id>`), así que dos emisiones
 * para la misma solicitud se serializan y siempre queda un solo token vigente (el único parcial
 * `booking_tokens_one_live_per_request` es la red de seguridad). Las revocaciones de varias filas
 * las bloquean en orden fijo (`ORDER BY id`) para no provocar interbloqueos entre sí.
 */
export class PgBookingTokenRepository implements BookingTokenRepository {
  constructor(private readonly db: PgExecutor) {}

  /**
   * Una transacción: revoca (`REISSUED`) el token vigente de la solicitud (`ACTIVE` o `LINKED`) e
   * inserta el nuevo. Si el `INSERT` falla (p. ej. hash repetido), el token anterior NO queda
   * revocado. No toca ninguna cita.
   */
  async issue(token: BookingToken): Promise<void> {
    if (token.keyId === undefined) throw new PersistenceError('23502'); // PostgreSQL no admite tokens sin keyId
    await this.db.run(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`tokreq:${token.requestId}`]);
      await tx.query(
        `UPDATE booking_tokens SET status = 'REVOKED', revoked_reason = 'REISSUED'
          WHERE request_id = $1 AND status IN ('ACTIVE', 'LINKED')`,
        [token.requestId],
      );
      await tx.query(
        `INSERT INTO booking_tokens (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          token.id,
          token.requestId,
          token.userId,
          token.advisorId,
          token.hash,
          token.keyId,
          token.status,
          token.revokedReason,
          token.issuedAt,
          token.expiresAt,
          token.linkedAt,
        ],
      );
    });
  }

  async findByHash(advisorId: string, hash: string): Promise<BookingToken | undefined> {
    const r = await this.db.query<TokenRow>(`SELECT ${COLUMNS} FROM booking_tokens WHERE advisor_id = $1 AND hash = $2`, [advisorId, hash]);
    const row = r.rows[0];
    return row && toToken(row);
  }

  /** `ACTIVE` y no caducados (`expires_at > now`), por versión de clave. */
  async countUsableByKeyId(now: Date): Promise<Record<string, number>> {
    const r = await this.db.query<{ key_id: string; n: string }>(
      `SELECT key_id, count(*) AS n FROM booking_tokens WHERE status = 'ACTIVE' AND expires_at > $1 GROUP BY key_id`,
      [now],
    );
    // fromEntries crea propiedades propias: un keyId como `__proto__` no altera el prototipo.
    return Object.fromEntries(r.rows.map((row) => [row.key_id, Number(row.n)]));
  }

  /**
   * `key_id` es NOT NULL en PostgreSQL: nunca hay tokens heredados que migrar, así que no cambia nada.
   * (La memoria sí admite tokens sin `keyId`; es la capacidad `supportsLegacyTokens` del contrato.)
   */
  async backfillLegacyKeyId(): Promise<number> {
    return 0;
  }

  async markLinked(id: string, now: Date): Promise<void> {
    await this.db.query(`UPDATE booking_tokens SET status = 'LINKED', linked_at = $2 WHERE id = $1 AND status = 'ACTIVE'`, [id, now]);
  }

  /**
   * Idempotente: revoca los `ACTIVE` o `LINKED` de ese usuario hacia ese asesor y conserva el motivo
   * de los ya revocados. Bloquea primero las filas en orden fijo y revalida el estado al actualizar.
   */
  async revokeByUserAndAdvisor(userId: string, advisorId: string, reason: BookingTokenRevocation): Promise<void> {
    await this.db.run(async (tx: Tx) => {
      const live = await tx.query<{ id: string }>(
        `SELECT id FROM booking_tokens WHERE user_id = $1 AND advisor_id = $2 AND status IN ('ACTIVE', 'LINKED') ORDER BY id FOR UPDATE`,
        [userId, advisorId],
      );
      if (live.rows.length === 0) return;
      await tx.query(
        `UPDATE booking_tokens SET status = 'REVOKED', revoked_reason = $2
          WHERE id = ANY($1::text[]) AND status IN ('ACTIVE', 'LINKED')`,
        [live.rows.map((row) => row.id), reason],
      );
    });
  }
}
