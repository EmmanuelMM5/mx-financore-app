import type { Repositories } from '../repositories.js';
import { requireAdvisor, type AuthContext } from '../shared/auth.js';
import { invalidRequest } from '../shared/errors.js';
import { OPAQUE_ID_PATTERN } from '../shared/ids.js';
import type { Appointment, CalendarConnection } from './types.js';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * Cursor opaco de posición (inicio y id de la última cita entregada). No contiene datos
 * personales y solo se usa dentro del asesor autenticado: un cursor ajeno no cruza asesores
 * porque la consulta siempre se limita a `advisorId`.
 */
export const encodeCursor = (startAtMs: number, id: string): string =>
  Buffer.from(JSON.stringify({ t: startAtMs, i: id })).toString('base64url');

function decodeCursor(raw: string): { startAtMs: number; id: string } {
  if (!CURSOR_PATTERN.test(raw)) throw invalidRequest('Cursor inválido.');
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const { t, i } = parsed as { t?: unknown; i?: unknown };
    if (typeof t === 'number' && Number.isSafeInteger(t) && typeof i === 'string' && OPAQUE_ID_PATTERN.test(i)) {
      return { startAtMs: t, id: i };
    }
  } catch {
    // se trata abajo como cursor inválido
  }
  throw invalidRequest('Cursor inválido.');
}

export interface ListQuery {
  cursor?: unknown;
  limit?: unknown;
}

function parseQuery(query: ListQuery): { after: ReturnType<typeof decodeCursor> | null; limit: number } {
  const extra = Object.keys(query).filter((key) => key !== 'cursor' && key !== 'limit');
  if (extra.length > 0) throw invalidRequest('Parámetros no permitidos.');
  let limit = DEFAULT_PAGE_SIZE;
  if (query.limit !== undefined) {
    if (typeof query.limit !== 'string' || !/^\d{1,3}$/.test(query.limit)) throw invalidRequest('limit inválido.');
    limit = Number(query.limit);
    if (limit < 1 || limit > MAX_PAGE_SIZE) throw invalidRequest(`limit debe estar entre 1 y ${MAX_PAGE_SIZE}.`);
  }
  if (query.cursor !== undefined && typeof query.cursor !== 'string') throw invalidRequest('Cursor inválido.');
  return { after: query.cursor === undefined ? null : decodeCursor(query.cursor), limit };
}

/** Estado visible. Solo una cita `LINKED` puede ser `BOOKED`; el resto nunca lo es. */
function visibleStatus(a: Appointment): 'BOOKED' | 'CANCELLED' | 'ACTIVE_UNVERIFIED' | 'CANCELLED_UNVERIFIED' {
  if (a.link === 'LINKED') return a.bookingStatus === 'BOOKED' ? 'BOOKED' : 'CANCELLED';
  return a.providerStatus === 'ACTIVE' ? 'ACTIVE_UNVERIFIED' : 'CANCELLED_UNVERIFIED';
}

/**
 * Citas del asesor autenticado, con paginación por cursor. Respuesta mínima: horas, estado,
 * motivo y folio (solo si está vinculada). Sin datos del invitado ni identificadores del
 * proveedor, y nunca respuestas de cuestionarios.
 */
export async function listAdvisorAppointments(repos: Repositories, auth: AuthContext, query: ListQuery) {
  const advisor = requireAdvisor(auth);
  const { after, limit } = parseQuery(query);
  const rows = await repos.appointments.listByAdvisor(advisor.advisorId, { after, limit: limit + 1 });
  const page = rows.slice(0, limit);

  const items = await Promise.all(
    page.map(async (a) => ({
      id: a.id,
      link: a.link,
      reason: a.link === 'LINKED' ? null : a.reason,
      folio: a.link === 'LINKED' ? ((await repos.requests.get(a.requestId))?.opaqueFolio ?? null) : null,
      startAt: a.startAtUTC.toISOString(),
      endAt: a.endAtUTC.toISOString(),
      timezone: a.timezone,
      status: visibleStatus(a),
    })),
  );
  const last = page[page.length - 1];
  const nextCursor = rows.length > limit && last ? encodeCursor(last.startAtUTC.getTime(), last.id) : null;
  return { items, nextCursor };
}

/** Estado de la conexión para el propietario o `platform_admin`. Sin credenciales ni `calendarId`. */
export function toConnectionResponse(connection: CalendarConnection) {
  return {
    status: connection.status,
    requiresReauthorization: connection.status === 'NEEDS_REAUTH',
    lastSuccessAt: connection.lastSuccessAt?.toISOString() ?? null,
  };
}
