import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { MigrationError } from '../src/db/errors.js';
import { applyMigrations, loadMigrations } from '../src/db/migrate.js';
import { verifyDatabase } from '../src/db/verify.js';
import { createRuntime, type Runtime } from '../src/runtime.js';
import { closeClient, connect, DB_TESTS_CONFIGURED, dropOwnSchemas, newTempSchema, testConfig } from './db/harness.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const SENTINEL = 'S3NT1NEL-NO-DEBE-APARECER';
const NOW = new Date('2027-03-01T12:00:00Z');
const migrations = loadMigrations(MIGRATIONS_DIR);

const postgres = (keyring: Config['bookingTokenKeyring'] = null): Config =>
  ({ persistence: { kind: 'postgres' }, bookingTokenKeyring: keyring }) as Config;
const keyring = (...ids: string[]) => ({ activeId: ids[0] as string, keys: new Map(ids.map((id) => [id, `clave-${id}-${SENTINEL}-0123456789abcdef`])) });

describe.skipIf(!DB_TESTS_CONFIGURED)('arranque contra PostgreSQL real (financore_test, esquemas temporales)', () => {
  let admin: pg.Client;
  let schema: string;
  const runtimes: Runtime[] = [];

  beforeEach(async () => {
    admin = await connect();
    schema = newTempSchema();
  });
  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) await runtime.close();
    await closeClient(admin);
  });
  afterAll(dropOwnSchemas);

  const start = async (config: Config) => {
    const runtime = await createRuntime(config, { dbConfig: testConfig(), schema, poolMax: 2, now: () => NOW });
    runtimes.push(runtime);
    return runtime;
  };

  async function seedUsableToken(keyId: string): Promise<void> {
    const q = (sql: string, params: unknown[] = []) => admin.query(sql.replace('SCHEMA', `"${schema}"`), params);
    await q("INSERT INTO SCHEMA.advisors (id, tenant_id, status, booking_config, contact_channels) VALUES ('adv-1', 't1', 'ACTIVE', NULL, ARRAY['EMAIL']::text[])");
    await q("INSERT INTO SCHEMA.consents (id, type, user_id, advisor_id, scope, version, granted_at) VALUES ('c-1', 'SHARE_WITH_ADVISOR', 'u-1', 'adv-1', ARRAY['contact']::text[], '1', '2027-02-01T00:00:00Z')");
    await q("INSERT INTO SCHEMA.consultation_requests (id, opaque_folio, user_id, advisor_id, source, status, consent_id, created_at) VALUES ('r-1', 'FOLIO-1', 'u-1', 'adv-1', 'web', 'REQUESTED', 'c-1', '2027-02-01T00:00:00Z')");
    await q(
      "INSERT INTO SCHEMA.booking_tokens (id, request_id, user_id, advisor_id, hash, key_id, status, issued_at, expires_at) VALUES ('t-1', 'r-1', 'u-1', 'adv-1', $1, $2, 'ACTIVE', '2027-02-28T00:00:00Z', '2027-03-10T00:00:00Z')",
      ['a'.repeat(64), keyId],
    );
  }

  it('esquema al día con 0001 y 0002: arranca, expone repositorios y cierra el pool', async () => {
    await applyMigrations(admin, migrations, schema);
    const runtime = await start(postgres());
    expect(runtime.warnings).toEqual([]);
    expect(await runtime.repos.requests.listByAdvisor('nadie')).toEqual([]);
  });

  it('falta la migración 0002: aborta nombrándola y NO la aplica (el arranque nunca migra)', async () => {
    await applyMigrations(admin, migrations.slice(0, 1), schema);
    const error = await createRuntime(postgres(), { dbConfig: testConfig(), schema, poolMax: 2 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).code).toBe('MIGRATION_PENDING');
    expect((error as Error).message).toContain('0002');
    const applied = await admin.query(`SELECT version FROM "${schema}".schema_migrations ORDER BY version`);
    expect(applied.rows.map((r: { version: number }) => Number(r.version))).toEqual([1]);
  });

  it('esquema inexistente: SCHEMA_MISSING (no lo crea)', async () => {
    const error = await createRuntime(postgres(), { dbConfig: testConfig(), schema, poolMax: 2 }).catch((e: unknown) => e);
    expect((error as MigrationError).code).toBe('SCHEMA_MISSING');
    const found = await admin.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema]);
    expect(found.rowCount).toBe(0);
  });

  it('checksum alterado en la base: CHECKSUM_MISMATCH', async () => {
    await applyMigrations(admin, migrations, schema);
    await admin.query(`UPDATE "${schema}".schema_migrations SET checksum = $1 WHERE version = 1`, ['0'.repeat(64)]);
    await expect(createRuntime(postgres(), { dbConfig: testConfig(), schema, poolMax: 2 })).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
  });

  it('versión aplicada contigua pero inexistente en los archivos (0003): APPLIED_UNKNOWN', async () => {
    await applyMigrations(admin, migrations, schema);
    await admin.query(`INSERT INTO "${schema}".schema_migrations (version, name, checksum) VALUES (3, 'futura', $1)`, ['f'.repeat(64)]);
    await expect(createRuntime(postgres(), { dbConfig: testConfig(), schema, poolMax: 2 })).rejects.toMatchObject({ code: 'APPLIED_UNKNOWN' });
  });

  it('llavero que retira la clave de un código vigente: aborta sin filtrar secretos', async () => {
    await applyMigrations(admin, migrations, schema);
    await seedUsableToken('k1');
    const error = await createRuntime(postgres(keyring('k2')), { dbConfig: testConfig(), schema, poolMax: 2, now: () => NOW }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('k1');
    expect((error as Error).message).not.toContain(SENTINEL);
  });

  it('llavero que conserva la clave en uso: arranca; deshabilitado: arranca con advertencia solo con la cuenta', async () => {
    await applyMigrations(admin, migrations, schema);
    await seedUsableToken('k1');
    expect((await start(postgres(keyring('k2', 'k1')))).warnings).toEqual([]);
    const disabled = await start(postgres(null));
    expect(disabled.warnings).toHaveLength(1);
    expect(disabled.warnings[0]).toContain('1 código(s)');
    expect(disabled.warnings[0]).not.toContain('k1');
  });

  it('código caducado con clave retirada: no bloquea el arranque', async () => {
    await applyMigrations(admin, migrations, schema);
    await seedUsableToken('k1');
    await admin.query(`UPDATE "${schema}".booking_tokens SET expires_at = '2027-02-28T12:00:00Z' WHERE id = 't-1'`);
    await expect(start(postgres(keyring('k2')))).resolves.toBeDefined();
  });

  it('versión aplicada no contigua (0099): APPLIED_NOT_CONTIGUOUS', async () => {
    await applyMigrations(admin, migrations, schema);
    await admin.query(`INSERT INTO "${schema}".schema_migrations (version, name, checksum) VALUES (99, 'futura', $1)`, ['f'.repeat(64)]);
    await expect(createRuntime(postgres(), { dbConfig: testConfig(), schema, poolMax: 2 })).rejects.toMatchObject({ code: 'APPLIED_NOT_CONTIGUOUS' });
  });
});

describe.skipIf(!DB_TESTS_CONFIGURED)('db:verify (verifyDatabase) contra PostgreSQL real', () => {
  let admin: pg.Client;
  beforeEach(async () => {
    admin = await connect();
  });
  afterEach(() => closeClient(admin));
  afterAll(dropOwnSchemas);

  /** Instantánea del catálogo y de los datos del esquema: db:verify no puede cambiarla. */
  async function snapshot(schema: string): Promise<string> {
    const cat = await admin.query(
      `SELECT c.relname, c.relkind, c.reltuples::bigint AS t, (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 ORDER BY c.relname`,
      [schema],
    );
    const mig = await admin.query(`SELECT version, name, checksum FROM "${schema}".schema_migrations ORDER BY version`);
    const tok = await admin.query(`SELECT count(*)::int AS n FROM "${schema}".booking_tokens`);
    return JSON.stringify([cat.rows, mig.rows, tok.rows]);
  }

  it('esquema al día: ok, key_id NOT NULL, 0 códigos sin keyId, y no modifica nada', async () => {
    const schema = newTempSchema();
    await applyMigrations(admin, migrations, schema);
    const before = await snapshot(schema);
    const report = await verifyDatabase(admin, migrations, schema);
    expect(report).toMatchObject({ ok: true, pending: [], applied: [1, 2], keyIdNotNull: true, tokensWithoutKeyId: 0, problems: [] });
    expect(await snapshot(schema)).toBe(before);
  });

  it('sin 0002: ok=false con la pendiente nombrada; sigue sin escribir', async () => {
    const schema = newTempSchema();
    await applyMigrations(admin, migrations.slice(0, 1), schema);
    const before = await snapshot(schema);
    const report = await verifyDatabase(admin, migrations, schema);
    expect(report.ok).toBe(false);
    expect(report.pending).toEqual([2]);
    expect(report.problems.join(' ')).toContain('0002');
    expect(report.keyIdNotNull).toBe(true);
    expect(await snapshot(schema)).toBe(before);
  });

  it('esquema inexistente: ok=false y no lo crea', async () => {
    const schema = newTempSchema();
    const report = await verifyDatabase(admin, migrations, schema);
    expect(report).toMatchObject({ ok: false, schemaExists: false, keyIdNotNull: null, tokensWithoutKeyId: null });
    expect((await admin.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema])).rowCount).toBe(0);
  });

  it('la conexión queda utilizable y sin transacción abierta tras verificar', async () => {
    const schema = newTempSchema();
    await applyMigrations(admin, migrations, schema);
    await verifyDatabase(admin, migrations, schema);
    const r = await admin.query("SELECT current_setting('transaction_read_only') AS ro, pg_current_xact_id_if_assigned() IS NULL AS clean");
    expect(r.rows[0]).toMatchObject({ ro: 'off', clean: true });
  });
});
