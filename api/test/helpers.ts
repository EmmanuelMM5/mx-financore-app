import { buildApp } from '../src/app.js';
import type { BookingConfig, CalendarConnection } from '../src/domain/types.js';
import { MockCalendarProvider } from '../src/providers/mocks.js';
import { createInMemoryRepositories } from '../src/repositories/in-memory.js';
import { DevTokenVerifier, type AuthContext } from '../src/shared/auth.js';
import { fixedClock } from '../src/shared/clock.js';

export const NOW = '2027-03-01T12:00:00Z';
export const TEST_WEBHOOK_SECRET = 'test-secret-0123456789-abcdefghijklmnop';

export const USER_A: AuthContext = { userId: 'user-a', role: 'user', tenantId: 'public' };
export const USER_B: AuthContext = { userId: 'user-b', role: 'user', tenantId: 'public' };
export const ADVISOR_1: AuthContext = { userId: 'u-adv-1', role: 'advisor', advisorId: 'adv-1', tenantId: 't1' };
export const ADVISOR_2: AuthContext = { userId: 'u-adv-2', role: 'advisor', advisorId: 'adv-2', tenantId: 't2' };
/** Rol genérico sin permisos especiales; NO equivale a PLATFORM_ADMIN. */
export const ADMIN: AuthContext = { userId: 'admin', role: 'admin', tenantId: 'public' };
export const PLATFORM_ADMIN: AuthContext = { userId: 'support-1', role: 'platform_admin', tenantId: 'platform' };

export function seedBookingConfig(advisorId: string): BookingConfig {
  return {
    provider: 'GOOGLE_CALENDAR',
    pageUrl: `https://calendar.app.google/${advisorId}`,
    timezone: 'America/Mexico_City',
    enabled: true,
    updatedAt: new Date('2027-01-01T00:00:00Z'),
    updatedBy: 'seed',
  };
}

/** Conexión operativa: activa y con una primera sincronización exitosa reciente. */
export const operationalConnection = (advisorId: string, patch: Partial<CalendarConnection> = {}): CalendarConnection => ({
  advisorId,
  provider: 'GOOGLE_CALENDAR',
  calendarId: `calendar-of-${advisorId}`,
  status: 'ACTIVE',
  connectedAt: new Date('2027-02-01T00:00:00Z'),
  syncToken: null,
  needsFullSync: false,
  lastSuccessAt: new Date(NOW),
  consecutiveFailures: 0,
  lease: null,
  ...patch,
});

export function setup(options: { logStream?: { write(line: string): void } } = {}) {
  const repos = createInMemoryRepositories();
  for (const [id, tenantId] of [['adv-1', 't1'], ['adv-2', 't2']] as const) {
    repos.advisors.seed({
      id,
      tenantId,
      status: 'ACTIVE',
      bookingConfig: seedBookingConfig(id),
      contactChannels: ['EMAIL'],
    });
    repos.connections.seed(operationalConnection(id));
  }
  repos.advisors.seed({
    id: 'adv-off',
    tenantId: 't3',
    status: 'INACTIVE',
    bookingConfig: null,
    contactChannels: [],
  });
  repos.consents.seed({
    id: 'consent-a1',
    type: 'SHARE_WITH_ADVISOR',
    userId: 'user-a',
    advisorId: 'adv-1',
    scope: ['assessment'],
    version: '1',
    grantedAt: new Date('2027-02-01T00:00:00Z'),
    revokedAt: null,
    revocationReason: null,
    supersededBy: null,
  });
  const calendar = new MockCalendarProvider(TEST_WEBHOOK_SECRET);
  const verifier = new DevTokenVerifier({
    'tok-a': USER_A,
    'tok-b': USER_B,
    'tok-adv1': ADVISOR_1,
    'tok-adv2': ADVISOR_2,
    'tok-admin': ADMIN,
    'tok-padmin': PLATFORM_ADMIN,
  });
  const app = buildApp({ repos, clock: fixedClock(NOW), verifier, calendar, logStream: options.logStream });
  return { app, repos, calendar };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
