import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import type { BookingToken, Consent, ConsultationRequest, LinkedAppointment } from '../src/domain/types.js';
import { AppointmentInvariantError } from '../src/repositories.js';
import { PersistenceError, PgExecutor } from '../src/repositories/postgres/executor.js';
import { createPostgresRepositories } from '../src/repositories/postgres/index.js';
import { closeClient, connect, DB_TESTS_CONFIGURED, dropOwnSchemas, newTempSchema, testConfig } from './db/harness.js';

// FA-03 B1.3: pruebas propias de los adaptadores de conexiones, tokens y citas (el contrato
// compartido vive en repositories.contract.test.ts). Solo contra financore_test, en esquemas `ft_<hex>`.
// La sincronización entre sesiones usa pg_locks, nunca esperas fijas.
const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const T0 = new Date('2027-03-01T12:00:00Z');
const at = (ms: number): Date => new Date(T0.getTime() + ms);
const MIN = 60_000;
const SENTINEL = 'SENTINELA-PRIVADA-7c1e';

type World = { pool: pg.Pool; repos: ReturnType<typeof createPostgresRepositories>; raw: pg.Client; tag: string };

async function world(): Promise<World> {
  const schema = newTempSchema();
  const admin = await connect();
  await applyMigrations(admin, loadMigrations(MIGRATIONS_DIR), schema);
  await closeClient(admin);
  const pool = createPool(testConfig(), { schema, max: 8 });
  const raw = await connect(schema);
  for (const id of ['adv-1', 'adv-2']) {
    await raw.query("INSERT INTO advisors (id, tenant_id, status, contact_channels) VALUES ($1, 't', 'ACTIVE', ARRAY['EMAIL']::text[])", [id]);
    await raw.query(
      `INSERT INTO calendar_connections (advisor_id, provider, calendar_id, status, connected_at, sync_token, needs_full_sync, last_success_at, consecutive_failures)
       VALUES ($1, 'GOOGLE_CALENDAR', $2, 'ACTIVE', $3, NULL, false, NULL, 0)`,
      [id, `cal-${id}`, T0],
    );
  }
  return { pool, repos: createPostgresRepositories(pool), raw, tag: schema };
}

async function close(w: World): Promise<void> {
  await closeClient(w.raw);
  await w.pool.end();
}

const consentOf = (userId: string, advisorId: string): Consent => ({
  id: `c-${userId}-${advisorId}`,
  type: 'SHARE_WITH_ADVISOR',
  userId,
  advisorId,
  scope: ['contact'],
  version: '1',
  grantedAt: T0,
  revokedAt: null,
  revocationReason: null,
  supersededBy: null,
});

async function newRequest(w: World, userId: string, advisorId: string): Promise<ConsultationRequest> {
  const { consent } = await w.repos.consents.grantShare(consentOf(userId, advisorId), T0);
  const request: ConsultationRequest = {
    // El id lleva el esquema: las claves advisory (apptreq:/tokreq:) son globales a la base y los esquemas
    // temporales de archivos en paralelo no deben compartirlas.
    id: `r-${userId}-${advisorId}-${w.tag}`,
    opaqueFolio: `F-${userId}-${advisorId}-${w.tag}`,
    userId,
    advisorId,
    source: 'public',
    status: 'CONTACT_PENDING',
    consentId: consent.id,
    createdAt: T0,
  };
  await w.repos.requests.create(request, `k-${request.id}`);
  return request;
}

const tokenOf = (id: string, request: ConsultationRequest, hash: string): BookingToken => ({
  id,
  requestId: request.id,
  userId: request.userId,
  advisorId: request.advisorId,
  hash,
  keyId: 'k1',
  status: 'ACTIVE',
  revokedReason: null,
  issuedAt: T0,
  expiresAt: at(72 * 60 * MIN),
  linkedAt: null,
});

const linkedOf = (id: string, request: ConsultationRequest, tokenId: string, patch: Partial<LinkedAppointment> = {}): LinkedAppointment => ({
  id,
  advisorId: request.advisorId,
  provider: 'GOOGLE_CALENDAR',
  providerBookingId: `ev-${id}`,
  providerUpdated: at(1000),
  providerEtag: '"e1"',
  startAtUTC: at(24 * 60 * MIN),
  endAtUTC: at(24 * 60 * MIN + 30 * MIN),
  timezone: 'America/Mexico_City',
  version: 1,
  link: 'LINKED',
  requestId: request.id,
  tokenId,
  bookingStatus: 'BOOKED',
  confirmationStatus: 'PENDING',
  welcomeStatus: 'PENDING',
  ...patch,
});

/** Espera (sondeando pg_locks) a que haya una sesión bloqueada en un bloqueo asesor. */
/**
 * Espera (sin esperas fijas) a que una sesión quede bloqueada en el bloqueo advisory con ESTA clave. Los
 * bloqueos advisory son globales a la base: filtrar por clave evita dar por buena la espera de otro archivo
 * de pruebas que corra en paralelo en financore_test.
 */
async function waitUntilBlocked(raw: pg.Client, lockText: string, attempts = 200): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const r = await raw.query(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)",
      [lockText],
    );
    if ((r.rows[0]?.n as number) >= 1) return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error('Ninguna sesión llegó a esperar el bloqueo.');
}

describe.skipIf(!DB_TESTS_CONFIGURED)('adaptadores B1.3 (financore_test, esquemas temporales)', () => {
  afterAll(dropOwnSchemas);

  it('las transacciones fijan READ COMMITTED de forma explícita', async () => {
    const w = await world();
    const level = await new PgExecutor(w.pool).run((tx) => tx.query('SHOW transaction_isolation'));
    expect(level.rows[0]?.transaction_isolation).toBe('read committed');
    await close(w);
  });

  describe('aislamiento entre esquemas temporales (bloqueos advisory globales)', () => {
    it('la clave advisory depende solo del texto: el mismo requestId en dos esquemas SÍ se serializa', async () => {
      const a = await connect();
      const b = await connect();
      await a.query('BEGIN');
      await a.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['apptreq:misma-solicitud']);
      await b.query('BEGIN');
      await b.query("SET LOCAL lock_timeout = '200ms'");
      await expect(b.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['apptreq:misma-solicitud'])).rejects.toMatchObject({ code: '55P03' });
      await b.query('ROLLBACK');
      await a.query('ROLLBACK');
      await closeClient(a);
      await closeClient(b);
    });

    it('newRequest produce ids (y por tanto claves apptreq:/tokreq:) distintos en cada esquema temporal', async () => {
      const w1 = await world();
      const w2 = await world();
      const r1 = await newRequest(w1, 'u-1', 'adv-1');
      const r2 = await newRequest(w2, 'u-1', 'adv-1');
      expect(r1.id).not.toBe(r2.id);
      expect(r1.opaqueFolio).not.toBe(r2.opaqueFolio);
      await close(w1);
      await close(w2);
    });

    it('waitUntilBlocked solo acepta la espera por SU clave: la de otra clave no cuenta', async () => {
      const holder = await connect();
      const other = await connect();
      const probe = await connect();
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['apptreq:clave-a']);
      await other.query('BEGIN');
      const blocked = other.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['apptreq:clave-a']);
      await waitUntilBlocked(probe, 'apptreq:clave-a'); // su clave: se detecta
      await expect(waitUntilBlocked(probe, 'apptreq:clave-b', 4)).rejects.toThrow('Ninguna sesión'); // otra clave: no
      await holder.query('COMMIT');
      await blocked;
      await other.query('COMMIT');
      for (const c of [holder, other, probe]) await closeClient(c);
    });
  });

  describe('conexiones: fencing', () => {
    it('la generación sube solo al adquirir; commit exige propietario y generación; liberar no la toca', async () => {
      const w = await world();
      const a = await w.repos.connections.acquireLease('adv-1', 'A', T0, at(MIN));
      expect(a?.lease).toEqual({ owner: 'A', until: at(MIN), generation: 1 });
      expect(await w.repos.connections.commit('adv-1', { owner: 'A', generation: 2 }, { syncToken: 'x' })).toBe(false);
      expect(await w.repos.connections.commit('adv-1', { owner: 'B', generation: 1 }, { syncToken: 'x' })).toBe(false);
      expect(await w.repos.connections.commit('adv-1', { owner: 'A', generation: 1 }, { syncToken: 'ok' })).toBe(true);
      await w.repos.connections.release('adv-1', { owner: 'A', generation: 1 });
      await w.repos.connections.release('adv-1', { owner: 'A', generation: 1 }); // idempotente
      const raw = await w.raw.query('SELECT lease_generation::text AS g, lease_owner FROM calendar_connections WHERE advisor_id = $1', ['adv-1']);
      expect(raw.rows[0]).toEqual({ g: '1', lease_owner: null });
      expect(await w.repos.connections.commit('adv-1', { owner: 'A', generation: 1 }, { syncToken: 'tarde' })).toBe(false);
      expect((await w.repos.connections.acquireLease('adv-1', 'A', at(2 * MIN), at(3 * MIN)))?.lease.generation).toBe(2);
      await close(w);
    });

    it('caducidad sin reemplazo: commit sigue permitido; con reemplazo del MISMO propietario, la generación vieja se rechaza', async () => {
      const w = await world();
      await w.repos.connections.acquireLease('adv-1', 'A', T0, at(1000));
      expect(await w.repos.connections.commit('adv-1', { owner: 'A', generation: 1 }, { needsFullSync: true })).toBe(true); // vencido, nadie lo tomó
      const again = await w.repos.connections.acquireLease('adv-1', 'A', at(2000), at(9000));
      expect(again?.lease.generation).toBe(2);
      expect(await w.repos.connections.commit('adv-1', { owner: 'A', generation: 1 }, { syncToken: 'viejo' })).toBe(false);
      expect(await w.repos.connections.commit('adv-1', { owner: 'A', generation: 2 }, { syncToken: 'nuevo' })).toBe(true);
      expect((await w.repos.connections.get('adv-1'))?.syncToken).toBe('nuevo');
      await close(w);
    });

    it('frontera: until == now ya está vencido (se puede tomar); until > now no', async () => {
      const w = await world();
      await w.repos.connections.acquireLease('adv-1', 'A', T0, at(1000));
      expect(await w.repos.connections.acquireLease('adv-1', 'B', at(999), at(5000))).toBeUndefined();
      expect((await w.repos.connections.acquireLease('adv-1', 'B', at(1000), at(5000)))?.lease.generation).toBe(2);
      await close(w);
    });

    it('seis adquisiciones simultáneas: exactamente un ganador y generación 1', async () => {
      const w = await world();
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => w.repos.connections.acquireLease('adv-1', `W${i}`, T0, at(MIN))),
      );
      const winners = results.filter((r) => r !== undefined);
      expect(winners).toHaveLength(1);
      expect(winners[0]?.lease.generation).toBe(1);
      await close(w);
    });

    it('commit: undefined deja el campo y null anula el syncToken; la otra conexión no se toca', async () => {
      const w = await world();
      await w.repos.connections.acquireLease('adv-1', 'A', T0, at(MIN));
      const lease = { owner: 'A', generation: 1 };
      await w.repos.connections.commit('adv-1', lease, { syncToken: 'tok', consecutiveFailures: 3, lastSuccessAt: at(5) });
      await w.repos.connections.commit('adv-1', lease, { needsFullSync: true }); // syncToken intacto
      let c = await w.repos.connections.get('adv-1');
      expect([c?.syncToken, c?.consecutiveFailures, c?.needsFullSync, c?.lastSuccessAt]).toEqual(['tok', 3, true, at(5)]);
      await w.repos.connections.commit('adv-1', lease, { syncToken: null });
      c = await w.repos.connections.get('adv-1');
      expect(c?.syncToken).toBeNull();
      expect(await w.repos.connections.commit('adv-1', lease, {})).toBe(true); // parche vacío: solo comprueba vigencia
      expect((await w.repos.connections.get('adv-2'))?.syncToken).toBeNull();
      await close(w);
    });

    it('una generación fuera del rango seguro falla con SQLSTATE y sin exponer el valor', async () => {
      const w = await world();
      await w.raw.query("UPDATE calendar_connections SET lease_owner = 'A', lease_until = $1, lease_generation = 9007199254740993 WHERE advisor_id = 'adv-1'", [at(MIN)]);
      const error = await w.repos.connections.get('adv-1').then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(PersistenceError);
      expect((error as Error).message).not.toMatch(/9007199254740993/);
      await close(w);
    });
  });

  describe('tokens', () => {
    it('issue es atómico: si el INSERT falla (hash repetido en el asesor), el token anterior sigue ACTIVE', async () => {
      const w = await world();
      const r1 = await newRequest(w, 'u-1', 'adv-1');
      const r2 = await newRequest(w, 'u-2', 'adv-1');
      await w.repos.bookingTokens.issue(tokenOf('t-r2', r2, 'hash-compartido'), T0);
      await w.repos.bookingTokens.issue(tokenOf('t-r1-a', r1, 'hash-a'), T0);
      const error = await w.repos.bookingTokens.issue(tokenOf('t-r1-b', r1, 'hash-compartido'), T0).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(PersistenceError);
      expect((error as Error).message).not.toMatch(/hash-compartido|t-r1-b/);
      const live = await w.raw.query("SELECT id, status FROM booking_tokens WHERE request_id = $1 ORDER BY id", [r1.id]);
      expect(live.rows).toEqual([{ id: 't-r1-a', status: 'ACTIVE' }]); // no quedó revocado ni se insertó el nuevo
      await close(w);
    });

    it('reemisión: revoca el vigente (ACTIVE o LINKED) como REISSUED y deja uno solo', async () => {
      const w = await world();
      const r = await newRequest(w, 'u-1', 'adv-1');
      await w.repos.bookingTokens.issue(tokenOf('t1', r, 'h1'), T0);
      await w.repos.bookingTokens.markLinked('t1', at(5));
      await w.repos.bookingTokens.issue(tokenOf('t2', r, 'h2'), T0);
      const rows = await w.raw.query('SELECT id, status, revoked_reason FROM booking_tokens ORDER BY id');
      expect(rows.rows).toEqual([
        { id: 't1', status: 'REVOKED', revoked_reason: 'REISSUED' },
        { id: 't2', status: 'ACTIVE', revoked_reason: null },
      ]);
      await close(w);
    });

    it('un keyId sin valor (token heredado) se rechaza sin guardar nada; countUsableByKeyId tolera __proto__', async () => {
      const w = await world();
      const r = await newRequest(w, 'u-1', 'adv-1');
      const legacy = { ...tokenOf('t-old', r, 'h-old') } as Partial<BookingToken>;
      delete legacy.keyId;
      await expect(w.repos.bookingTokens.issue(legacy as BookingToken, T0)).rejects.toBeInstanceOf(PersistenceError);
      expect((await w.raw.query('SELECT count(*)::int AS n FROM booking_tokens')).rows[0]?.n).toBe(0);
      await w.repos.bookingTokens.issue({ ...tokenOf('t-p', r, 'h-p'), keyId: '__proto__' }, T0);
      const counts = await w.repos.bookingTokens.countUsableByKeyId(T0);
      expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
      expect(Object.keys(counts)).toEqual(['__proto__']);
      await close(w);
    });

    it('revokeByUserAndAdvisor: solo el par indicado; conserva el primer motivo', async () => {
      const w = await world();
      const a = await newRequest(w, 'u-1', 'adv-1');
      const b = await newRequest(w, 'u-1', 'adv-2');
      await w.repos.bookingTokens.issue(tokenOf('ta', a, 'ha'), T0);
      await w.repos.bookingTokens.issue(tokenOf('tb', b, 'hb'), T0);
      await w.repos.bookingTokens.revokeByUserAndAdvisor('u-1', 'adv-1', 'CONSENT_REVOKED');
      await w.repos.bookingTokens.revokeByUserAndAdvisor('u-1', 'adv-1', 'REISSUED');
      const rows = await w.raw.query('SELECT id, status, revoked_reason FROM booking_tokens ORDER BY id');
      expect(rows.rows).toEqual([
        { id: 'ta', status: 'REVOKED', revoked_reason: 'CONSENT_REVOKED' },
        { id: 'tb', status: 'ACTIVE', revoked_reason: null },
      ]);
      await close(w);
    });
  });

  describe('citas', () => {
    async function ready(w: World): Promise<{ r: ConsultationRequest; token: BookingToken }> {
      const r = await newRequest(w, 'u-1', 'adv-1');
      const token = tokenOf('tok-1', r, 'h-1');
      await w.repos.bookingTokens.issue(token, T0);
      return { r, token };
    }

    it('el bloqueo de la solicitud serializa (determinista, con pg_locks): la espera termina en duplicate-active', async () => {
      const w = await world();
      const { r } = await ready(w);
      await w.repos.bookingTokens.issue(tokenOf('tok-2', r, 'h-2'), T0); // reemisión: tok-1 queda REVOKED, tok-2 vigente
      // Otra sesión retiene apptreq:<solicitud> y guarda la cita ganadora.
      await w.raw.query('BEGIN');
      await w.raw.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`apptreq:${r.id}`]);
      const waiting = w.repos.appointments.save(linkedOf('a-2', r, 'tok-2'), null);
      await waitUntilBlocked(w.raw, `apptreq:${r.id}`); // la sesión del adaptador está esperando el bloqueo
      await w.raw.query(
        `INSERT INTO appointments (id, advisor_id, provider, provider_booking_id, provider_updated, provider_etag, start_at, end_at, timezone, version, link, request_id, token_id, booking_status, confirmation_status, welcome_status)
         VALUES ('a-1','adv-1','GOOGLE_CALENDAR','ev-a-1',$1,'"e"',$2,$3,'UTC',1,'LINKED',$4,'tok-2','BOOKED','PENDING','PENDING')`,
        [at(1), at(24 * 60 * MIN), at(24 * 60 * MIN + MIN), r.id],
      );
      await w.raw.query('COMMIT');
      expect(await waiting).toBe('duplicate-active');
      expect(await w.repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', 'ev-a-2')).toBeUndefined();
      await close(w);
    });

    it('rollback: un CHECK roto (fin antes que inicio) da PersistenceError sin datos, no deja fila y libera el bloqueo', async () => {
      const w = await world();
      const { r } = await ready(w);
      const bad = linkedOf('a-bad', r, 'tok-1', { providerBookingId: SENTINEL, endAtUTC: at(1), startAtUTC: at(2 * MIN) });
      const error = await w.repos.appointments.save(bad, null).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(PersistenceError);
      expect((error as Error).message).not.toMatch(new RegExp(`${SENTINEL}|a-bad|tok-1`));
      expect((await w.raw.query('SELECT count(*)::int AS n FROM appointments')).rows[0]?.n).toBe(0);
      expect(await w.repos.appointments.save(linkedOf('a-ok', r, 'tok-1'), null)).toBe('saved'); // el bloqueo se liberó
      await close(w);
    });

    it('referencias ajenas: AppointmentInvariantError sin datos y sin escribir; nada de otro asesor se acepta', async () => {
      const w = await world();
      const { r } = await ready(w);
      const other = await newRequest(w, 'u-9', 'adv-2');
      const foreign = linkedOf('a-x', { ...r, advisorId: 'adv-2' }, 'tok-1', { providerBookingId: SENTINEL });
      const error = await w.repos.appointments.save({ ...foreign, requestId: other.id }, null).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(AppointmentInvariantError);
      expect((error as Error).message).not.toMatch(new RegExp(`${SENTINEL}|a-x|tok-1|${other.id}`));
      expect((await w.raw.query('SELECT count(*)::int AS n FROM appointments')).rows[0]?.n).toBe(0);
      await close(w);
    });

    it('aislamiento por asesor: el mismo id de proveedor convive en dos asesores y cada consulta ve solo la suya', async () => {
      const w = await world();
      const { r } = await ready(w);
      const r2 = await newRequest(w, 'u-2', 'adv-2');
      await w.repos.bookingTokens.issue(tokenOf('tok-b', r2, 'h-b'), T0);
      expect(await w.repos.appointments.save(linkedOf('a-1', r, 'tok-1', { providerBookingId: 'compartido' }), null)).toBe('saved');
      expect(await w.repos.appointments.save(linkedOf('a-2', r2, 'tok-b', { providerBookingId: 'compartido' }), null)).toBe('saved');
      expect((await w.repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', 'compartido'))?.id).toBe('a-1');
      expect((await w.repos.appointments.getByProviderId('adv-2', 'GOOGLE_CALENDAR', 'compartido'))?.id).toBe('a-2');
      expect((await w.repos.appointments.listByAdvisor('adv-2', { after: null, limit: 10 })).map((a) => a.id)).toEqual(['a-2']);
      await close(w);
    });

    it('la fecha y la versión hacen ida y vuelta sin perder milisegundos', async () => {
      const w = await world();
      const { r } = await ready(w);
      const start = new Date('2027-03-02T10:15:30.123Z');
      await w.repos.appointments.save(linkedOf('a-1', r, 'tok-1', { startAtUTC: start, endAtUTC: new Date(start.getTime() + MIN) }), null);
      const back = await w.repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', 'ev-a-1');
      expect(back?.startAtUTC.toISOString()).toBe('2027-03-02T10:15:30.123Z');
      expect(back?.version).toBe(1);
      await close(w);
    });
  });
});
