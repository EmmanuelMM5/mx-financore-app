import type { ConsultationRequest, RequestStatus } from '../../domain/types.js';
import type { ConsultationRequestRepository, CreateRequestResult } from '../../repositories.js';
import { PersistenceError, type PgExecutor } from './executor.js';

const CORRUPT = 'XX001';
const STATUSES: readonly string[] = ['REQUESTED', 'CONTACT_PENDING', 'CONTACT_CONFIRMED', 'APPOINTMENT_SCHEDULED', 'ASSESSMENT_IN_PROGRESS', 'CLOSED'];

/** Nombre de la restricción que impide dos solicitudes abiertas del mismo usuario y asesor. */
export const OPEN_REQUEST_INDEX = 'consultation_requests_one_open_per_user_advisor';

interface RequestRow {
  id: string;
  opaque_folio: string;
  user_id: string;
  advisor_id: string;
  source: string;
  status: string;
  consent_id: string;
  created_at: Date;
}

const COLUMNS = 'r.id, r.opaque_folio, r.user_id, r.advisor_id, r.source, r.status, r.consent_id, r.created_at';

function toRequest(row: RequestRow): ConsultationRequest {
  if (!STATUSES.includes(row.status)) throw new PersistenceError(CORRUPT);
  return {
    id: row.id,
    opaqueFolio: row.opaque_folio,
    userId: row.user_id,
    advisorId: row.advisor_id,
    source: row.source,
    status: row.status as RequestStatus,
    consentId: row.consent_id,
    createdAt: row.created_at,
  };
}

export class PgConsultationRequestRepository implements ConsultationRequestRepository {
  constructor(private readonly db: PgExecutor) {}

  async get(id: string): Promise<ConsultationRequest | undefined> {
    const r = await this.db.query<RequestRow>(`SELECT ${COLUMNS} FROM consultation_requests r WHERE r.id = $1`, [id]);
    const row = r.rows[0];
    return row && toRequest(row);
  }

  /** Solo las del asesor, de la más reciente a la más antigua; el id desempata de forma estable. */
  async listByAdvisor(advisorId: string): Promise<ConsultationRequest[]> {
    const r = await this.db.query<RequestRow>(
      `SELECT ${COLUMNS} FROM consultation_requests r WHERE r.advisor_id = $1 ORDER BY r.created_at DESC, r.id DESC`,
      [advisorId],
    );
    return r.rows.map(toRequest);
  }

  async findByIdempotencyKey(userId: string, key: string): Promise<ConsultationRequest | undefined> {
    const r = await this.db.query<RequestRow>(
      `SELECT ${COLUMNS} FROM request_idempotency i JOIN consultation_requests r ON r.id = i.request_id
        WHERE i.user_id = $1 AND i.idem_key = $2`,
      [userId, key],
    );
    const row = r.rows[0];
    return row && toRequest(row);
  }

  /**
   * Una transacción, con la secuencia que exigen las claves foráneas y la concurrencia:
   *  1. Bloqueo asesor por transacción sobre (usuario, clave): serializa los reintentos con la
   *     MISMA clave, así que uno nunca se convierte en `active-duplicate`.
   *  2. Si la clave ya existe => `replayed` con la solicitud ORIGINAL (y su `createdAt` original).
   *  3. Inserta la solicitud. `ON CONFLICT DO NOTHING` sobre el único parcial => `active-duplicate`
   *     sin dejar nada guardado y sin abortar la transacción.
   *  4. Inserta la fila de idempotencia (la clave foránea exige que la solicitud ya exista).
   * Dos claves distintas del mismo usuario y asesor compiten por el único parcial: la segunda
   * espera al commit de la primera y recibe `active-duplicate`.
   */
  async create(request: ConsultationRequest, idempotencyKey: string): Promise<CreateRequestResult> {
    return this.db.run(async (tx): Promise<CreateRequestResult> => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`idem:${request.userId}:${idempotencyKey}`]);

      const prior = await tx.query<RequestRow>(
        `SELECT ${COLUMNS} FROM request_idempotency i JOIN consultation_requests r ON r.id = i.request_id
          WHERE i.user_id = $1 AND i.idem_key = $2`,
        [request.userId, idempotencyKey],
      );
      if (prior.rows[0]) return { kind: 'replayed', request: toRequest(prior.rows[0]) };

      // Serializa también a los que usan claves distintas para el mismo usuario y asesor, de modo
      // que el perdedor reciba un resultado limpio en vez de esperar a un conflicto del índice.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`open:${request.userId}:${request.advisorId}`]);

      const inserted = await tx.query<RequestRow>(
        `INSERT INTO consultation_requests AS r (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (user_id, advisor_id) WHERE status <> 'CLOSED' DO NOTHING
         RETURNING ${COLUMNS}`,
        [request.id, request.opaqueFolio, request.userId, request.advisorId, request.source, request.status, request.consentId, request.createdAt],
      );
      const row = inserted.rows[0];
      if (!row) return { kind: 'active-duplicate' };

      await tx.query('INSERT INTO request_idempotency (user_id, idem_key, request_id) VALUES ($1, $2, $3)', [
        request.userId,
        idempotencyKey,
        request.id,
      ]);
      return { kind: 'created', request: toRequest(row) };
    });
  }

  /** Un solo UPDATE: compara el estado y lo cambia a la vez. `created_at` no se toca. */
  async transition(id: string, from: readonly RequestStatus[], to: RequestStatus): Promise<ConsultationRequest | undefined> {
    const r = await this.db.query<RequestRow>(
      `UPDATE consultation_requests r SET status = $3 WHERE r.id = $1 AND r.status = ANY($2::text[]) RETURNING ${COLUMNS}`,
      [id, [...from], to],
    );
    const row = r.rows[0];
    return row && toRequest(row);
  }
}
