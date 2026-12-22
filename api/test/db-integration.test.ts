import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MigrationError } from '../src/db/errors.js';
import { assertServerIdentity } from '../src/db/guard.js';
import {
  applyMigrations,
  checksumOf,
  loadMigrations,
  migrationLockKey,
  planMigrations,
  type Migration,
} from '../src/db/migrate.js';
import {
  closeClient,
  connect,
  DB_TESTS_CONFIGURED,
  dropOwnSchemas,
  newTempSchema,
  schemaExists,
  testConfig,
} from './db/harness.js';

// Pruebas contra PostgreSQL 18 REAL (financore_test). Se omiten, con aviso visible, si no hay
// configuración (PGPORT). Ver api/README.md (B1.1c). Cada ejecución crea esquemas ft_<hex> propios
// y solo borra esos.
if (!DB_TESTS_CONFIGURED) {
  console.warn('[db-integration] OMITIDAS: define PGPORT (y pgpass.conf) para ejecutarlas contra financore_test.');
}

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const SECRET_MARK = 'S3cr3t-NO-DEBE-SALIR';
const T0 = '2027-03-01T12:00:00Z';
const T1 = '2027-03-01T13:00:00Z';
const TABLES = [
  'advisors',
  'appointments',
  'booking_tokens',
  'calendar_connections',
  'consents',
  'consultation_requests',
  'request_idempotency',
  'schema_migrations',
];

const real = (): Migration[] => loadMigrations(MIGRATIONS_DIR);
/** Versiones de las migraciones reales, en orden. Las sintéticas de las pruebas siguen a la última. */
const REAL_VERSIONS = (): number[] => real().map((m) => m.version);
const NEXT = (k = 1): number => Math.max(...REAL_VERSIONS()) + k;
const mk = (version: number, name: string, sql: string): Migration => ({ version, name, sql, checksum: checksumOf(sql) });

/** Esquema nuevo con 0001 aplicado, en una conexión dedicada ya con search_path fijo. */
async function migratedSchema(): Promise<{ schema: string; db: pg.Client }> {
  const schema = newTempSchema();
  const db = await connect();
  await applyMigrations(db, real(), schema);
  return { schema, db };
}

const tablesIn = async (db: pg.Client, schema: string): Promise<string[]> =>
  (await db.query('SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename', [schema])).rows.map((r) => String(r.tablename));

const lockIsFree = async (key: string): Promise<boolean> => {
  const probe = await connect();
  try {
    const r = await probe.query('SELECT pg_try_advisory_lock($1::bigint) AS got', [key]);
    if (r.rows[0]?.got === true) await probe.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
    return r.rows[0]?.got === true;
  } finally {
    await closeClient(probe);
  }
};

describe.skipIf(!DB_TESTS_CONFIGURED)('PostgreSQL 18 real: identidad y aislamiento', () => {
  afterAll(dropOwnSchemas);

  it('la guardia verifica en el servidor: financore_test, financore_app, loopback, PG 18, sin superusuario', async () => {
    const db = await connect();
    const identity = await assertServerIdentity(db, testConfig());
    expect(identity).toMatchObject({ database: 'financore_test', user: 'financore_app', superuser: false });
    expect(identity.versionNum).toBeGreaterThanOrEqual(180000);
    expect(identity.versionNum).toBeLessThan(190000);
    expect(['127.0.0.1', '::1']).toContain(identity.serverAddress);
  });

  it('la base de pruebas no es la de desarrollo (el arnés nunca apunta a financore_dev)', () => {
    expect(testConfig().database).toBe('financore_test');
    expect(testConfig().target).toBe('test');
  });
});

describe.skipIf(!DB_TESTS_CONFIGURED)('migraciones reales', () => {
  afterAll(dropOwnSchemas);

  it('desde cero: crea el esquema temporal, las 7 tablas más schema_migrations, y nada en public', async () => {
    const schema = newTempSchema();
    const db = await connect();
    expect(await schemaExists(db, schema)).toBe(false);
    const result = await applyMigrations(db, real(), schema);
    expect(result.appliedNow).toEqual(REAL_VERSIONS());
    expect(await tablesIn(db, schema)).toEqual(TABLES);
    const stray = await db.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)", [TABLES]);
    expect(stray.rows[0]?.n).toBe(0);
    const row = await db.query(`SELECT version, name, checksum FROM "${schema}".schema_migrations`);
    expect(row.rows).toEqual(real().map((m) => ({ version: m.version, name: m.name, checksum: m.checksum })));
  });

  it('idempotente: repetir no cambia nada y no vuelve a crear', async () => {
    const { schema, db } = await migratedSchema();
    const before = await db.query(`SELECT applied_at FROM "${schema}".schema_migrations`);
    const again = await applyMigrations(db, real(), schema);
    expect(again.appliedNow).toEqual([]);
    const after = await db.query(`SELECT applied_at FROM "${schema}".schema_migrations`);
    expect(after.rows).toEqual(before.rows);
  });

  it('checksum alterado: aborta sin tocar nada y libera el bloqueo', async () => {
    const { schema, db } = await migratedSchema();
    await db.query(`UPDATE "${schema}".schema_migrations SET checksum = $1 WHERE version = 1`, ['a'.repeat(64)]);
    const tablesBefore = await tablesIn(db, schema);
    const error = await applyMigrations(db, real(), schema).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).code).toBe('CHECKSUM_MISMATCH');
    expect(await tablesIn(db, schema)).toEqual(tablesBefore);
    expect(await lockIsFree(migrationLockKey(schema))).toBe(true);
  });

  it('rollback: una migración que falla a mitad no deja ni su tabla ni su fila; las reales quedan; sin fugas en el error', async () => {
    const { schema, db } = await migratedSchema();
    const broken = mk(NEXT(), 'rota', `CREATE TABLE zz_parcial (x int);\nINSERT INTO zz_parcial VALUES (1);\nSELECT 1/0 AS "${SECRET_MARK}";`);
    const error = await applyMigrations(db, [...real(), broken], schema).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as Error).message).toBe(`Migración ${String(NEXT()).padStart(4, '0')}: error de base de datos (SQLSTATE 22012).`);
    expect((error as Error).message).not.toContain(SECRET_MARK);
    expect(await tablesIn(db, schema)).not.toContain('zz_parcial');
    const rows = await db.query(`SELECT version FROM "${schema}".schema_migrations ORDER BY version`);
    expect(rows.rows.map((r) => r.version)).toEqual(REAL_VERSIONS());
    expect(await lockIsFree(migrationLockKey(schema))).toBe(true);
    // Tras corregirla, la misma conexión puede aplicar la versión buena.
    const fixed = mk(NEXT(), 'rota', 'CREATE TABLE zz_ok (x int);');
    expect((await applyMigrations(db, [...real(), fixed], schema)).appliedNow).toEqual([NEXT()]);
  });

  it('simulación real: no crea el esquema ni escribe; después de aplicar no queda nada pendiente', async () => {
    const schema = newTempSchema();
    const db = await connect();
    const plan = await planMigrations(db, real(), schema);
    expect(plan).toMatchObject({ schema, schemaExists: false, canCreate: true });
    expect(plan.pending.map((p) => p.version)).toEqual(REAL_VERSIONS());
    expect(plan.pending[0]?.objects).toContain('table appointments');
    expect(await schemaExists(db, schema)).toBe(false);
    await applyMigrations(db, real(), schema);
    const after = await planMigrations(db, real(), schema);
    expect(after.pending).toEqual([]);
    expect(after.applied.map((a) => a.version)).toEqual(REAL_VERSIONS());
  });

  it('la simulación es de solo lectura incluso si se intenta escribir en su transacción', async () => {
    const { schema, db } = await migratedSchema();
    await db.query('BEGIN READ ONLY');
    const error = await db.query(`INSERT INTO "${schema}".advisors (id, tenant_id, status, contact_channels) VALUES ('x','t','ACTIVE','{EMAIL}')`).catch((e: { code?: string }) => e);
    expect((error as { code?: string }).code).toBe('25006');
    await db.query('ROLLBACK');
  });
});

describe.skipIf(!DB_TESTS_CONFIGURED)('migraciones concurrentes y bloqueos', () => {
  afterAll(dropOwnSchemas);

  it('cuatro ejecutores simultáneos: cada migración se aplica exactamente una vez', async () => {
    const schema = newTempSchema();
    const clients = await Promise.all([connect(), connect(), connect(), connect()]);
    const results = await Promise.all(clients.map((c) => applyMigrations(c, real(), schema)));
    const applied = results.flatMap((r) => r.appliedNow);
    expect(applied.sort((a, b) => a - b)).toEqual(REAL_VERSIONS());
    const check = clients[0] as pg.Client;
    const rows = await check.query(`SELECT count(*)::int AS n FROM "${schema}".schema_migrations`);
    expect(rows.rows[0]?.n).toBe(REAL_VERSIONS().length);
    expect(await lockIsFree(migrationLockKey(schema))).toBe(true);
  });

  it('dos migraciones nuevas en carrera: orden y unicidad se conservan', async () => {
    const schema = newTempSchema();
    const migrations = [...real(), mk(NEXT(1), 'extra_a', 'CREATE TABLE extra_a (x int);'), mk(NEXT(2), 'extra_b', 'CREATE TABLE extra_b (x int);')];
    const clients = await Promise.all([connect(), connect(), connect()]);
    const results = await Promise.all(clients.map((c) => applyMigrations(c, migrations, schema)));
    expect(results.flatMap((r) => r.appliedNow).sort((a, b) => a - b)).toEqual([...REAL_VERSIONS(), NEXT(1), NEXT(2)]);
    const rows = await (clients[0] as pg.Client).query(`SELECT version FROM "${schema}".schema_migrations ORDER BY version`);
    expect(rows.rows.map((r) => r.version)).toEqual([...REAL_VERSIONS(), NEXT(1), NEXT(2)]);
  });

  it('el bloqueo está en la misma conexión: un ejecutor espera mientras otro lo retiene y avanza al liberarlo', async () => {
    const schema = newTempSchema();
    const key = migrationLockKey(schema);
    const holder = await connect();
    const runner = await connect();
    await holder.query('SELECT pg_advisory_lock($1::bigint)', [key]);
    let finished = false;
    const run = applyMigrations(runner, real(), schema).then((r) => {
      finished = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(finished).toBe(false);
    // Solo cuenta la espera por ESTA clave: los bloqueos advisory son globales a la base.
    const waiting = await holder.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND ((classid::bigint << 32) | objid::bigint) = $1::bigint", [key]);
    expect(waiting.rows[0]?.n).toBeGreaterThanOrEqual(1);
    expect(await schemaExists(holder, schema)).toBe(false);
    await holder.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
    expect((await run).appliedNow).toEqual(REAL_VERSIONS());
  });

  it('si el titular del bloqueo muere (conexión terminada), el bloqueo se libera y el ejecutor continúa', async () => {
    const schema = newTempSchema();
    const key = migrationLockKey(schema);
    const holder = await connect();
    const runner = await connect();
    const killer = await connect();
    const pid = Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid);
    await holder.query('SELECT pg_advisory_lock($1::bigint)', [key]);
    const run = applyMigrations(runner, real(), schema);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const killed = await killer.query('SELECT pg_terminate_backend($1) AS ok', [pid]);
    expect(killed.rows[0]?.ok).toBe(true);
    expect((await run).appliedNow).toEqual(REAL_VERSIONS());
  });

  it('el bloqueo se libera tras éxito: otra conexión lo obtiene de inmediato', async () => {
    const { schema } = await migratedSchema();
    expect(await lockIsFree(migrationLockKey(schema))).toBe(true);
  });

  it('esquemas distintos no se bloquean entre sí', async () => {
    const a = newTempSchema();
    const b = newTempSchema();
    expect(migrationLockKey(a)).not.toBe(migrationLockKey(b));
    const holder = await connect();
    await holder.query('SELECT pg_advisory_lock($1::bigint)', [migrationLockKey(a)]);
    const runner = await connect();
    expect((await applyMigrations(runner, real(), b)).appliedNow).toEqual(REAL_VERSIONS());
    await holder.query('SELECT pg_advisory_unlock($1::bigint)', [migrationLockKey(a)]);
  });
});

// ---------------------------------------------------------------------------------------------
// Integridad: cada restricción rechaza lo que debe. Cada prueba corre en una transacción que se
// revierte; cada violación, en un SAVEPOINT.
async function violation(db: pg.Client, sql: string, params: unknown[] = []): Promise<{ code: string; constraint: string | undefined }> {
  await db.query('SAVEPOINT probe');
  try {
    await db.query(sql, params);
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT probe');
    const err = e as { code?: string; constraint?: string };
    return { code: String(err.code), constraint: err.constraint };
  }
  await db.query('RELEASE SAVEPOINT probe');
  throw new Error('Se esperaba una violación y la sentencia tuvo éxito.');
}

const ok = async (db: pg.Client, sql: string, params: unknown[] = []): Promise<void> => {
  await db.query('SAVEPOINT probe');
  try {
    await db.query(sql, params);
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT probe');
    throw new Error(`Se esperaba éxito y falló con SQLSTATE ${(e as { code?: string }).code}.`);
  }
  await db.query('RELEASE SAVEPOINT probe');
};

const advisor = (db: pg.Client, id: string) =>
  db.query("INSERT INTO advisors (id, tenant_id, status, contact_channels) VALUES ($1, 't', 'ACTIVE', '{EMAIL}')", [id]);
const consent = (db: pg.Client, id: string, user: string, adv: string, revoked = false) =>
  db.query(
    `INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at, revoked_at, revocation_reason)
     VALUES ($1, 'SHARE_WITH_ADVISOR', $2, $3, '{assessment}', '1', $4, $5, $6)`,
    [id, user, adv, T0, revoked ? T1 : null, revoked ? 'USER_REQUEST' : null],
  );
const request = (db: pg.Client, id: string, user: string, adv: string, consentId: string, status = 'REQUESTED') =>
  db.query(
    'INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now())',
    [id, `FOLIO-${id}`, user, adv, 'web', status, consentId],
  );
const token = (db: pg.Client, id: string, req: string, user: string, adv: string, hash: string, status = 'ACTIVE') =>
  db.query(
    `INSERT INTO booking_tokens (id, request_id, user_id, advisor_id, hash, key_id, status, revoked_reason, issued_at, expires_at, linked_at)
     VALUES ($1, $2, $3, $4, $5, 'k1', $6, $7, $8, '2027-03-04T12:00:00Z', $9)`,
    [id, req, user, adv, hash, status, status === 'REVOKED' ? 'REISSUED' : null, T0, status === 'LINKED' ? T1 : null],
  );
const APPT_COLS = 'id, advisor_id, provider, provider_booking_id, start_at, end_at, timezone, version';
const linkedAppt = (db: pg.Client, id: string, adv: string, req: string, tok: string, status = 'BOOKED') =>
  db.query(
    `INSERT INTO appointments (${APPT_COLS}, link, request_id, token_id, booking_status, confirmation_status, welcome_status)
     VALUES ($1, $2, 'GOOGLE_CALENDAR', $3, $4, $5, 'America/Mexico_City', 1, 'LINKED', $6, $7, $8, 'PENDING', 'PENDING')`,
    [id, adv, `ev-${id}`, T0, T1, req, tok, status],
  );

describe.skipIf(!DB_TESTS_CONFIGURED)('integridad: CHECK, claves foráneas e índices únicos parciales', () => {
  let db: pg.Client;
  beforeAll(async () => {
    const migrated = await migratedSchema();
    db = migrated.db;
  });
  afterAll(dropOwnSchemas);
  beforeEach(async () => {
    await db.query('BEGIN');
    await advisor(db, 'adv-1');
    await advisor(db, 'adv-2');
  });
  afterEach(async () => {
    await db.query('ROLLBACK');
  });

  it('asesores: forma del id y estado', async () => {
    expect(await violation(db, "INSERT INTO advisors (id, tenant_id, status, contact_channels) VALUES ('mal id!', 't', 'ACTIVE', '{EMAIL}')")).toEqual({ code: '23514', constraint: 'advisors_id_shape' });
    expect(await violation(db, "INSERT INTO advisors (id, tenant_id, status, contact_channels) VALUES ('adv-9', 't', 'OTRO', '{EMAIL}')")).toEqual({ code: '23514', constraint: 'advisors_status_valid' });
    expect(await violation(db, "INSERT INTO advisors (id, tenant_id, status, contact_channels) VALUES ('adv-1', 't', 'ACTIVE', '{EMAIL}')")).toMatchObject({ code: '23505' });
  });

  it('consentimientos: un único vigente por usuario y asesor; revocado + nuevo sí; otro asesor sí', async () => {
    await consent(db, 'c1', 'user-a', 'adv-1');
    expect(await violation(db, "INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at) VALUES ('c2','SHARE_WITH_ADVISOR','user-a','adv-1','{contact}','1',$1)", [T0])).toEqual({ code: '23505', constraint: 'consents_one_active_per_user_advisor' });
    await ok(db, "INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at) VALUES ('c3','SHARE_WITH_ADVISOR','user-a','adv-2','{contact}','1',$1)", [T0]);
    await consent(db, 'c4', 'user-b', 'adv-1', true);
    await ok(db, "INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at) VALUES ('c5','SHARE_WITH_ADVISOR','user-b','adv-1','{contact}','1',$1)", [T0]);
  });

  it('consentimientos: coherencia de revocación, alcance y claves foráneas', async () => {
    const base = "INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at";
    expect(await violation(db, `${base}, revoked_at) VALUES ('x1','SHARE_WITH_ADVISOR','u','adv-1','{contact}','1',$1,$1)`, [T0])).toEqual({ code: '23514', constraint: 'consents_revocation_coherent' });
    expect(await violation(db, `${base}) VALUES ('x2','SHARE_WITH_ADVISOR','u','adv-1','{}','1',$1)`, [T0])).toEqual({ code: '23514', constraint: 'consents_scope_valid' });
    expect(await violation(db, `${base}) VALUES ('x3','SHARE_WITH_ADVISOR','u','adv-1','{ssn}','1',$1)`, [T0])).toEqual({ code: '23514', constraint: 'consents_scope_valid' });
    expect(await violation(db, `${base}) VALUES ('x4','OTRO','u','adv-1','{contact}','1',$1)`, [T0])).toEqual({ code: '23514', constraint: 'consents_type_valid' });
    expect(await violation(db, `${base}) VALUES ('x5','SHARE_WITH_ADVISOR','u','no-existe','{contact}','1',$1)`, [T0])).toMatchObject({ code: '23503' });
    expect(await violation(db, `${base}, revoked_at, revocation_reason, superseded_by) VALUES ('x6','SHARE_WITH_ADVISOR','u','adv-1','{contact}','1',$1,$1,'USER_REQUEST','x7')`, [T0])).toEqual({ code: '23514', constraint: 'consents_superseded_coherent' });
  });

  it('reemplazo de consentimiento: revocar el anterior antes de insertar el nuevo; superseded_by se valida al confirmar', async () => {
    await consent(db, 'old', 'user-a', 'adv-1');
    await db.query("UPDATE consents SET revoked_at = $1, revocation_reason = 'SUPERSEDED', superseded_by = 'new' WHERE id = 'old'", [T1]);
    await db.query("INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at) VALUES ('new','SHARE_WITH_ADVISOR','user-a','adv-1','{assessment}','2',$1)", [T1]);
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    await db.query('SET CONSTRAINTS ALL DEFERRED');
    // Una referencia a un consentimiento inexistente sí falla al validarse.
    await consent(db, 'old2', 'user-c', 'adv-1');
    await db.query("UPDATE consents SET revoked_at = $1, revocation_reason = 'SUPERSEDED', superseded_by = 'fantasma' WHERE id = 'old2'", [T1]);
    expect(await violation(db, 'SET CONSTRAINTS ALL IMMEDIATE')).toMatchObject({ code: '23503' });
  });

  it('solicitudes: una abierta por usuario y asesor; cerrada + nueva sí; estado, folio y claves foráneas', async () => {
    await consent(db, 'c1', 'user-a', 'adv-1');
    await consent(db, 'c2', 'user-a', 'adv-2');
    await request(db, 'r1', 'user-a', 'adv-1', 'c1');
    expect(await violation(db, "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r2','F2','user-a','adv-1','web','CONTACT_PENDING','c1', now())")).toEqual({ code: '23505', constraint: 'consultation_requests_one_open_per_user_advisor' });
    await ok(db, "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r3','F3','user-a','adv-2','web','REQUESTED','c2', now())");
    await db.query("UPDATE consultation_requests SET status = 'CLOSED' WHERE id = 'r1'");
    await ok(db, "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r4','F4','user-a','adv-1','web','REQUESTED','c1', now())");
    expect(await violation(db, "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r5','F4','user-z','adv-1','web','REQUESTED','c1', now())")).toEqual({ code: '23505', constraint: 'consultation_requests_folio_unique' });
    expect(await violation(db, "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r6','F6','user-y','adv-1','web','RARO','c1', now())")).toEqual({ code: '23514', constraint: 'consultation_requests_status_valid' });
    expect(await violation(db, "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r7','F7','user-y','adv-1','web','REQUESTED','sin-consent', now())")).toMatchObject({ code: '23503' });
    expect(await violation(db, "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r8','F8','user-y','nadie','web','REQUESTED','c1', now())")).toMatchObject({ code: '23503' });
  });

  it('idempotencia: clave primaria (usuario, clave) y clave foránea a la solicitud', async () => {
    await consent(db, 'c1', 'user-a', 'adv-1');
    await request(db, 'r1', 'user-a', 'adv-1', 'c1');
    await ok(db, "INSERT INTO request_idempotency (user_id, idem_key, request_id) VALUES ('user-a', 'k1', 'r1')");
    expect(await violation(db, "INSERT INTO request_idempotency (user_id, idem_key, request_id) VALUES ('user-a', 'k1', 'r1')")).toMatchObject({ code: '23505' });
    await ok(db, "INSERT INTO request_idempotency (user_id, idem_key, request_id) VALUES ('user-b', 'k1', 'r1')");
    expect(await violation(db, "INSERT INTO request_idempotency (user_id, idem_key, request_id) VALUES ('user-a', 'k2', 'fantasma')")).toMatchObject({ code: '23503' });
  });

  it('conexiones: arrendamiento coherente, generación no negativa, estado y proveedor', async () => {
    const base = "INSERT INTO calendar_connections (advisor_id, provider, calendar_id, status, connected_at";
    expect(await violation(db, `${base}, lease_owner) VALUES ('adv-1','GOOGLE_CALENDAR','cal','ACTIVE',$1,'o1')`, [T0])).toEqual({ code: '23514', constraint: 'calendar_connections_lease_coherent' });
    expect(await violation(db, `${base}, lease_until) VALUES ('adv-1','GOOGLE_CALENDAR','cal','ACTIVE',$1,$1)`, [T0])).toEqual({ code: '23514', constraint: 'calendar_connections_lease_coherent' });
    expect(await violation(db, `${base}, lease_generation) VALUES ('adv-1','GOOGLE_CALENDAR','cal','ACTIVE',$1,-1)`, [T0])).toEqual({ code: '23514', constraint: 'calendar_connections_generation_valid' });
    expect(await violation(db, `${base}) VALUES ('adv-1','GOOGLE_CALENDAR','cal','RARO',$1)`, [T0])).toEqual({ code: '23514', constraint: 'calendar_connections_status_valid' });
    expect(await violation(db, `${base}) VALUES ('adv-1','OTRO','cal','ACTIVE',$1)`, [T0])).toEqual({ code: '23514', constraint: 'calendar_connections_provider_valid' });
    expect(await violation(db, `${base}, consecutive_failures) VALUES ('adv-1','GOOGLE_CALENDAR','cal','ACTIVE',$1,-1)`, [T0])).toEqual({ code: '23514', constraint: 'calendar_connections_failures_valid' });
    await ok(db, `${base}, lease_owner, lease_until) VALUES ('adv-1','GOOGLE_CALENDAR','cal','ACTIVE',$1,'o1',$1)`, [T0]);
    expect(await violation(db, `${base}) VALUES ('adv-1','GOOGLE_CALENDAR','cal','ACTIVE',$1)`, [T0])).toMatchObject({ code: '23505' });
  });

  it('tokens: key_id obligatorio y con forma; un vivo por solicitud; hash único por asesor; coherencia de estados', async () => {
    await consent(db, 'c1', 'user-a', 'adv-1');
    await consent(db, 'c2', 'user-b', 'adv-1');
    await request(db, 'r1', 'user-a', 'adv-1', 'c1');
    await request(db, 'r2', 'user-b', 'adv-1', 'c2');
    const cols = 'id, request_id, user_id, advisor_id, hash, key_id, status, revoked_reason, issued_at, expires_at, linked_at';
    expect(await violation(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t0','r1','user-a','adv-1','h0',NULL,'ACTIVE',NULL,$1,'2027-03-04T12:00:00Z',NULL)`, [T0])).toMatchObject({ code: '23502' });
    expect(await violation(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t0','r1','user-a','adv-1','h0','clave con espacios','ACTIVE',NULL,$1,'2027-03-04T12:00:00Z',NULL)`, [T0])).toEqual({ code: '23514', constraint: 'booking_tokens_key_id_shape' });
    await token(db, 't1', 'r1', 'user-a', 'adv-1', 'h1');
    expect(await violation(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t2','r1','user-a','adv-1','h2','k1','LINKED',NULL,$1,'2027-03-04T12:00:00Z',$1)`, [T0])).toEqual({ code: '23505', constraint: 'booking_tokens_one_live_per_request' });
    expect(await violation(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t3','r2','user-b','adv-1','h1','k1','ACTIVE',NULL,$1,'2027-03-04T12:00:00Z',NULL)`, [T0])).toEqual({ code: '23505', constraint: 'booking_tokens_hash_per_advisor' });
    await ok(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t4','r2','user-b','adv-2','h1','k1','ACTIVE',NULL,$1,'2027-03-04T12:00:00Z',NULL)`, [T0]);
    await db.query("UPDATE booking_tokens SET status = 'REVOKED', revoked_reason = 'REISSUED' WHERE id = 't1'");
    await ok(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t5','r1','user-a','adv-1','h5','k2','ACTIVE',NULL,$1,'2027-03-04T12:00:00Z',NULL)`, [T0]);
    expect(await violation(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t6','r2','user-b','adv-1','h6','k1','REVOKED',NULL,$1,'2027-03-04T12:00:00Z',NULL)`, [T0])).toEqual({ code: '23514', constraint: 'booking_tokens_revocation_coherent' });
    expect(await violation(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t7','r2','user-b','adv-1','h7','k1','LINKED',NULL,$1,'2027-03-04T12:00:00Z',NULL)`, [T0])).toEqual({ code: '23514', constraint: 'booking_tokens_linked_coherent' });
    expect(await violation(db, `INSERT INTO booking_tokens (${cols}) VALUES ('t8','r2','user-b','adv-1','h8','k1','ACTIVE',NULL,$1,$1,NULL)`, [T0])).toEqual({ code: '23514', constraint: 'booking_tokens_expiry_valid' });
  });

  describe('citas', () => {
    beforeEach(async () => {
      await consent(db, 'c1', 'user-a', 'adv-1');
      await request(db, 'r1', 'user-a', 'adv-1', 'c1');
      await token(db, 't1', 'r1', 'user-a', 'adv-1', 'h1');
    });
    const unmatched = (id: string, extra = '', reason = 'NO_CODE') =>
      `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status${extra ? ', ' + extra.split('=')[0] : ''})
       VALUES ('${id}', 'adv-1', 'GOOGLE_CALENDAR', 'ev-${id}', '${T0}', '${T1}', 'UTC', 1, 'UNMATCHED', '${reason}', 'ACTIVE'${extra ? ', ' + extra.split('=')[1] : ''})`;

    it('LINKED válida; un UNMATCHED válido; PENDING_VALIDATION válido', async () => {
      await ok(db, `INSERT INTO appointments (${APPT_COLS}, link, request_id, token_id, booking_status, confirmation_status, welcome_status) VALUES ('a1','adv-1','GOOGLE_CALENDAR','ev-a1','${T0}','${T1}','UTC',1,'LINKED','r1','t1','BOOKED','PENDING','PENDING')`);
      await ok(db, unmatched('u1'));
      await ok(db, `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status) VALUES ('p1','adv-1','GOOGLE_CALENDAR','ev-p1','${T0}','${T1}','UTC',1,'PENDING_VALIDATION','CREATED_MISSING','ACTIVE')`);
    });

    it('un UNMATCHED o PENDING_VALIDATION no puede tener requestId, token ni BOOKED', async () => {
      expect(await violation(db, unmatched('u2', "request_id='r1'"))).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, unmatched('u3', "token_id='t1'"))).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, unmatched('u4', "booking_status='BOOKED'"))).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, unmatched('u5', '', 'MOTIVO_RARO'))).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, `INSERT INTO appointments (${APPT_COLS}, link, request_id, reason, provider_status) VALUES ('p2','adv-1','GOOGLE_CALENDAR','ev-p2','${T0}','${T1}','UTC',1,'PENDING_VALIDATION','r1','CREATED_MISSING','ACTIVE')`)).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status) VALUES ('p3','adv-1','GOOGLE_CALENDAR','ev-p3','${T0}','${T1}','UTC',1,'PENDING_VALIDATION','NO_CODE','ACTIVE')`)).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
    });

    it('una LINKED exige solicitud, token y estados; y no admite campos de no vinculadas', async () => {
      const cols = `INSERT INTO appointments (${APPT_COLS}, link, request_id, token_id, booking_status, confirmation_status, welcome_status`;
      const v = (id: string) => `'${id}','adv-1','GOOGLE_CALENDAR','ev-${id}','${T0}','${T1}','UTC',1,'LINKED'`;
      expect(await violation(db, `${cols}) VALUES (${v('l1')},NULL,'t1','BOOKED','PENDING','PENDING')`)).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, `${cols}) VALUES (${v('l2')},'r1',NULL,'BOOKED','PENDING','PENDING')`)).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, `${cols}) VALUES (${v('l3')},'r1','t1',NULL,'PENDING','PENDING')`)).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, `${cols}, reason) VALUES (${v('l4')},'r1','t1','BOOKED','PENDING','PENDING','NO_CODE')`)).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
      expect(await violation(db, `${cols}, provider_status) VALUES (${v('l5')},'r1','t1','BOOKED','PENDING','PENDING','ACTIVE')`)).toEqual({ code: '23514', constraint: 'appointments_link_shape' });
    });

    it('una cita activa (LINKED+BOOKED) por solicitud; cancelada + nueva sí', async () => {
      await linkedAppt(db, 'a1', 'adv-1', 'r1', 't1');
      expect(await violation(db, `INSERT INTO appointments (${APPT_COLS}, link, request_id, token_id, booking_status, confirmation_status, welcome_status) VALUES ('a2','adv-1','GOOGLE_CALENDAR','ev-a2','${T0}','${T1}','UTC',1,'LINKED','r1','t1','BOOKED','PENDING','PENDING')`)).toEqual({ code: '23505', constraint: 'appointments_one_active_per_request' });
      await db.query("UPDATE appointments SET booking_status = 'CANCELLED' WHERE id = 'a1'");
      await ok(db, `INSERT INTO appointments (${APPT_COLS}, link, request_id, token_id, booking_status, confirmation_status, welcome_status) VALUES ('a2','adv-1','GOOGLE_CALENDAR','ev-a2','${T0}','${T1}','UTC',1,'LINKED','r1','t1','BOOKED','PENDING','PENDING')`);
      await ok(db, `INSERT INTO appointments (${APPT_COLS}, link, request_id, token_id, booking_status, confirmation_status, welcome_status) VALUES ('a3','adv-1','GOOGLE_CALENDAR','ev-a3','${T0}','${T1}','UTC',1,'LINKED','r1','t1','CANCELLED','PENDING','PENDING')`);
    });

    it('unicidad (asesor, proveedor, id del proveedor); tiempo y versión válidos; claves foráneas', async () => {
      await ok(db, unmatched('u1'));
      expect(await violation(db, `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status) VALUES ('u9','adv-1','GOOGLE_CALENDAR','ev-u1','${T0}','${T1}','UTC',1,'UNMATCHED','NO_CODE','ACTIVE')`)).toEqual({ code: '23505', constraint: 'appointments_provider_booking_unique' });
      await ok(db, `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status) VALUES ('u10','adv-2','GOOGLE_CALENDAR','ev-u1','${T0}','${T1}','UTC',1,'UNMATCHED','NO_CODE','ACTIVE')`);
      expect(await violation(db, `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status) VALUES ('u11','adv-1','GOOGLE_CALENDAR','ev-u11','${T1}','${T0}','UTC',1,'UNMATCHED','NO_CODE','ACTIVE')`)).toEqual({ code: '23514', constraint: 'appointments_time_valid' });
      expect(await violation(db, `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status) VALUES ('u12','adv-1','GOOGLE_CALENDAR','ev-u12','${T0}','${T1}','UTC',0,'UNMATCHED','NO_CODE','ACTIVE')`)).toEqual({ code: '23514', constraint: 'appointments_version_valid' });
      expect(await violation(db, `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status) VALUES ('u13','nadie','GOOGLE_CALENDAR','ev-u13','${T0}','${T1}','UTC',1,'UNMATCHED','NO_CODE','ACTIVE')`)).toMatchObject({ code: '23503' });
    });
  });

  it('privacidad: el catálogo no tiene columnas de datos del invitado ni del evento', async () => {
    const schema = (await db.query('SHOW search_path')).rows[0]?.search_path as string;
    const cols = await db.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = split_part($1, ',', 1)",
      [schema.replace(/"/g, '')],
    );
    expect(cols.rows.length).toBeGreaterThan(40);
    const forbidden = /(description|descripcion|title|titulo|summary|attendee|guest|invitad|email|phone|telefono|full_?name|first_?name|last_?name|location|organizer)/i;
    expect(cols.rows.filter((r) => forbidden.test(String(r.column_name)))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Concurrencia real: conexiones distintas, sentencias confirmadas (sin transacción de prueba).
describe.skipIf(!DB_TESTS_CONFIGURED)('concurrencia real sobre las restricciones', () => {
  let schema: string;
  const N = 6;
  beforeAll(async () => {
    const m = await migratedSchema();
    schema = m.schema;
    const db = await connect();
    await db.query(`SET search_path TO "${schema}", pg_temp`);
    await advisor(db, 'adv-1');
    await consent(db, 'c1', 'user-a', 'adv-1');
    await request(db, 'r1', 'user-a', 'adv-1', 'c1');
    await token(db, 't1', 'r1', 'user-a', 'adv-1', 'h1');
    await db.query("INSERT INTO calendar_connections (advisor_id, provider, calendar_id, status, connected_at) VALUES ('adv-1','GOOGLE_CALENDAR','cal','ACTIVE', $1)", [T0]);
  });
  afterAll(dropOwnSchemas);

  const race = async (statement: (db: pg.Client, i: number) => Promise<unknown>) => {
    const clients: pg.Client[] = [];
    for (let i = 0; i < N; i++) {
      const c = await connect();
      await c.query(`SET search_path TO "${schema}", pg_temp`);
      clients.push(c);
    }
    const settled = await Promise.allSettled(clients.map((c, i) => statement(c, i)));
    const winners = settled.filter((s) => s.status === 'fulfilled').length;
    const losers = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
    return { winners, codes: losers.map((l) => (l.reason as { code?: string }).code) };
  };

  it('seis consentimientos vigentes simultáneos para el mismo usuario y asesor: gana uno', async () => {
    const r = await race((c, i) =>
      c.query("INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at) VALUES ($1,'SHARE_WITH_ADVISOR','user-race','adv-1','{contact}','1',$2)", [`cr-${i}`, T0]),
    );
    expect(r.winners).toBe(1);
    expect(new Set(r.codes)).toEqual(new Set(['23505']));
  });

  it('seis solicitudes abiertas simultáneas para el mismo usuario y asesor: gana una', async () => {
    const r = await race((c, i) =>
      c.query("INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ($1,$2,'user-q','adv-1','web','CONTACT_PENDING','c1', now())", [`rr-${i}`, `FR-${i}`]),
    );
    expect(r.winners).toBe(1);
    expect(new Set(r.codes)).toEqual(new Set(['23505']));
  });

  it('seis tokens vivos simultáneos para la misma solicitud: gana uno', async () => {
    const r = await race((c, i) =>
      c.query("INSERT INTO booking_tokens (id, request_id, user_id, advisor_id, hash, key_id, status, issued_at, expires_at) VALUES ($1,'r1','user-a','adv-1',$2,'k1','ACTIVE',$3,'2027-03-04T12:00:00Z')", [`tr-${i}`, `hr-${i}`, T0]),
    );
    // t1 (sembrado en la fase de preparación) ya era el token vivo de r1: nadie más puede ganar.
    expect(r.winners).toBe(0);
    expect(new Set(r.codes)).toEqual(new Set(['23505']));
  });

  it('seis citas LINKED+BOOKED simultáneas para la misma solicitud: gana una', async () => {
    const r = await race((c, i) =>
      c.query(
        `INSERT INTO appointments (${APPT_COLS}, link, request_id, token_id, booking_status, confirmation_status, welcome_status)
         VALUES ($1,'adv-1','GOOGLE_CALENDAR',$2,$3,$4,'UTC',1,'LINKED','r1','t1','BOOKED','PENDING','PENDING')`,
        [`ar-${i}`, `evr-${i}`, T0, T1],
      ),
    );
    expect(r.winners).toBe(1);
    expect(new Set(r.codes)).toEqual(new Set(['23505']));
  });

  it('la misma cita del proveedor insertada a la vez (idempotencia del lote): gana una', async () => {
    const r = await race((c, i) =>
      c.query(
        `INSERT INTO appointments (${APPT_COLS}, link, reason, provider_status) VALUES ($1,'adv-1','GOOGLE_CALENDAR','ev-misma',$2,$3,'UTC',1,'UNMATCHED','NO_CODE','ACTIVE')`,
        [`um-${i}`, T0, T1],
      ),
    );
    expect(r.winners).toBe(1);
    expect(new Set(r.codes)).toEqual(new Set(['23505']));
  });

  it('arrendamiento con generación creciente: un solo ganador, la generación nunca se reutiliza', async () => {
    const acquire = (c: pg.Client, i: number, now: string, until: string) =>
      c.query(
        `UPDATE calendar_connections
            SET lease_owner = $1, lease_until = $3, lease_generation = lease_generation + 1
          WHERE advisor_id = 'adv-1' AND (lease_owner IS NULL OR lease_until <= $2)
        RETURNING lease_generation`,
        [`owner-${i}`, now, until],
      ).then((res) => {
        if (res.rowCount !== 1) throw Object.assign(new Error('ocupado'), { code: 'BUSY' });
        return res.rows[0]?.lease_generation;
      });
    const first = await race((c, i) => acquire(c, i, T0, '2027-03-01T12:05:00Z'));
    expect(first.winners).toBe(1);
    expect(new Set(first.codes)).toEqual(new Set(['BUSY']));
    const db = await connect();
    await db.query(`SET search_path TO "${schema}", pg_temp`);
    expect((await db.query("SELECT lease_generation::int AS g FROM calendar_connections WHERE advisor_id = 'adv-1'")).rows[0]?.g).toBe(1);
    // Vencido el arrendamiento, otro lo toma y la generación sube; el titular anterior queda fuera.
    const second = await race((c, i) => acquire(c, i + 100, '2027-03-01T12:10:00Z', '2027-03-01T12:15:00Z'));
    expect(second.winners).toBe(1);
    expect((await db.query("SELECT lease_generation::int AS g FROM calendar_connections WHERE advisor_id = 'adv-1'")).rows[0]?.g).toBe(2);
    const stale = await db.query("UPDATE calendar_connections SET sync_token = 'tardio' WHERE advisor_id = 'adv-1' AND lease_generation = 1");
    expect(stale.rowCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// grantedAt futuro (B1.2). Decisión de dominio: grantedAt es el momento real de aceptación, lo fija el
// servidor y nunca puede ser futuro. La invariante la hace cumplir el REPOSITORIO (memoria y PostgreSQL,
// contrato B1.0, caso 'grantShare rechaza grantedAt futuro'). El SQL crudo de abajo sigue admitiéndolo a
// propósito: no hay CHECK contra el reloj de la base (las pruebas usan un reloj fijo), así que NINGUNA
// ruta de código debe insertar en `consents` sin pasar por `grantShare`.
describe.skipIf(!DB_TESTS_CONFIGURED)('grantedAt futuro: la invariante la aplica el repositorio, no la base', () => {
  afterAll(dropOwnSchemas);

  it('SQL crudo: el único parcial usa revoked_at IS NULL, así que una fila con grantedAt futuro bloquea otra (por eso el repositorio la rechaza antes)', async () => {
    const { db } = await migratedSchema();
    await advisor(db, 'adv-1');
    await db.query(
      "INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at) VALUES ('futuro','SHARE_WITH_ADVISOR','user-a','adv-1','{contact}','1','2099-01-01T00:00:00Z')",
    );
    // Sin la guarda del repositorio, memoria y PostgreSQL divergirían aquí; con ella, esta fila no se crea.
    const second = await db
      .query("INSERT INTO consents (id, type, user_id, advisor_id, scope, version, granted_at) VALUES ('ahora','SHARE_WITH_ADVISOR','user-a','adv-1','{contact}','1',$1)", [T0])
      .catch((e: { code?: string; constraint?: string }) => e);
    expect((second as { code?: string }).code).toBe('23505');
    expect((second as { constraint?: string }).constraint).toBe('consents_one_active_per_user_advisor');
  });

  it('el dominio nunca produce grantedAt futuro: grantConsent siempre usa clock.now()', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/domain/consents.ts'), 'utf8');
    expect(source).toMatch(/grantedAt:\s*now/);
    expect(source).not.toMatch(/grantedAt:\s*(new Date\(|body|input\.)/);
  });
});

// ---------------------------------------------------------------------------------------------
// 0002: created_at de las solicitudes (B1.2).
describe('0002_requests_created_at: análisis estático', () => {
  const sql = readFileSync(path.join(MIGRATIONS_DIR, '0002_requests_created_at.sql'), 'utf8').replace(/--.*$/gm, '');

  it('añade created_at timestamptz NOT NULL, sin valor por omisión ni now() de la base', () => {
    expect(sql).toMatch(/ADD COLUMN created_at timestamptz NOT NULL\s*;/);
    expect(sql).not.toMatch(/DEFAULT/i);
    expect(sql).not.toMatch(/now\s*\(/i);
  });

  it('crea el índice del orden de listByAdvisor (advisor_id, created_at DESC, id DESC) y no elimina nada', () => {
    expect(sql).toMatch(/CREATE INDEX consultation_requests_by_advisor_recent\s+ON consultation_requests \(advisor_id, created_at DESC, id DESC\)/);
    expect(sql).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/i);
  });
});

describe.skipIf(!DB_TESTS_CONFIGURED)('0002_requests_created_at: PostgreSQL 18 real', () => {
  afterAll(dropOwnSchemas);

  const only = (v: number): Migration[] => real().filter((m) => m.version <= v);

  it('aplica sobre una base vacía con 0001 y deja created_at NOT NULL y el índice', async () => {
    const schema = newTempSchema();
    const db = await connect();
    await applyMigrations(db, only(1), schema);
    const second = await applyMigrations(db, only(2), schema);
    expect(second.appliedNow).toEqual([2]);
    const col = await db.query(
      "SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'consultation_requests' AND column_name = 'created_at'",
      [schema],
    );
    expect(col.rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: null }]);
    const idx = await db.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'consultation_requests_by_advisor_recent'", [schema]);
    expect(idx.rows[0]?.indexdef).toMatch(/\(advisor_id, created_at DESC, id DESC\)/);
  });

  it('con filas heredadas FALLA en voz alta y se revierte completa: 0001 queda, sin columna, sin fila de 0002, error sin datos', async () => {
    const schema = newTempSchema();
    const db = await connect();
    await applyMigrations(db, only(1), schema);
    await advisor(db, 'adv-1');
    await consent(db, 'c1', 'user-a', 'adv-1');
    await db.query(
      "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id) VALUES ('r1', '" +
        SECRET_MARK +
        "', 'user-a', 'adv-1', 'web', 'REQUESTED', 'c1')",
    );
    const error = await applyMigrations(db, only(2), schema).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as Error).message).toBe('Migración 0002: error de base de datos (SQLSTATE 23502).');
    expect((error as Error).message).not.toContain(SECRET_MARK);
    const versions = await db.query('SELECT version FROM schema_migrations ORDER BY version');
    expect(versions.rows.map((r) => r.version)).toEqual([1]);
    const col = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'consultation_requests' AND column_name = 'created_at'", [schema]);
    expect(col.rowCount).toBe(0);
    const rows = await db.query('SELECT count(*)::int AS n FROM consultation_requests');
    expect(rows.rows[0]?.n).toBe(1);
    expect(await lockIsFree(migrationLockKey(schema))).toBe(true);
  });

  it('con todas las migraciones: un INSERT sin created_at se rechaza (23502); con created_at entra y conserva el instante', async () => {
    const { db } = await migratedSchema();
    await advisor(db, 'adv-1');
    await consent(db, 'c1', 'user-a', 'adv-1');
    await db.query('BEGIN');
    expect(
      await violation(db, "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id) VALUES ('r1','F1','user-a','adv-1','web','REQUESTED','c1')"),
    ).toMatchObject({ code: '23502' });
    await db.query('ROLLBACK');
    await db.query(
      "INSERT INTO consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r1','F1','user-a','adv-1','web','REQUESTED','c1',$1)",
      [new Date(T0)],
    );
    const row = await db.query('SELECT created_at FROM consultation_requests WHERE id = $1', ['r1']);
    expect((row.rows[0]?.created_at as Date).getTime()).toBe(new Date(T0).getTime());
  });

  it('el índice del orden de listByAdvisor existe en el esquema migrado', async () => {
    const { db, schema } = await migratedSchema();
    const idx = await db.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'consultation_requests_by_advisor_recent'", [schema]);
    expect(idx.rowCount).toBe(1);
  });
});
