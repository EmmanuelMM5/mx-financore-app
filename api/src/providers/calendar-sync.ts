import { normalizeBookingCode } from '../domain/booking-token.js';
import { isValidIanaZone } from '../shared/time.js';

/**
 * Frontera con el proveedor de calendario para la sincronización (FA-03). El adaptador (mock
 * ahora, Google en la Fase B) devuelve SOLO la proyección `ProviderEvent`: la descripción, el
 * título, los asistentes y la ubicación no cruzan esta frontera. Eso es lo que protege los datos
 * del invitado y los eventos personales del asesor.
 */

export type EventCode =
  | { kind: 'ABSENT' } // la etiqueta del campo no aparece: no es una reserva de nuestra página
  | { kind: 'EMPTY' } // la etiqueta aparece sin valor
  | { kind: 'MALFORMED' } // hay valor, pero no tiene la forma de un código
  | { kind: 'AMBIGUOUS' } // la etiqueta aparece más de una vez
  | { kind: 'VALUE'; value: string }; // código normalizado de 26 símbolos

export interface ProviderEvent {
  providerBookingId: string;
  status: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
  updated: Date | null;
  etag: string | null;
  /** Momento de creación según el proveedor. Si falta, NO se sustituye por `updated`. */
  createdAt: Date | null;
  /** null en eventos de día completo o cancelados (de estos solo se garantiza el id). */
  start: Date | null;
  end: Date | null;
  timezone: string | null;
  code: EventCode;
}

export interface ConnectionRef {
  advisorId: string;
  calendarId: string;
}

export type SyncCursor =
  | { kind: 'FULL'; pageToken: string | null }
  | { kind: 'INCREMENTAL'; syncToken: string; pageToken: string | null };

export type SyncPage =
  | { kind: 'PAGE'; events: ProviderEvent[]; nextPageToken: string | null; nextSyncToken: string | null }
  | { kind: 'GONE' } // 410: el syncToken ya no sirve
  | { kind: 'AUTH_FAILED' } // 401 o credencial revocada
  | { kind: 'TRANSIENT' }; // cuota, red o error del proveedor: se reintenta

export type GetEventResult = { kind: 'FOUND'; event: ProviderEvent } | { kind: 'NOT_FOUND' } | { kind: 'ERROR' };

export interface CalendarSyncSource {
  listChanges(connection: ConnectionRef, cursor: SyncCursor): Promise<SyncPage>;
  getEvent(connection: ConnectionRef, providerBookingId: string): Promise<GetEventResult>;
}

// --- Proyección -------------------------------------------------------------------------

/** Forma mínima del evento crudo del proveedor. Solo existe dentro del adaptador. */
export interface RawCalendarEvent {
  id?: string;
  status?: string;
  updated?: string;
  etag?: string;
  created?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  description?: string;
  summary?: string;
  location?: string;
  attendees?: { email?: string; displayName?: string }[];
  organizer?: { email?: string; displayName?: string };
  creator?: { email?: string; displayName?: string };
}

const LABEL = /código de reserva/gi;
// Separadores tolerados entre la etiqueta y el valor. El formato real de Google con el campo
// «Código de reserva» está pendiente de verificar en la Fase B: se mantiene estricto a propósito.
const SEPARATORS = /^(?:\s|:|,|&nbsp;|<\/?(?:b|strong)>|<br\s*\/?>)*/i;

/** Extrae el código de la descripción. No guarda ni devuelve la descripción. */
export function extractBookingCode(description: string | undefined): EventCode {
  if (!description) return { kind: 'ABSENT' };
  const labels = [...description.matchAll(LABEL)];
  if (labels.length === 0) return { kind: 'ABSENT' };
  if (labels.length > 1) return { kind: 'AMBIGUOUS' };

  const label = labels[0] as RegExpMatchArray;
  const rest = description.slice((label.index ?? 0) + label[0].length);
  const afterSeparators = rest.slice(SEPARATORS.exec(rest)?.[0].length ?? 0);
  const candidate = (afterSeparators.split(/[<\r\n]/)[0] ?? '').trim();
  if (candidate === '') return { kind: 'EMPTY' };
  const normalized = normalizeBookingCode(candidate);
  return normalized ? { kind: 'VALUE', value: normalized } : { kind: 'MALFORMED' };
}

const toDate = (value: string | undefined): Date | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const STATUSES: Record<string, ProviderEvent['status']> = {
  confirmed: 'CONFIRMED',
  tentative: 'TENTATIVE',
  cancelled: 'CANCELLED',
};

/** Devuelve `null` si el evento no tiene id o un estado desconocido: se ignora sin guardar nada. */
export function projectEvent(raw: RawCalendarEvent): ProviderEvent | null {
  if (typeof raw.id !== 'string' || raw.id === '') return null;
  const status = STATUSES[raw.status ?? 'confirmed'];
  if (!status) return null;
  const zone = raw.start?.timeZone;
  return {
    providerBookingId: raw.id,
    status,
    updated: toDate(raw.updated),
    etag: typeof raw.etag === 'string' ? raw.etag : null,
    createdAt: toDate(raw.created),
    start: toDate(raw.start?.dateTime),
    end: toDate(raw.end?.dateTime),
    timezone: zone && isValidIanaZone(zone) ? zone : null,
    code: extractBookingCode(raw.description),
  };
}
