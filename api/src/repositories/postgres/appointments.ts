import type { Appointment, BookingProvider, LinkedAppointment } from '../../domain/types.js';
import { BOOKING_PROVIDERS } from '../../domain/types.js';
import {
  AppointmentInvariantError,
  type AppointmentPage,
  type AppointmentRepository,
  type SaveAppointmentResult,
} from '../../repositories.js';
import { PersistenceError, type PgExecutor, type Tx } from './executor.js';

const CORRUPT = '22P02';

interface AppointmentRow {
  id: string;
  advisor_id: string;
  provider: string;
  provider_booking_id: string;
  provider_updated: Date | null;
  provider_etag: string | null;
  start_at: Date;
  end_at: Date;
  timezone: string;
  version: number;
  link: string;
  request_id: string | null;
  token_id: string | null;
  booking_status: string | null;
  confirmation_status: string | null;
  welcome_status: string | null;
  reason: string | null;
  provider_status: string | null;
}

const COLUMNS =
  'id, advisor_id, provider, provider_booking_id, provider_updated, provider_etag, start_at, end_at, timezone, version, link, request_id, token_id, booking_status, confirmation_status, welcome_status, reason, provider_status';

/** El estado del proveedor y del vínculo se validan al leer: una fila corrupta no llega al dominio. */
function toAppointment(row: AppointmentRow): Appointment {
  if (!(BOOKING_PROVIDERS as readonly string[]).includes(row.provider)) throw new PersistenceError(CORRUPT);
  const base = {
    id: row.id,
    advisorId: row.advisor_id,
    provider: row.provider as BookingProvider,
    providerBookingId: row.provider_booking_id,
    providerUpdated: row.provider_updated,
    providerEtag: row.provider_etag,
    startAtUTC: row.start_at,
    endAtUTC: row.end_at,
    timezone: row.timezone,
    version: row.version,
  };
  if (row.link === 'LINKED') {
    if (
      row.request_id === null ||
      row.token_id === null ||
      (row.booking_status !== 'BOOKED' && row.booking_status !== 'CANCELLED') ||
      (row.confirmation_status !== 'PENDING' && row.confirmation_status !== 'CONFIRMED') ||
      (row.welcome_status !== 'PENDING' && row.welcome_status !== 'SENT' && row.welcome_status !== 'FAILED')
    ) {
      throw new PersistenceError(CORRUPT);
    }
    return {
      ...base,
      link: 'LINKED',
      requestId: row.request_id,
      tokenId: row.token_id,
      bookingStatus: row.booking_status,
      confirmationStatus: row.confirmation_status,
      welcomeStatus: row.welcome_status,
    };
  }
  if (row.provider_status !== 'ACTIVE' && row.provider_status !== 'CANCELLED') throw new PersistenceError(CORRUPT);
  if (row.link === 'UNMATCHED') {
    if (row.reason !== 'NO_CODE' && row.reason !== 'CODE_NOT_RECOGNIZED' && row.reason !== 'AMBIGUOUS' && row.reason !== 'DUPLICATE_ACTIVE') {
      throw new PersistenceError(CORRUPT);
    }
    return { ...base, link: 'UNMATCHED', reason: row.reason, providerStatus: row.provider_status };
  }
  if (row.link === 'PENDING_VALIDATION' && row.reason === 'CREATED_MISSING') {
    return { ...base, link: 'PENDING_VALIDATION', reason: 'CREATED_MISSING', providerStatus: row.provider_status };
  }
  throw new PersistenceError(CORRUPT);
}

const isActiveLinked = (a: Appointment): a is LinkedAppointment => a.link === 'LINKED' && a.bookingStatus === 'BOOKED';

/**
 * Citas sobre PostgreSQL. Reglas de `save` idénticas a la memoria (ver `AppointmentRepository.save`):
 * inserción o actualización optimista, `conflict` antes que `duplicate-active`, identidad inmutable
 * y referencias del mismo asesor.
 *
 * Concurrencia SIN depender de nombres de restricción en los errores: cualquier operación que pueda
 * dejar una cita activa toma antes el bloqueo asesor `apptreq:<requestId>`, comprueba y escribe. Así
 * dos activas simultáneas dan `duplicate-active` (y no un 23505 indistinguible). El
 * `INSERT ... ON CONFLICT DO NOTHING` sin objetivo cubre la pareja (asesor, proveedor, id externo),
 * la clave primaria y el índice parcial: 0 filas es `conflict`. Los índices únicos son la red de seguridad.
 * Orden de bloqueos: `apptreq` y después las filas. Las horas llegan por parámetro.
 */
export class PgAppointmentRepository implements AppointmentRepository {
  constructor(private readonly db: PgExecutor) {}

  async getByProviderId(advisorId: string, provider: BookingProvider, providerBookingId: string): Promise<Appointment | undefined> {
    const r = await this.db.query<AppointmentRow>(
      `SELECT ${COLUMNS} FROM appointments WHERE advisor_id = $1 AND provider = $2 AND provider_booking_id = $3`,
      [advisorId, provider, providerBookingId],
    );
    const row = r.rows[0];
    return row && toAppointment(row);
  }

  async findActiveLinkedByRequest(requestId: string): Promise<LinkedAppointment | undefined> {
    const r = await this.db.query<AppointmentRow>(
      `SELECT ${COLUMNS} FROM appointments WHERE request_id = $1 AND link = 'LINKED' AND booking_status = 'BOOKED'`,
      [requestId],
    );
    const row = r.rows[0];
    return row && (toAppointment(row) as LinkedAppointment);
  }

  async save(appointment: Appointment, expectedVersion: number | null): Promise<SaveAppointmentResult> {
    return this.db.run(async (tx) => {
      // Primero el bloqueo de la solicitud (si la cita puede quedar activa): fija el orden de bloqueos.
      if (isActiveLinked(appointment)) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`apptreq:${appointment.requestId}`]);
      }
      return expectedVersion === null ? this.insert(tx, appointment) : this.update(tx, appointment, expectedVersion);
    });
  }

  private async insert(tx: Tx, a: Appointment): Promise<SaveAppointmentResult> {
    // Las referencias se validan primero: es un error de programación, no una carrera.
    if (a.link === 'LINKED') await this.assertReferences(tx, a);
    const taken = await tx.query(
      `SELECT 1 FROM appointments WHERE id = $1 OR (advisor_id = $2 AND provider = $3 AND provider_booking_id = $4)`,
      [a.id, a.advisorId, a.provider, a.providerBookingId],
    );
    if (taken.rows.length > 0) return 'conflict';
    if (isActiveLinked(a) && (await this.hasOtherActive(tx, a))) return 'duplicate-active';
    const inserted = await tx.query(
      `INSERT INTO appointments (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       ON CONFLICT DO NOTHING RETURNING id`,
      this.values(a),
    );
    return inserted.rows.length === 1 ? 'saved' : 'conflict';
  }

  private async update(tx: Tx, a: Appointment, expectedVersion: number): Promise<SaveAppointmentResult> {
    const found = await tx.query<AppointmentRow>(
      `SELECT ${COLUMNS} FROM appointments
        WHERE id = $1 AND advisor_id = $2 AND provider = $3 AND provider_booking_id = $4 FOR UPDATE`,
      [a.id, a.advisorId, a.provider, a.providerBookingId],
    );
    const row = found.rows[0];
    if (!row || row.version !== expectedVersion) return 'conflict'; // incluye la versión obsoleta tras esperar el bloqueo
    // Tipo de enlace, solicitud y token son identidad inmutable (error de invariante, sin datos).
    if (row.link !== a.link) throw new AppointmentInvariantError();
    if (a.link === 'LINKED' && (row.request_id !== a.requestId || row.token_id !== a.tokenId)) throw new AppointmentInvariantError();
    if (isActiveLinked(a) && (await this.hasOtherActive(tx, a))) return 'duplicate-active';
    // Solo columnas mutables: la identidad (asesor, pareja, enlace, solicitud, token) no se reescribe.
    await tx.query(
      `UPDATE appointments
          SET provider_updated = $2, provider_etag = $3, start_at = $4, end_at = $5, timezone = $6, version = $7,
              booking_status = $8, confirmation_status = $9, welcome_status = $10, reason = $11, provider_status = $12
        WHERE id = $1`,
      [
        a.id,
        a.providerUpdated,
        a.providerEtag,
        a.startAtUTC,
        a.endAtUTC,
        a.timezone,
        a.version,
        a.link === 'LINKED' ? a.bookingStatus : null,
        a.link === 'LINKED' ? a.confirmationStatus : null,
        a.link === 'LINKED' ? a.welcomeStatus : null,
        a.link === 'LINKED' ? null : a.reason,
        a.link === 'LINKED' ? null : a.providerStatus,
      ],
    );
    return 'saved';
  }

  /** Otra cita activa de la misma solicitud con distinto id (bajo el bloqueo `apptreq`). */
  private async hasOtherActive(tx: Tx, a: LinkedAppointment): Promise<boolean> {
    const r = await tx.query(
      `SELECT 1 FROM appointments WHERE request_id = $1 AND link = 'LINKED' AND booking_status = 'BOOKED' AND id <> $2`,
      [a.requestId, a.id],
    );
    return r.rows.length > 0;
  }

  /** Solicitud y token existen, son del asesor de la cita y el token pertenece a esa solicitud. */
  private async assertReferences(tx: Tx, a: LinkedAppointment): Promise<void> {
    const request = await tx.query<{ advisor_id: string }>('SELECT advisor_id FROM consultation_requests WHERE id = $1', [a.requestId]);
    const token = await tx.query<{ advisor_id: string; request_id: string }>('SELECT advisor_id, request_id FROM booking_tokens WHERE id = $1', [a.tokenId]);
    const r = request.rows[0];
    const t = token.rows[0];
    if (!r || !t || r.advisor_id !== a.advisorId || t.advisor_id !== a.advisorId || t.request_id !== a.requestId) {
      throw new AppointmentInvariantError();
    }
  }

  private values(a: Appointment): unknown[] {
    const linked = a.link === 'LINKED';
    return [
      a.id,
      a.advisorId,
      a.provider,
      a.providerBookingId,
      a.providerUpdated,
      a.providerEtag,
      a.startAtUTC,
      a.endAtUTC,
      a.timezone,
      a.version,
      a.link,
      linked ? a.requestId : null,
      linked ? a.tokenId : null,
      linked ? a.bookingStatus : null,
      linked ? a.confirmationStatus : null,
      linked ? a.welcomeStatus : null,
      linked ? null : a.reason,
      linked ? null : a.providerStatus,
    ];
  }

  /** Más recientes primero; paginación por posición (inicio, id), siempre dentro de un asesor. */
  async listByAdvisor(advisorId: string, page: AppointmentPage): Promise<Appointment[]> {
    if (!Number.isSafeInteger(page.limit) || page.limit < 0) throw new PersistenceError('22023');
    const after = page.after;
    const r = after
      ? await this.db.query<AppointmentRow>(
          `SELECT ${COLUMNS} FROM appointments
            WHERE advisor_id = $1 AND (start_at < $2 OR (start_at = $2 AND id < $3))
            ORDER BY start_at DESC, id DESC LIMIT $4`,
          [advisorId, new Date(after.startAtMs), after.id, page.limit],
        )
      : await this.db.query<AppointmentRow>(
          `SELECT ${COLUMNS} FROM appointments WHERE advisor_id = $1 ORDER BY start_at DESC, id DESC LIMIT $2`,
          [advisorId, page.limit],
        );
    return r.rows.map(toAppointment);
  }

  /** No canceladas que empiezan después de `from` (estricto), por (inicio, id) ascendente. */
  async listUpcomingActive(advisorId: string, from: Date): Promise<Appointment[]> {
    const r = await this.db.query<AppointmentRow>(
      `SELECT ${COLUMNS} FROM appointments
        WHERE advisor_id = $1 AND start_at > $2
          AND NOT ((link = 'LINKED' AND booking_status = 'CANCELLED') OR (link <> 'LINKED' AND provider_status = 'CANCELLED'))
        ORDER BY start_at ASC, id ASC`,
      [advisorId, from],
    );
    return r.rows.map(toAppointment);
  }
}
