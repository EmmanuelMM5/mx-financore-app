import { buildApp } from '../src/app.js';
import { MockCalendarProvider } from '../src/providers/mocks.js';
import { DevTokenVerifier, type AuthContext } from '../src/shared/auth.js';
import { fixedClock } from '../src/shared/clock.js';
import { InMemoryStore } from '../src/store.js';

export const NOW = '2027-03-01T12:00:00Z';

export const USER_A: AuthContext = { userId: 'user-a', role: 'user', tenantId: 'public' };
export const USER_B: AuthContext = { userId: 'user-b', role: 'user', tenantId: 'public' };
export const ADVISOR_1: AuthContext = { userId: 'u-adv-1', role: 'advisor', advisorId: 'adv-1', tenantId: 't1' };
export const ADVISOR_2: AuthContext = { userId: 'u-adv-2', role: 'advisor', advisorId: 'adv-2', tenantId: 't2' };
export const ADMIN: AuthContext = { userId: 'admin', role: 'admin', tenantId: 'public' };

export function setup() {
  const store = new InMemoryStore();
  for (const [id, tenantId] of [['adv-1', 't1'], ['adv-2', 't2']] as const) {
    store.advisors.set(id, {
      id,
      tenantId,
      status: 'ACTIVE',
      bookingProvider: 'mock',
      bookingPageUrl: `https://cal.example/${id}`,
      contactChannels: ['EMAIL'],
    });
  }
  store.consents.set('consent-a1', {
    id: 'consent-a1',
    userId: 'user-a',
    advisorId: 'adv-1',
    purpose: 'SHARE_WITH_ADVISOR',
    scope: ['assessment'],
    version: '1',
    grantedAt: new Date('2027-02-01T00:00:00Z'),
    revokedAt: null,
  });
  const calendar = new MockCalendarProvider('test-secret');
  const verifier = new DevTokenVerifier({
    'tok-a': USER_A,
    'tok-b': USER_B,
    'tok-adv1': ADVISOR_1,
    'tok-adv2': ADVISOR_2,
    'tok-admin': ADMIN,
  });
  const app = buildApp({ store, clock: fixedClock(NOW), verifier, calendar });
  return { app, store, calendar };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
