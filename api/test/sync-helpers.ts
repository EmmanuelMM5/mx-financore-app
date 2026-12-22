import { buildApp } from '../src/app.js';
import { runCalendarSync, type SyncDeps, type SyncReport } from '../src/domain/calendar-sync.js';
import type { CalendarConnection, ConsultationRequest } from '../src/domain/types.js';
import { MockCalendarSyncSource } from '../src/providers/calendar-sync-mock.js';
import type { RawCalendarEvent } from '../src/providers/calendar-sync.js';
import { MockCalendarProvider } from '../src/providers/mocks.js';
import { createInMemoryRepositories } from '../src/repositories/in-memory.js';
import { DevTokenVerifier } from '../src/shared/auth.js';
import { fixedClock } from '../src/shared/clock.js';
import {
  ADMIN,
  ADVISOR_1,
  ADVISOR_2,
  NOW,
  PLATFORM_ADMIN,
  seedBookingConfig,
  TEST_WEBHOOK_SECRET,
  USER_A,
  USER_B,
} from './helpers.js';

export const HMAC_KEY = 'hmac-key-0123456789-abcdefghijklmnopqrstuvwxyz';
export const TTL_MS = 72 * 3_600_000;
export const TOKEN_PATH = (requestId: string) => `/v1/consultation-requests/${requestId}/booking-token`;

export const connection = (advisorId: string, patch: Partial<CalendarConnection> = {}): CalendarConnection => ({
  advisorId,
  provider: 'GOOGLE_CALENDAR',
  calendarId: `calendar-of-${advisorId}`,
  status: 'ACTIVE',
  syncToken: null,
  needsFullSync: false,
  lastSuccessAt: null,
  consecutiveFailures: 0,
  lease: null,
  ...patch,
});

/** Mundo de prueba: dos asesores con conexión ACTIVE, dos usuarios con consentimiento y solicitud. */
export function syncWorld(options: { hmacKey?: string | null; logStream?: { write(line: string): void } } = {}) {
  const repos = createInMemoryRepositories();
  const source = new MockCalendarSyncSource();
  const now = new Date(NOW);
  const clock = fixedClock(NOW);
  const reports: SyncReport[] = [];

  for (const [id, tenantId] of [['adv-1', 't1'], ['adv-2', 't2']] as const) {
    repos.advisors.seed({
      id,
      tenantId,
      status: 'ACTIVE',
      bookingConfig: seedBookingConfig(id),
      contactChannels: ['EMAIL'],
    });
    repos.connections.seed(connection(id));
  }
  for (const [userId, advisorId] of [['user-a', 'adv-1'], ['user-b', 'adv-2'], ['user-b', 'adv-1']] as const) {
    repos.consents.seed({
      id: `consent-${userId}-${advisorId}`,
      type: 'SHARE_WITH_ADVISOR',
      userId,
      advisorId,
      scope: ['assessment'],
      version: '1',
      grantedAt: new Date('2027-02-01T00:00:00Z'),
      revokedAt: null,
      revocationReason: null,
      supersededBy: null,
    });
  }

  const verifier = new DevTokenVerifier({
    'tok-a': USER_A,
    'tok-b': USER_B,
    'tok-adv1': ADVISOR_1,
    'tok-adv2': ADVISOR_2,
    'tok-admin': ADMIN,
    'tok-padmin': PLATFORM_ADMIN,
  });
  const hmacKey = options.hmacKey === undefined ? HMAC_KEY : options.hmacKey;
  const app = buildApp({
    repos,
    clock,
    verifier,
    calendar: new MockCalendarProvider(TEST_WEBHOOK_SECRET),
    bookingTokens: { hmacKey, ttlMs: TTL_MS },
    logStream: options.logStream,
  });
  const deps: SyncDeps = { repos, clock, source, hmacKey, report: (r) => reports.push(r) };

  /** Crea una solicitud abierta con el flujo real de dominio (sin pasar por HTTP). */
  const request = async (userId: string, advisorId: string, key: string): Promise<ConsultationRequest> => {
    const created = await repos.requests.create(
      {
        id: `req-${key}`,
        opaqueFolio: `FOLIO${key.toUpperCase()}`,
        userId,
        advisorId,
        source: 'direct',
        status: 'REQUESTED',
        consentId: `consent-${userId}-${advisorId}`,
      },
      key,
    );
    if (created.kind !== 'created') throw new Error('no se pudo sembrar la solicitud');
    return created.request;
  };

  /** Emite un código por la API real y devuelve el valor mostrado una sola vez. */
  const issue = async (token: string, requestId: string) => {
    const res = await app.inject({
      method: 'POST',
      url: TOKEN_PATH(requestId),
      headers: { authorization: `Bearer ${token}` },
    });
    return { res, code: res.statusCode === 201 ? (res.json().bookingToken as string) : null };
  };

  return {
    app,
    repos,
    source,
    deps,
    reports,
    now,
    request,
    issue,
    sync: (advisorId = 'adv-1', d: SyncDeps = deps) => runCalendarSync(d, advisorId),
  };
}

/** Evento de reserva con el formato observado en la prueba manual (HTML) y el campo nuevo. */
export function bookingEvent(
  id: string,
  code: string | null,
  extra: Partial<RawCalendarEvent> = {},
): RawCalendarEvent {
  const guest = 'Programada por <b>Invitado Ficticio</b> invitado.ficticio@example.com 5512345678';
  return {
    id,
    status: 'confirmed',
    etag: `"etag-${id}-1"`,
    updated: '2027-03-01T12:00:10.000Z',
    created: '2027-03-01T12:00:05.000Z',
    start: { dateTime: '2027-03-10T16:00:00-06:00', timeZone: 'America/Mexico_City' },
    end: { dateTime: '2027-03-10T16:30:00-06:00', timeZone: 'America/Mexico_City' },
    summary: 'Cita con cliente ficticio',
    location: 'Calle Ficticia 123',
    attendees: [{ email: 'invitado.ficticio@example.com', displayName: 'Invitado Ficticio' }],
    organizer: { email: 'asesor@example.com' },
    description:
      code === null
        ? `<b>Programada por</b> ${guest}`
        : `<b>Programada por</b> ${guest}<br><b>Código de reserva</b>, ${code}`,
    ...extra,
  };
}
