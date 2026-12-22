import type { Consent, ConsentScope } from '../../domain/types.js';
import { CONSENT_SCOPES } from '../../domain/types.js';
import { ConsentInvariantError, type ConsentRepository, type GrantOutcome } from '../../repositories.js';
import { PersistenceError, type PgExecutor, type Tx } from './executor.js';

const CORRUPT = 'XX001';

interface ConsentRow {
  id: string;
  type: string;
  user_id: string;
  advisor_id: string;
  scope: string[];
  version: string;
  granted_at: Date;
  revoked_at: Date | null;
  revocation_reason: string | null;
  superseded_by: string | null;
}

const COLUMNS = 'id, type, user_id, advisor_id, scope, version, granted_at, revoked_at, revocation_reason, superseded_by';

function toConsent(row: ConsentRow): Consent {
  const reason = row.revocation_reason;
  if (
    row.type !== 'SHARE_WITH_ADVISOR' ||
    (reason !== null && reason !== 'USER_REQUEST' && reason !== 'SUPERSEDED') ||
    !Array.isArray(row.scope) ||
    row.scope.some((s) => !(CONSENT_SCOPES as readonly string[]).includes(s))
  ) {
    throw new PersistenceError(CORRUPT);
  }
  return {
    id: row.id,
    type: 'SHARE_WITH_ADVISOR',
    userId: row.user_id,
    advisorId: row.advisor_id,
    scope: row.scope as ConsentScope[],
    version: row.version,
    grantedAt: row.granted_at,
    revokedAt: row.revoked_at,
    revocationReason: reason,
    supersededBy: row.superseded_by,
  };
}

const sameScope = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((s) => b.includes(s));

/** Vigente = mismo usuario y asesor, aceptado hasta `now` y no revocado antes de `now`. */
const ACTIVE = 'user_id = $1 AND advisor_id = $2 AND granted_at <= $3 AND (revoked_at IS NULL OR revoked_at > $3)';

export class PgConsentRepository implements ConsentRepository {
  constructor(private readonly db: PgExecutor) {}

  async get(id: string): Promise<Consent | undefined> {
    const r = await this.db.query<ConsentRow>(`SELECT ${COLUMNS} FROM consents WHERE id = $1`, [id]);
    const row = r.rows[0];
    return row && toConsent(row);
  }

  async findActiveShare(userId: string, advisorId: string, now: Date): Promise<Consent | undefined> {
    const r = await this.db.query<ConsentRow>(`SELECT ${COLUMNS} FROM consents WHERE ${ACTIVE} LIMIT 1`, [userId, advisorId, now]);
    const row = r.rows[0];
    return row && toConsent(row);
  }

  /**
   * Una transacción. El bloqueo asesor por transacción sobre (usuario, asesor) serializa a los
   * concurrentes: así el resultado es determinista (un `created`, el resto `existing`) y no una
   * tormenta de violaciones del único parcial, que queda como red de seguridad.
   */
  async grantShare(consent: Consent, now: Date): Promise<{ consent: Consent; outcome: GrantOutcome }> {
    // Invariante del dominio: grantedAt es el momento real de aceptación. Nunca se ajusta; no se
    // abre ninguna transacción ni se toca la base.
    if (consent.grantedAt.getTime() > now.getTime()) throw new ConsentInvariantError();

    return this.db.run(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`consent:${consent.userId}:${consent.advisorId}`]);

      // El consentimiento a reemplazar es el único SIN revocar (lo garantiza el índice único parcial),
      // no el «vigente a la hora `now`»: con llamadas concurrentes y relojes distintos, esa consulta
      // podría devolver uno ya reemplazado y dejar dos sin revocar.
      const found = await tx.query<ConsentRow>(
        `SELECT ${COLUMNS} FROM consents WHERE user_id = $1 AND advisor_id = $2 AND revoked_at IS NULL FOR UPDATE`,
        [consent.userId, consent.advisorId],
      );
      const current = found.rows[0] && toConsent(found.rows[0]);
      if (current && current.version === consent.version && sameScope(current.scope, consent.scope)) {
        return { consent: current, outcome: 'existing' as const };
      }
      if (current) {
        // Primero se revoca el anterior (el único parcial lo exige) y luego se inserta el nuevo;
        // `superseded_by` es diferible y se valida al confirmar.
        await tx.query(
          "UPDATE consents SET revoked_at = $2, revocation_reason = 'SUPERSEDED', superseded_by = $3 WHERE id = $1",
          [current.id, now, consent.id],
        );
      }
      await insertConsent(tx, consent);
      return { consent: { ...consent, scope: [...consent.scope] }, outcome: 'created' as const };
    });
  }

  /**
   * Un UPDATE condicionado al usuario. Si no cambia ninguna fila se lee, también acotado al
   * usuario, para distinguir «ya revocado» (se devuelve igual, idempotente) de «ajeno o inexistente».
   */
  async revoke(id: string, userId: string, now: Date): Promise<Consent | undefined> {
    const updated = await this.db.query<ConsentRow>(
      `UPDATE consents SET revoked_at = $3, revocation_reason = 'USER_REQUEST'
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING ${COLUMNS}`,
      [id, userId, now],
    );
    if (updated.rows[0]) return toConsent(updated.rows[0]);
    const existing = await this.db.query<ConsentRow>(`SELECT ${COLUMNS} FROM consents WHERE id = $1 AND user_id = $2`, [id, userId]);
    const row = existing.rows[0];
    return row && toConsent(row);
  }
}

async function insertConsent(tx: Tx, c: Consent): Promise<void> {
  await tx.query(
    `INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at, revoked_at, revocation_reason, superseded_by)
     VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10)`,
    [c.id, c.type, c.userId, c.advisorId, c.scope, c.version, c.grantedAt, c.revokedAt, c.revocationReason, c.supersededBy],
  );
}
