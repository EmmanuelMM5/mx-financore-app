import { describe, expect, it } from 'vitest';
import { loadConfig, parseBookingTokenKeyring, parseConnectionLimits } from '../src/config.js';
import {
  bookingConnectionState,
  DEFAULT_CONNECTION_LIMITS,
  isBookingConnectionOperational,
  type ConnectionLimits,
} from '../src/domain/booking-config.js';
import {
  assertKeyringRetainsUsableTokens,
  findTokenByCode,
  hashBookingCode,
  issueBookingToken,
  normalizeBookingCode,
  type HmacKeyring,
} from '../src/domain/booking-token.js';
import type { BookingToken, CalendarConnection } from '../src/domain/types.js';
import { fixedClock } from '../src/shared/clock.js';
import { bearer, NOW, operationalConnection, USER_A } from './helpers.js';
import { bookingEvent, HMAC_KEY, syncWorld, TOKEN_PATH, TTL_MS } from './sync-helpers.js';

const NOW_MS = new Date(NOW).getTime();
const MIN = 60_000;
const ago = (minutes: number) => new Date(NOW_MS - minutes * MIN);
const now = new Date(NOW);
const L = DEFAULT_CONNECTION_LIMITS; // 1440 min de antigüedad máxima, 60 min de gracia

const conn = (patch: Partial<CalendarConnection> = {}) => operationalConnection('adv-1', patch);

const K1_VALUE = 'clave-uno-0123456789-abcdefghijklmnopqrstuvwxyz';
const K2_VALUE = 'clave-dos-0123456789-abcdefghijklmnopqrstuvwxyz';
const K1: HmacKeyring = { activeId: 'k1', keys: new Map([['k1', K1_VALUE]]) };
const K2_BOTH: HmacKeyring = { activeId: 'k2', keys: new Map([['k2', K2_VALUE], ['k1', K1_VALUE]]) };
const K2_ONLY: HmacKeyring = { activeId: 'k2', keys: new Map([['k2', K2_VALUE]]) };

describe('bookingConnectionState: estados y límites temporales', () => {
  it('sin conexión => MISSING', () => {
    expect(bookingConnectionState(undefined, now, L)).toBe('MISSING');
  });

  it('NEEDS_REAUTH y DISABLED mandan sobre la antigüedad', () => {
    expect(bookingConnectionState(conn({ status: 'NEEDS_REAUTH' }), now, L)).toBe('NEEDS_REAUTH');
    expect(bookingConnectionState(conn({ status: 'DISABLED' }), now, L)).toBe('DISABLED');
    expect(bookingConnectionState(conn({ status: 'NEEDS_REAUTH', lastSuccessAt: null }), now, L)).toBe('NEEDS_REAUTH');
  });

  it('ACTIVE con sincronización reciente => OK', () => {
    expect(bookingConnectionState(conn(), now, L)).toBe('OK');
    expect(bookingConnectionState(conn({ lastSuccessAt: ago(1439) }), now, L)).toBe('OK');
  });

  it('el umbral es inclusivo: justo en 1440 min sigue OK y un milisegundo más es STALE', () => {
    expect(bookingConnectionState(conn({ lastSuccessAt: ago(1440) }), now, L)).toBe('OK');
    expect(bookingConnectionState(conn({ lastSuccessAt: new Date(NOW_MS - 1440 * MIN - 1) }), now, L)).toBe('STALE');
    expect(bookingConnectionState(conn({ lastSuccessAt: ago(5000) }), now, L)).toBe('STALE');
  });

  it('un lastSuccessAt en el futuro (desfase de reloj) no deshabilita', () => {
    expect(bookingConnectionState(conn({ lastSuccessAt: new Date(NOW_MS + 5 * MIN) }), now, L)).toBe('OK');
  });

  it('recién autorizada, sin primera sincronización => AWAITING_FIRST_SYNC (NO operativa)', () => {
    const fresh = conn({ lastSuccessAt: null, connectedAt: ago(10) });
    expect(bookingConnectionState(fresh, now, L)).toBe('AWAITING_FIRST_SYNC');
    expect(isBookingConnectionOperational(fresh, now, L)).toBe(false);
  });

  it('pasado el plazo de gracia sin primera sincronización => FIRST_SYNC_OVERDUE (también NO operativa)', () => {
    expect(bookingConnectionState(conn({ lastSuccessAt: null, connectedAt: ago(60) }), now, L)).toBe('AWAITING_FIRST_SYNC');
    const late = conn({ lastSuccessAt: null, connectedAt: ago(61) });
    expect(bookingConnectionState(late, now, L)).toBe('FIRST_SYNC_OVERDUE');
    expect(isBookingConnectionOperational(late, now, L)).toBe(false);
  });

  it('solo OK es operativa; los límites son parámetros, no constantes', () => {
    const tight: ConnectionLimits = { maxStalenessMs: 30 * MIN, firstSyncGraceMs: 5 * MIN };
    expect(bookingConnectionState(conn({ lastSuccessAt: ago(31) }), now, tight)).toBe('STALE');
    expect(bookingConnectionState(conn({ lastSuccessAt: ago(31) }), now, L)).toBe('OK');
    expect(bookingConnectionState(conn({ lastSuccessAt: null, connectedAt: ago(6) }), now, tight)).toBe('FIRST_SYNC_OVERDUE');
    const states = [undefined, conn({ status: 'DISABLED' }), conn({ status: 'NEEDS_REAUTH' }), conn({ lastSuccessAt: null }), conn({ lastSuccessAt: ago(2000) })];
    for (const c of states) expect(isBookingConnectionOperational(c, now, L)).toBe(false);
  });
});

describe('exigencia de conexión operativa: vista de clientes y emisión de códigos', () => {
  const view = (w: ReturnType<typeof syncWorld>, token = 'tok-a', id = 'adv-1') =>
    w.app.inject({ method: 'GET', url: `/v1/advisors/${id}/booking`, headers: bearer(token) });

  const broken: [string, (w: ReturnType<typeof syncWorld>) => void][] = [
    ['MISSING', (w) => w.repos.connections.remove('adv-1')],
    ['NEEDS_REAUTH', (w) => w.repos.connections.seed(conn({ status: 'NEEDS_REAUTH' }))],
    ['DISABLED', (w) => w.repos.connections.seed(conn({ status: 'DISABLED' }))],
    ['AWAITING_FIRST_SYNC', (w) => w.repos.connections.seed(conn({ lastSuccessAt: null, connectedAt: ago(5) }))],
    ['FIRST_SYNC_OVERDUE', (w) => w.repos.connections.seed(conn({ lastSuccessAt: null, connectedAt: ago(500) }))],
    ['STALE', (w) => w.repos.connections.seed(conn({ lastSuccessAt: ago(1441) }))],
  ];

  it('ACTIVE con sincronización reciente: available=true con los cinco campos', async () => {
    const w = syncWorld();
    const res = await view(w);
    expect(Object.keys(res.json()).sort()).toEqual(['advisorId', 'available', 'bookingPageUrl', 'provider', 'timezone']);
    expect(res.json().available).toBe(true);
  });

  it.each(broken)('%s => available=false con la misma respuesta de siempre (sin revelar la causa)', async (_name, apply) => {
    const baseline = syncWorld();
    await baseline.repos.advisors.updateBookingConfig('adv-1', { ...(await baseline.repos.advisors.get('adv-1'))!.bookingConfig!, enabled: false });
    const expected = (await view(baseline)).body;

    const w = syncWorld();
    apply(w);
    const res = await view(w);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(expected);
    expect(res.json()).toEqual({ advisorId: 'adv-1', available: false, provider: null, bookingPageUrl: null, timezone: null });
  });

  it.each(broken)('%s => no se emite bookingToken (409 uniforme, mismo cuerpo que otras causas)', async (_name, apply) => {
    const reference = syncWorld();
    const refReq = await reference.request('user-a', 'adv-1', 'ka');
    reference.repos.connections.seed(conn({ status: 'DISABLED' }));
    const expected = (await reference.issue('tok-a', refReq.id)).res.body;

    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    apply(w);
    const { res } = await w.issue('tok-a', req.id);
    expect(res.statusCode).toBe(409);
    expect(res.body).toBe(expected);
    expect(w.repos.bookingTokens.all()).toHaveLength(0);
  });

  it('conexión operativa: se emite el código (201)', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const { res } = await w.issue('tok-a', req.id);
    expect(res.statusCode).toBe(201);
    expect(res.json().bookingToken).toBeDefined();
  });

  it('aislamiento: la conexión atrasada de un asesor no afecta a otro', async () => {
    const w = syncWorld();
    const reqB = await w.request('user-b', 'adv-2', 'kb');
    w.repos.connections.seed(conn({ lastSuccessAt: ago(5000) })); // adv-1 atrasado
    expect((await view(w, 'tok-a', 'adv-1')).json().available).toBe(false);
    expect((await view(w, 'tok-b', 'adv-2')).json().available).toBe(true);
    expect((await w.issue('tok-b', reqB.id)).res.statusCode).toBe(201);
    // y al revés: adv-2 sin conexión no apaga a adv-1
    const w2 = syncWorld();
    w2.repos.connections.remove('adv-2');
    expect((await view(w2, 'tok-a', 'adv-1')).json().available).toBe(true);
  });

  it('una conexión atrasada o sin primera sincronización se recupera con una sincronización exitosa', async () => {
    const w = syncWorld();
    w.repos.connections.seed(conn({ lastSuccessAt: null, connectedAt: ago(5) }));
    expect((await view(w)).json().available).toBe(false);
    await w.sync(); // el motor corre aunque la oferta de reservas esté apagada
    expect(w.repos.connections.snapshot('adv-1').lastSuccessAt).toEqual(now);
    expect((await view(w)).json().available).toBe(true);

    w.repos.connections.seed(conn({ lastSuccessAt: ago(3000) }));
    expect((await view(w)).json().available).toBe(false);
    await w.sync();
    expect((await view(w)).json().available).toBe(true);
  });

  it('una conexión atrasada no cancela citas ni códigos ya emitidos', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const { code } = await w.issue('tok-a', req.id);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code));
    await w.sync();
    w.repos.connections.seed({ ...w.repos.connections.snapshot('adv-1'), lastSuccessAt: ago(5000) });
    expect((await w.repos.appointments.listByAdvisor('adv-1', { after: null, limit: 10 }))[0]).toMatchObject({ link: 'LINKED', bookingStatus: 'BOOKED' });
    expect(w.repos.bookingTokens.all().every((t) => t.status !== 'REVOKED')).toBe(true);
  });
});

describe('versionado de claves HMAC', () => {
  const issueDirect = async (w: ReturnType<typeof syncWorld>, keyring: HmacKeyring, requestId: string) =>
    issueBookingToken(w.repos, fixedClock(NOW), { keyring, ttlMs: TTL_MS }, L, USER_A, requestId);

  it('se emite con la clave activa y el token guarda su keyId', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const issued = await issueDirect(w, K2_BOTH, req.id);
    const stored = w.repos.bookingTokens.all()[0] as BookingToken;
    expect(stored.keyId).toBe('k2');
    const code = normalizeBookingCode(issued.bookingToken) as string;
    expect(stored.hash).toBe(hashBookingCode(code, K2_VALUE));
    expect(JSON.stringify(stored)).not.toContain(code);
  });

  it('un código emitido con k1 sigue validándose tras rotar a k2 y la sincronización lo vincula', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const { bookingToken } = await issueDirect(w, K1, req.id);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', bookingToken));
    await w.sync('adv-1', { ...w.deps, keyring: K2_BOTH });
    const [appt] = await w.repos.appointments.listByAdvisor('adv-1', { after: null, limit: 10 });
    expect(appt).toMatchObject({ link: 'LINKED', requestId: req.id, bookingStatus: 'BOOKED' });
  });

  it('un código nuevo (k2) y uno viejo (k1) conviven; cada uno solo con su clave', async () => {
    const w = syncWorld();
    const reqA = await w.request('user-a', 'adv-1', 'ka');
    const old = normalizeBookingCode((await issueDirect(w, K1, reqA.id)).bookingToken) as string;
    const fresh = normalizeBookingCode((await issueDirect(w, K2_BOTH, reqA.id)).bookingToken) as string;
    // reemitir revocó el viejo, pero la búsqueda sigue encontrando ambos registros por su clave
    expect((await findTokenByCode(w.repos, K2_BOTH, 'adv-1', old))?.keyId).toBe('k1');
    expect((await findTokenByCode(w.repos, K2_BOTH, 'adv-1', fresh))?.keyId).toBe('k2');
  });

  it('con k1 retirada del llavero, su código ya no se encuentra', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const code = normalizeBookingCode((await issueDirect(w, K1, req.id)).bookingToken) as string;
    expect(await findTokenByCode(w.repos, K2_ONLY, 'adv-1', code)).toBeUndefined();
  });

  it('un token cuyo keyId no coincide con la clave que produjo su hash no se acepta', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    await issueDirect(w, K1, req.id);
    const real = w.repos.bookingTokens.all()[0] as BookingToken;
    const code = 'ABCDEFGHJKMNPQRSTVWXYZ0123'.slice(0, 26);
    w.repos.bookingTokens.seedLegacy({ ...real, id: 'forged', requestId: 'r-x', hash: hashBookingCode(code, K2_VALUE), keyId: 'k1' });
    expect(await findTokenByCode(w.repos, K2_BOTH, 'adv-1', code)).toBeUndefined();
  });

  it('aislamiento: la búsqueda sigue acotada al asesor aunque cambie el llavero', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const code = normalizeBookingCode((await issueDirect(w, K2_BOTH, req.id)).bookingToken) as string;
    expect(await findTokenByCode(w.repos, K2_BOTH, 'adv-2', code)).toBeUndefined();
  });

  it('no se puede retirar una clave con códigos todavía utilizables; el error no revela valores ni hashes', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const issued = await issueDirect(w, K1, req.id);
    const stored = w.repos.bookingTokens.all()[0] as BookingToken;
    await expect(assertKeyringRetainsUsableTokens(w.repos, K2_BOTH, now)).resolves.toBeUndefined();
    let message = '';
    try {
      await assertKeyringRetainsUsableTokens(w.repos, K2_ONLY, now);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('k1');
    for (const secret of [K1_VALUE, K2_VALUE, stored.hash, issued.bookingToken, normalizeBookingCode(issued.bookingToken) as string]) {
      expect(message).not.toContain(secret);
    }
  });

  it('la clave se puede retirar cuando sus códigos ya no son utilizables (vinculado, revocado o caducado)', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    await issueDirect(w, K1, req.id);
    // caducado
    await expect(assertKeyringRetainsUsableTokens(w.repos, K2_ONLY, new Date(NOW_MS + TTL_MS + 1))).resolves.toBeUndefined();
    // revocado
    await w.repos.bookingTokens.revokeByUserAndAdvisor('user-a', 'adv-1', 'CONSENT_REVOKED');
    await expect(assertKeyringRetainsUsableTokens(w.repos, K2_ONLY, now)).resolves.toBeUndefined();
  });

  it('tokens heredados sin keyId equivalen a k1: se validan, cuentan como k1 y se migran de forma idempotente', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    await issueDirect(w, K1, req.id);
    const real = w.repos.bookingTokens.all()[0] as BookingToken;
    w.repos.bookingTokens.seedLegacy(real); // simula un token anterior al versionado
    expect(w.repos.bookingTokens.all()[0]?.keyId).toBeUndefined();

    expect(await w.repos.bookingTokens.countUsableByKeyId(now)).toEqual({ k1: 1 });
    await expect(assertKeyringRetainsUsableTokens(w.repos, K2_ONLY, now)).rejects.toThrow('k1');

    expect(await w.repos.bookingTokens.backfillLegacyKeyId('k1')).toBe(1);
    expect(await w.repos.bookingTokens.backfillLegacyKeyId('k1')).toBe(0);
    expect(w.repos.bookingTokens.all()[0]?.keyId).toBe('k1');
    expect(await w.repos.bookingTokens.countUsableByKeyId(now)).toEqual({ k1: 1 });
  });

  it('un token heredado sigue vinculando con el llavero de compatibilidad (k1)', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const { bookingToken } = await issueDirect(w, K1, req.id);
    w.repos.bookingTokens.seedLegacy(w.repos.bookingTokens.all()[0] as BookingToken);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', bookingToken));
    await w.sync('adv-1', { ...w.deps, keyring: K2_BOTH });
    const [appt] = await w.repos.appointments.listByAdvisor('adv-1', { after: null, limit: 10 });
    expect(appt).toMatchObject({ link: 'LINKED', requestId: req.id });
  });

  it('syncWorld con la clave de compatibilidad k1 sigue funcionando de punta a punta', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'ka');
    const res = await w.app.inject({ method: 'POST', url: TOKEN_PATH(req.id), headers: bearer('tok-a') });
    expect(res.statusCode).toBe(201);
    expect(w.repos.bookingTokens.all()[0]?.keyId).toBe('k1');
    expect(w.repos.bookingTokens.all()[0]?.hash).toBe(
      hashBookingCode(normalizeBookingCode(res.json().bookingToken) as string, HMAC_KEY),
    );
  });
});

describe('configuración: llavero y umbrales', () => {
  const messageOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };
  const KEYS = JSON.stringify({ k1: K1_VALUE, k2: K2_VALUE });

  it('BOOKING_TOKEN_HMAC_KEY (compatibilidad) equivale a un llavero {k1} activo', () => {
    const ring = parseBookingTokenKeyring({ BOOKING_TOKEN_HMAC_KEY: K1_VALUE });
    expect(ring?.activeId).toBe('k1');
    expect([...(ring?.keys.keys() ?? [])]).toEqual(['k1']);
    expect(parseBookingTokenKeyring({})).toBeNull();
  });

  it('BOOKING_TOKEN_HMAC_KEYS + ACTIVE_KEY_ID define el llavero de rotación', () => {
    const ring = parseBookingTokenKeyring({ BOOKING_TOKEN_HMAC_KEYS: KEYS, BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: 'k2' });
    expect(ring?.activeId).toBe('k2');
    expect(ring?.keys.get('k1')).toBe(K1_VALUE);
  });

  it('configuraciones inválidas impiden arrancar y nunca repiten claves ni el JSON', () => {
    const bad: NodeJS.ProcessEnv[] = [
      { BOOKING_TOKEN_HMAC_KEYS: KEYS }, // falta la activa
      { BOOKING_TOKEN_HMAC_KEYS: KEYS, BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: 'k9' },
      { BOOKING_TOKEN_HMAC_KEYS: KEYS, BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: 'k1', BOOKING_TOKEN_HMAC_KEY: K1_VALUE },
      { BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: 'k1' },
      { BOOKING_TOKEN_HMAC_KEYS: JSON.stringify({ k1: 'corta' }), BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: 'k1' },
      { BOOKING_TOKEN_HMAC_KEYS: JSON.stringify({ 'id invalido!': K1_VALUE }), BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: 'id invalido!' },
      { BOOKING_TOKEN_HMAC_KEYS: JSON.stringify([K1_VALUE]), BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: '0' },
      { BOOKING_TOKEN_HMAC_KEYS: `{"k1": "${K1_VALUE}"`, BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: 'k1' }, // JSON roto
      { BOOKING_TOKEN_HMAC_KEYS: '{}', BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: 'k1' },
    ];
    for (const env of bad) {
      const message = messageOf(() => parseBookingTokenKeyring(env));
      expect(message, JSON.stringify(Object.keys(env))).not.toBe('');
      expect(message).not.toContain(K1_VALUE);
      expect(message).not.toContain(K2_VALUE);
    }
  });

  it('loadConfig expone el llavero y los umbrales por omisión (1440 y 60 min)', () => {
    const config = loadConfig({ AUTH_MODE: 'dev' });
    expect(config.bookingTokenKeyring).toBeNull();
    expect(config.connectionLimits).toEqual({ maxStalenessMs: 1440 * MIN, firstSyncGraceMs: 60 * MIN });
  });

  it('los umbrales son configurables dentro de un rango; fuera de él impiden arrancar', () => {
    expect(parseConnectionLimits({ CALENDAR_MAX_STALENESS_MINUTES: '15', CALENDAR_FIRST_SYNC_GRACE_MINUTES: '5' })).toEqual({
      maxStalenessMs: 15 * MIN,
      firstSyncGraceMs: 5 * MIN,
    });
    expect(parseConnectionLimits({ CALENDAR_MAX_STALENESS_MINUTES: '10080' }).maxStalenessMs).toBe(10080 * MIN);
    for (const env of [
      { CALENDAR_MAX_STALENESS_MINUTES: '14' },
      { CALENDAR_MAX_STALENESS_MINUTES: '10081' },
      { CALENDAR_MAX_STALENESS_MINUTES: '0' },
      { CALENDAR_MAX_STALENESS_MINUTES: '-5' },
      { CALENDAR_MAX_STALENESS_MINUTES: 'abc' },
      { CALENDAR_MAX_STALENESS_MINUTES: '1.5' },
      { CALENDAR_FIRST_SYNC_GRACE_MINUTES: '4' },
      { CALENDAR_FIRST_SYNC_GRACE_MINUTES: '1441' },
    ]) {
      expect(() => parseConnectionLimits(env), JSON.stringify(env)).toThrow();
    }
  });

  it('no existe un interruptor para desactivar la exigencia de conexión operativa', () => {
    // Ninguna variable de entorno cambia el resultado: sin conexión, la vista sigue siendo no disponible.
    const config = loadConfig({ AUTH_MODE: 'dev', CALENDAR_REQUIRE_CONNECTION: 'false', REQUIRE_ACTIVE_CONNECTION: '0' });
    expect(isBookingConnectionOperational(undefined, now, config.connectionLimits)).toBe(false);
  });
});
