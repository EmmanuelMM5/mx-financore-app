import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { loadDbConfig } from '../src/db/config.js';
import { applyMigrations, loadMigrations } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import type { Consent, ConsultationRequest } from '../src/domain/types.js';
import { ConsentInvariantError } from '../src/repositories.js';
import { PgExecutor, PersistenceError } from '../src/repositories/postgres/executor.js';
import { createPostgresRepositories } from '../src/repositories/postgres/index.js';
import { closeClient, connect, DB_TESTS_CONFIGURED, dropOwnSchemas, newTempSchema, testConfig } from './db/harness.js';
import { seedBookingConfig } from './helpers.js';

// FA-03 B1.2: pruebas propias de los adaptadores PostgreSQL (el contrato compartido vive en
// repositories.contract.test.ts). Solo contra financore_test, en esquemas temporales `ft_<hex>`.
const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const T0 = new Date('2027-03-01T12:00:00Z');
const SENTINEL = 'SENTINELA-PRIVADA-9f3a';

const consentOf = (patch: Partial<Consent> = {}): Consent => ({
  id: 'c-1',
  type: 'SHARE_WITH_ADVISOR',
  userId: 'u-1',
  advisorId: 'adv-1',
  scope: ['contact'],
  version: '1',
  grantedAt: T0,
  revokedAt: null,
  revocationReason: null,
  supersededBy: null,
  ...patch,
});
const requestOf = (patch: Partial<ConsultationRequest> = {}): ConsultationRequest => ({
  id: 'r-1',
  opaqueFolio: 'F-1',
  userId: 'u-1',
  advisorId: 'adv-1',
  source: 'public',
  status: 'CONTACT_PENDING',
  consentId: 'c-1',
  createdAt: T0,
  ...patch,
});

async function world(): Promise<{ schema: string; pool: pg.Pool; repos: ReturnType<typeof createPostgresRepositories>; raw: pg.Client }> {
  const schema = newTempSchema();
  const admin = await connect();
  await applyMigrations(admin, loadMigrations(MIGRATIONS_DIR), schema);
  await closeClient(admin);
  const pool = createPool(testConfig(), { schema, max: 4 });
  const raw = await connect(schema);
  await raw.query("INSERT INTO advisors (id, tenant_id, status, contact_channels) VALUES ('adv-1', 't', 'ACTIVE', ARRAY['EMAIL']::text[])");
  return { schema, pool, repos: createPostgresRepositories(pool), raw };
}

describe('fábrica del pool (sin conectar)', () => {
  it('rechaza base distinta de la del destino, rol ajeno, host no loopback y esquemas no permitidos', () => {
    const ok = loadDbConfig({ ...process.env, PGPORT: '54329' }, 'test'); // no conecta: el pool es perezoso
    expect(() => createPool({ ...ok, database: 'financore_dev' })).toThrow();
    expect(() => createPool({ ...ok, user: 'postgres' })).toThrow();
    expect(() => createPool({ ...ok, host: '10.0.0.5' })).toThrow();
    expect(() => createPool(ok, { schema: 'public' })).toThrow();
    expect(() => createPool(ok, { schema: 'ft_zzzzzzzzzzzz' })).toThrow();
    expect(() => createPool(ok, { max: 0 })).toThrow(RangeError);
    expect(() => createPool(ok, { max: 51 })).toThrow(RangeError);
  });

  it('ft_<hex> solo se permite con destino test', () => {
    const dev = loadDbConfig({ ...process.env, PGPORT: '54329' }, 'dev');
    expect(() => createPool(dev, { schema: 'ft_0123456789ab' })).toThrow();
  });
});

describe.skipIf(!DB_TESTS_CONFIGURED)('adaptadores PostgreSQL (financore_test, esquemas temporales)', () => {
  afterAll(dropOwnSchemas);

  it('create: si falla a mitad no deja solicitud ni clave, y repetir la misma clave la crea', async () => {
    const { pool, repos, raw } = await world();
    await repos.consents.grantShare(consentOf(), T0);
    // consent_id inexistente => la clave foránea falla DENTRO de la transacción.
    await expect(repos.requests.create(requestOf({ consentId: 'no-existe' }), 'k1')).rejects.toBeInstanceOf(PersistenceError);
    expect((await raw.query('SELECT count(*)::int n FROM consultation_requests')).rows[0].n).toBe(0);
    expect((await raw.query('SELECT count(*)::int n FROM request_idempotency')).rows[0].n).toBe(0);
    const again = await repos.requests.create(requestOf(), 'k1');
    expect(again.kind).toBe('created');
    await closeClient(raw);
    await pool.end();
  });

  it('create: el bloqueo de la clave serializa reintentos (determinista): el que espera recibe replayed, no active-duplicate', async () => {
    const { pool, repos, raw } = await world();
    await repos.consents.grantShare(consentOf(), T0);
    // Otra transacción retiene el bloqueo de (usuario, clave) y crea la solicitud original.
    await raw.query('BEGIN');
    await raw.query("SELECT pg_advisory_xact_lock(hashtextextended('idem:u-1:k-serial', 0))");
    let settled = false;
    const waiting = repos.requests.create(requestOf({ id: 'r-2', opaqueFolio: 'F-2' }), 'k-serial').finally(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(settled).toBe(false); // sigue esperando el bloqueo
    await raw.query("INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r-0','F-0','u-1','adv-1','public','CONTACT_PENDING','c-1', $1)", [T0]);
    await raw.query("INSERT INTO request_idempotency (user_id, idem_key, request_id) VALUES ('u-1','k-serial','r-0')");
    await raw.query('COMMIT');
    const result = await waiting;
    expect(result.kind).toBe('replayed');
    if (result.kind === 'replayed') expect(result.request.id).toBe('r-0');
    await closeClient(raw);
    await pool.end();
  });

  it('el error no filtra datos: solo el SQLSTATE, sin mensaje de pg, ids ni valores', async () => {
    const { pool, repos, raw } = await world();
    await repos.consents.grantShare(consentOf(), T0);
    const error = await repos.requests.create(requestOf({ id: SENTINEL, opaqueFolio: SENTINEL, consentId: SENTINEL }), SENTINEL).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PersistenceError);
    const e = error as PersistenceError;
    expect(e.code).toBe('23503');
    expect(`${e.message} ${e.stack ?? ''} ${JSON.stringify(e)}`).not.toContain(SENTINEL);
    expect(e.message).toBe('Error de persistencia (SQLSTATE 23503).');
    await closeClient(raw);
    await pool.end();
  });

  it('grantedAt futuro: error de invariante y no se guarda nada', async () => {
    const { pool, repos, raw } = await world();
    await expect(repos.consents.grantShare(consentOf({ grantedAt: new Date(T0.getTime() + 1) }), T0)).rejects.toBeInstanceOf(ConsentInvariantError);
    expect((await raw.query('SELECT count(*)::int n FROM consents')).rows[0].n).toBe(0);
    await closeClient(raw);
    await pool.end();
  });

  it('booking_config hace ida y vuelta (updatedAt vuelve a ser Date) y no toca otros campos', async () => {
    const { pool, repos, raw } = await world();
    const config = seedBookingConfig('adv-1');
    const updated = await repos.advisors.updateBookingConfig('adv-1', config);
    expect(updated?.bookingConfig?.updatedAt).toBeInstanceOf(Date);
    expect(updated?.bookingConfig?.updatedAt.getTime()).toBe(config.updatedAt.getTime());
    expect(updated?.tenantId).toBe('t');
    expect(await repos.advisors.updateBookingConfig('no-existe', config)).toBeUndefined();
    expect(await repos.advisors.get('no-existe')).toBeUndefined();
    await closeClient(raw);
    await pool.end();
  });

  it('una fila corrupta de booking_config falla sin exponer su contenido', async () => {
    const { pool, repos, raw } = await world();
    await raw.query('UPDATE advisors SET booking_config = $1::jsonb WHERE id = $2', [JSON.stringify({ provider: SENTINEL, updatedAt: 'no-es-fecha' }), 'adv-1']);
    const error = await repos.advisors.get('adv-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message) + String((error as Error).stack)).not.toContain(SENTINEL);
    await closeClient(raw);
    await pool.end();
  });

  it('aislamiento: las operaciones escriben solo en el esquema temporal, nunca en public ni financore', async () => {
    const { schema, pool, repos, raw } = await world();
    await repos.consents.grantShare(consentOf(), T0);
    await repos.requests.create(requestOf(), 'k1');
    const admin = await connect();
    const where = await admin.query(
      "SELECT table_schema, count(*)::int AS n FROM information_schema.tables WHERE table_name = 'consultation_requests' AND table_schema NOT IN ('information_schema','pg_catalog') GROUP BY 1",
    );
    const own = where.rows.find((r) => r.table_schema === schema);
    expect(own?.n).toBe(1);
    expect(where.rows.filter((r) => r.table_schema === 'public' || r.table_schema === 'financore')).toEqual([]);
    expect((await raw.query('SELECT count(*)::int n FROM consultation_requests')).rows[0].n).toBe(1);
    await closeClient(admin);
    await closeClient(raw);
    await pool.end();
  });

  it('PgExecutor.run: reintenta de forma acotada ante 40001 y luego falla con el SQLSTATE', async () => {
    const { pool, raw } = await world();
    const db = new PgExecutor(pool);
    let attempts = 0;
    const flaky = db.run(async () => {
      attempts++;
      throw Object.assign(new Error('serialización'), { code: '40001' });
    });
    await expect(flaky).rejects.toMatchObject({ code: '40001' });
    expect(attempts).toBe(4);
    let okAttempts = 0;
    const result = await db.run(async () => {
      okAttempts++;
      if (okAttempts < 3) throw Object.assign(new Error('x'), { code: '40P01' });
      return 'listo';
    });
    expect(result).toBe('listo');
    expect(okAttempts).toBe(3);
    // Un error que no es reintentable no se repite.
    let once = 0;
    await expect(db.run(async () => { once++; throw Object.assign(new Error('x'), { code: '23505' }); })).rejects.toMatchObject({ code: '23505' });
    expect(once).toBe(1);
    await closeClient(raw);
    await pool.end();
  });

  it('los repositorios de B1.3 fallan de forma explícita', async () => {
    const { pool, repos, raw } = await world();
    expect(() => (repos.connections as unknown as Record<string, unknown>).cualquiera).toThrow(/B1\.3/);
    expect(() => (repos.bookingTokens as unknown as Record<string, unknown>).cualquiera).toThrow(/B1\.3/);
    expect(() => (repos.appointments as unknown as Record<string, unknown>).cualquiera).toThrow(/B1\.3/);
    await closeClient(raw);
    await pool.end();
  });
});
