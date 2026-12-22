import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createPasswordProvider,
  findPgpassPassword,
  loadDbConfig,
  pgpassPath,
  type DbConnectionConfig,
} from '../src/db/config.js';
import { MigrationError, sanitizeDbError, type Queryable } from '../src/db/errors.js';
import { assertConnectionAllowed, assertServerIdentity, resolveSchema } from '../src/db/guard.js';
import {
  applyMigrations,
  checksumOf,
  lintMigrationSql,
  loadMigrations,
  migrationLockKey,
  planMigrations,
  summarizeObjects,
  verifyApplied,
  type Migration,
} from '../src/db/migrate.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const API_DIR = fileURLToPath(new URL('..', import.meta.url));
const SECRET = 'S3cr3t-Pa55w0rd-NO-DEBE-SALIR';

const temps: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'financore-db-'));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const cfg = (patch: Partial<DbConnectionConfig> = {}): DbConnectionConfig => ({
  target: 'dev',
  host: '127.0.0.1',
  port: 54329,
  database: 'financore_dev',
  user: 'financore_app',
  ...patch,
});

// ---------------------------------------------------------------------------------------------
describe('checksum y reglas de las migraciones', () => {
  it('el checksum no depende de CRLF ni de BOM, pero sí del contenido', () => {
    expect(checksumOf('SELECT 1;\nSELECT 2;\n')).toBe(checksumOf('\uFEFFSELECT 1;\r\nSELECT 2;\r\n'));
    expect(checksumOf('SELECT 1;')).not.toBe(checksumOf('SELECT 2;'));
    expect(checksumOf('x')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('el lint rechaza CONCURRENTLY, public, search_path, CREATE SCHEMA, transacciones y DROP/TRUNCATE', () => {
    for (const bad of [
      'CREATE INDEX CONCURRENTLY i ON t (a);',
      'CREATE TABLE public.t (a int);',
      'SET search_path TO x;',
      'CREATE SCHEMA x;',
      'BEGIN;\nCREATE TABLE t (a int);\nCOMMIT;',
      'DROP TABLE t;',
      'TRUNCATE t;',
    ]) {
      expect(lintMigrationSql(bad).length, bad).toBeGreaterThan(0);
    }
    expect(lintMigrationSql('CREATE TABLE t (a int);')).toEqual([]);
  });

  it('el lint ignora lo que aparece solo en comentarios', () => {
    expect(lintMigrationSql('-- no usar public.\n/* DROP TABLE x */\nCREATE TABLE t (a int);')).toEqual([]);
  });

  it('lista tablas e índices que crea una migración', () => {
    expect(summarizeObjects('CREATE TABLE a (x int);\nCREATE UNIQUE INDEX ia ON a (x);\nCREATE INDEX ib ON a (x);')).toEqual([
      'table a',
      'index ia',
      'index ib',
    ]);
  });
});

describe('carga y numeración', () => {
  const write = (files: Record<string, string>): string => {
    const dir = tempDir();
    for (const [name, sql] of Object.entries(files)) writeFileSync(path.join(dir, name), sql);
    return dir;
  };

  it('acepta una numeración contigua', () => {
    const m = loadMigrations(write({ '0001_a.sql': 'CREATE TABLE a (x int);', '0002_b.sql': 'CREATE TABLE b (x int);' }));
    expect(m.map((x) => x.version)).toEqual([1, 2]);
  });

  it('rechaza huecos, duplicados, que no empiece en 0001 y nombres inválidos', () => {
    expect(() => loadMigrations(write({ '0001_a.sql': 'SELECT 1;', '0003_c.sql': 'SELECT 1;' }))).toThrow(/contigua/);
    expect(() => loadMigrations(write({ '0001_a.sql': 'SELECT 1;', '0001_b.sql': 'SELECT 1;' }))).toThrow(/contigua/);
    expect(() => loadMigrations(write({ '0002_a.sql': 'SELECT 1;' }))).toThrow(/contigua/);
    expect(() => loadMigrations(write({ '1_a.sql': 'SELECT 1;' }))).toThrow(/Nombre/);
    expect(() => loadMigrations(write({ '0001_A.sql': 'SELECT 1;' }))).toThrow(/Nombre/);
  });

  it('rechaza una migración que incumple el lint', () => {
    expect(() => loadMigrations(write({ '0001_a.sql': 'CREATE TABLE public.t (a int);' }))).toThrow(/public/);
  });
});

describe('0001_init.sql (análisis estático; la ejecución real llega en C3)', () => {
  const [initial] = loadMigrations(MIGRATIONS_DIR);
  const sql = readFileSync(path.join(MIGRATIONS_DIR, '0001_init.sql'), 'utf8');
  const code = sql.replace(/--[^\n]*/g, '');

  it('es la migración 1 y no incumple ninguna regla', () => {
    expect(initial?.version).toBe(1);
    expect(initial?.name).toBe('init');
    expect(lintMigrationSql(sql)).toEqual([]);
  });

  it('crea las siete tablas del modelo aprobado', () => {
    const tables = summarizeObjects(sql).filter((o) => o.startsWith('table ')).map((o) => o.slice(6));
    expect(tables.sort()).toEqual(
      ['advisors', 'appointments', 'booking_tokens', 'calendar_connections', 'consents', 'consultation_requests', 'request_idempotency'].sort(),
    );
  });

  it('key_id es NOT NULL desde el principio y lease_generation existe y es monótona (no negativa)', () => {
    expect(code).toMatch(/key_id\s+text\s+NOT NULL/);
    expect(code).toMatch(/lease_generation\s+bigint\s+NOT NULL\s+DEFAULT\s+0/);
    expect(code).toMatch(/lease_generation\s*>=\s*0/);
  });

  it('declara los únicos parciales aprobados', () => {
    expect(code).toMatch(/CREATE UNIQUE INDEX consents_one_active_per_user_advisor[\s\S]*?WHERE revoked_at IS NULL/);
    expect(code).toMatch(/CREATE UNIQUE INDEX consultation_requests_one_open_per_user_advisor[\s\S]*?WHERE status <> 'CLOSED'/);
    expect(code).toMatch(/CREATE UNIQUE INDEX booking_tokens_one_live_per_request[\s\S]*?WHERE status IN \('ACTIVE', 'LINKED'\)/);
    expect(code).toMatch(/CREATE UNIQUE INDEX appointments_one_active_per_request[\s\S]*?WHERE link = 'LINKED' AND booking_status = 'BOOKED'/);
    expect(code).toMatch(/CREATE UNIQUE INDEX booking_tokens_hash_per_advisor ON booking_tokens \(advisor_id, hash\)/);
  });

  it('un UNMATCHED o PENDING_VALIDATION no puede llevar requestId ni BOOKED (CHECK de forma)', () => {
    expect(code).toMatch(/appointments_link_shape/);
    expect(code).toMatch(/link = 'UNMATCHED'[\s\S]*?request_id IS NULL[\s\S]*?booking_status IS NULL/);
    expect(code).toMatch(/link = 'PENDING_VALIDATION'[\s\S]*?reason = 'CREATED_MISSING'/);
  });

  it('el reemplazo de consentimientos es posible: superseded_by es diferible', () => {
    expect(code).toMatch(/superseded_by\s+text REFERENCES consents \(id\) DEFERRABLE INITIALLY DEFERRED/);
  });

  it('sin columnas para datos personales del invitado ni del evento', () => {
    const forbidden = /^\s*(description|descripcion|title|titulo|summary|attendees?|guest\w*|email|phone|telefono|full_name|first_name|last_name|location)\s/im;
    expect(code).not.toMatch(forbidden);
  });

  it('no se refiere a public ni cambia search_path', () => {
    expect(code).not.toMatch(/\bpublic\b/i);
    expect(code).not.toMatch(/search_path/i);
  });
});

// ---------------------------------------------------------------------------------------------
describe('guardia previa', () => {
  it('solo permite loopback, el rol financore_app y la base del destino', () => {
    expect(() => assertConnectionAllowed(cfg())).not.toThrow();
    expect(() => assertConnectionAllowed(cfg({ host: 'localhost' }))).not.toThrow();
    expect(() => assertConnectionAllowed(cfg({ host: '::1' }))).not.toThrow();
    for (const host of ['10.0.0.5', 'db.example.com', '0.0.0.0', '192.168.1.10', '']) {
      expect(() => assertConnectionAllowed(cfg({ host })), host).toThrow(/localhost/);
    }
    expect(() => assertConnectionAllowed(cfg({ database: 'financore_test' }))).toThrow(/destino/);
    expect(() => assertConnectionAllowed(cfg({ database: 'postgres' }))).toThrow(/destino/);
    expect(() => assertConnectionAllowed(cfg({ user: 'postgres' }))).toThrow(/rol/);
    expect(() => assertConnectionAllowed(cfg({ target: 'test', database: 'financore_test' }))).not.toThrow();
    expect(() => assertConnectionAllowed(cfg({ target: 'test', database: 'financore_dev' }))).toThrow(/destino/);
  });

  it('esquemas: financore en ambas bases; temporales ft_<hex> solo en la de pruebas; nunca public', () => {
    expect(resolveSchema('dev', undefined)).toBe('financore');
    expect(resolveSchema('test', 'financore')).toBe('financore');
    expect(resolveSchema('test', 'ft_0123456789ab')).toBe('ft_0123456789ab');
    for (const [target, schema] of [
      ['dev', 'ft_0123456789ab'],
      ['dev', 'public'],
      ['test', 'public'],
      ['test', 'pg_catalog'],
      ['test', 'ft_XYZ'],
      ['test', 'ft_0123456789abc'],
      ['test', 'financore; DROP SCHEMA financore'],
      ['test', '"financore"'],
      ['test', 'Financore'],
    ] as const) {
      expect(() => resolveSchema(target, schema), `${target}/${schema}`).toThrow(MigrationError);
    }
  });

  const identityRow = (patch: Record<string, unknown> = {}) => ({
    database: 'financore_dev',
    usr: 'financore_app',
    version_num: 180003,
    port: 54329,
    server_address: '127.0.0.1',
    superuser: false,
    ...patch,
  });
  const dbReturning = (row: Record<string, unknown>): Queryable => ({ query: async () => ({ rows: [row] }) });

  it('acepta la identidad correcta y rechaza cualquier desviación verificada en el servidor', async () => {
    await expect(assertServerIdentity(dbReturning(identityRow()), cfg())).resolves.toMatchObject({ versionNum: 180003 });
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ database: 'postgres' }, /base distinta/],
      [{ usr: 'postgres' }, /rol distinto/],
      [{ port: 5432 }, /puerto/],
      [{ version_num: 170012 }, /PostgreSQL 18/],
      [{ version_num: 190000 }, /PostgreSQL 18/],
      [{ superuser: true }, /superusuario/],
      [{ server_address: '10.1.2.3' }, /loopback/],
      [{ server_address: null }, /loopback/],
    ];
    for (const [patch, message] of cases) {
      await expect(assertServerIdentity(dbReturning(identityRow(patch)), cfg()), JSON.stringify(patch)).rejects.toThrow(message);
    }
  });
});

describe('configuración', () => {
  it('el puerto es obligatorio y válido; no hay valor por omisión', () => {
    expect(() => loadDbConfig({}, 'dev')).toThrow(/PGPORT/);
    for (const p of ['0', '70000', 'abc', '54329x', '']) expect(() => loadDbConfig({ PGPORT: p }, 'dev'), p).toThrow(/PGPORT/);
    expect(loadDbConfig({ PGPORT: '54329' }, 'dev')).toEqual({
      target: 'dev',
      host: '127.0.0.1',
      port: 54329,
      database: 'financore_dev',
      user: 'financore_app',
    });
    expect(loadDbConfig({ PGPORT: '54329' }, 'test').database).toBe('financore_test');
  });

  it('PGDATABASE solo se acepta si coincide con el destino, y el error no repite el valor', () => {
    expect(loadDbConfig({ PGPORT: '54329', PGDATABASE: 'financore_dev' }, 'dev').database).toBe('financore_dev');
    expect(() => loadDbConfig({ PGPORT: '54329', PGDATABASE: 'produccion-secreta' }, 'dev')).toThrow(/PGDATABASE/);
    try {
      loadDbConfig({ PGPORT: '54329', PGDATABASE: 'produccion-secreta' }, 'dev');
    } catch (e) {
      expect(String(e)).not.toContain('produccion-secreta');
    }
  });
});

describe('pgpass.conf (lector propio; pg 8 lo marca obsoleto y en Windows no revisa permisos)', () => {
  const q = { host: '127.0.0.1', port: 54329, database: 'financore_dev', user: 'financore_app' };

  it('encuentra la primera entrada que coincide; * es comodín', () => {
    const file = ['# comentario', '', '127.0.0.1:54329:financore_dev:financore_app:primera', '*:*:*:*:segunda'].join('\n');
    expect(findPgpassPassword(file, q)).toBe('primera');
    expect(findPgpassPassword(file, { ...q, database: 'financore_test' })).toBe('segunda');
    expect(findPgpassPassword('127.0.0.1:54329:otra:financore_app:x', q)).toBeUndefined();
    expect(findPgpassPassword('127.0.0.1:5432:financore_dev:financore_app:x', q)).toBeUndefined();
  });

  it('respeta \\: y \\\\ y los finales de línea CRLF', () => {
    const file = '127.0.0.1:54329:financore_dev:financore_app:a\\:b\\\\c\r\n';
    expect(findPgpassPassword(file, q)).toBe('a:b\\c');
  });

  it('ignora líneas mal formadas (no tienen 5 campos)', () => {
    expect(findPgpassPassword('127.0.0.1:54329:financore_dev:financore_app', q)).toBeUndefined();
    expect(findPgpassPassword('a:b:c:d:e:f', q)).toBeUndefined();
  });

  it('la ruta sale de PGPASSFILE o de %APPDATA%\\postgresql\\pgpass.conf', () => {
    expect(pgpassPath({ PGPASSFILE: 'X' }, 'win32')).toBe('X');
    expect(pgpassPath({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32')).toBe(path.join('C:\\Users\\u\\AppData\\Roaming', 'postgresql', 'pgpass.conf'));
    expect(() => pgpassPath({}, 'win32')).toThrow(/APPDATA/);
  });

  it('el proveedor entrega la contraseña y sus errores no revelan ruta ni contenido', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'pgpass.conf');
    writeFileSync(file, `127.0.0.1:54329:financore_dev:financore_app:${SECRET}\n`);
    await expect(createPasswordProvider(q, { PGPASSFILE: file }, 'win32')()).resolves.toBe(SECRET);

    const missing = createPasswordProvider(q, { PGPASSFILE: path.join(dir, 'no-existe') }, 'win32');
    await expect(missing()).rejects.toThrow(/No se pudo leer pgpass\.conf/);
    await missing().catch((e: Error) => {
      expect(e.message).not.toContain(dir);
      expect(e.message).not.toContain(SECRET);
    });

    writeFileSync(file, '127.0.0.1:54329:otra_base:financore_app:x\n');
    await expect(createPasswordProvider(q, { PGPASSFILE: file }, 'win32')()).rejects.toThrow(/entrada para esta conexión/);
  });
});

describe('errores sin fugas', () => {
  it('reduce un error de pg a su SQLSTATE y nunca reutiliza el message', () => {
    const pgError = Object.assign(new Error(`duplicate key value (${SECRET}) violates unique constraint "x"`), { code: '23505' });
    const safe = sanitizeDbError(pgError, 'Migración 0001');
    expect(safe.message).toBe('Migración 0001: error de base de datos (SQLSTATE 23505).');
    expect(safe.message).not.toContain(SECRET);
  });

  it('errores de conexión y desconocidos tampoco filtran datos', () => {
    const conn = Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:54329 ${SECRET}`), { code: 'ECONNREFUSED' });
    expect(sanitizeDbError(conn, 'X').message).toBe('X: error de conexión (ECONNREFUSED).');
    expect(sanitizeDbError(new Error(SECRET), 'X').message).toBe('X: error inesperado.');
    expect(sanitizeDbError('texto', 'X').message).toBe('X: error inesperado.');
  });
});

// ---------------------------------------------------------------------------------------------
// Doble de conexión: registra cada sentencia para comprobar el protocolo sin una base real.
function fakeDb(opts: { applied?: Migration[]; schemaExists?: boolean; failMigrationVersion?: number; migrations?: Migration[] } = {}) {
  const log: string[] = [];
  const state = {
    schemaExists: opts.schemaExists ?? (opts.applied !== undefined && opts.applied.length > 0),
    tableExists: opts.applied !== undefined && opts.applied.length > 0,
    applied: (opts.applied ?? []).map((m) => ({ version: m.version, name: m.name, checksum: m.checksum })),
  };
  const sqlOf = new Map((opts.migrations ?? []).map((m) => [m.sql, m.version]));
  const db: Queryable = {
    async query(text: string, params?: unknown[]) {
      const head = text.trim().replace(/\s+/g, ' ').slice(0, 70);
      log.push(head);
      if (/FROM pg_namespace/.test(text)) return { rows: [{ found: state.schemaExists }] };
      if (/to_regclass/.test(text)) return { rows: [{ found: state.tableExists }] };
      if (/FROM "[a-z0-9_]+"\.schema_migrations/.test(text)) return { rows: state.applied };
      if (/has_(schema|database)_privilege/.test(text)) return { rows: [{ ok: true }] };
      if (/^CREATE SCHEMA/.test(text.trim())) state.schemaExists = true;
      if (/^CREATE TABLE IF NOT EXISTS schema_migrations/.test(text.trim())) state.tableExists = true;
      if (/^INSERT INTO schema_migrations/.test(text.trim())) {
        const [version, name, checksum] = params as [number, string, string];
        state.applied.push({ version, name, checksum });
      }
      const version = sqlOf.get(text);
      if (version !== undefined && version === opts.failMigrationVersion) {
        throw Object.assign(new Error(`relation "${SECRET}" already exists`), { code: '42P07' });
      }
      return { rows: [] };
    },
  };
  return { db, log, state };
}

const twoMigrations = (): Migration[] => {
  const mk = (version: number, name: string, sql: string): Migration => ({ version, name, sql, checksum: checksumOf(sql) });
  return [mk(1, 'init', 'CREATE TABLE a (x int);'), mk(2, 'more', 'CREATE TABLE b (x int);')];
};

describe('simulación: solo lectura', () => {
  it('no emite ninguna escritura, ni bloqueo, ni DDL; siempre revierte', async () => {
    const { db, log } = fakeDb();
    const plan = await planMigrations(db, twoMigrations(), 'financore');
    expect(plan.pending.map((p) => p.version)).toEqual([1, 2]);
    expect(plan.schemaExists).toBe(false);
    expect(plan.pending[0]?.objects).toEqual(['table a']);
    expect(log[0]).toBe('BEGIN READ ONLY');
    expect(log.at(-1)).toBe('ROLLBACK');
    const writes = log.filter((l) => /^(CREATE|INSERT|UPDATE|DELETE|ALTER|DROP|SET|SELECT pg_advisory)/i.test(l));
    expect(writes).toEqual([]);
  });

  it('detecta lo ya aplicado y solo lista lo pendiente', async () => {
    const migrations = twoMigrations();
    const { db } = fakeDb({ applied: [migrations[0] as Migration] });
    const plan = await planMigrations(db, migrations, 'financore');
    expect(plan.applied.map((a) => a.version)).toEqual([1]);
    expect(plan.pending.map((p) => p.version)).toEqual([2]);
  });

  it('un checksum alterado aborta la simulación', async () => {
    const migrations = twoMigrations();
    const { db } = fakeDb({ applied: [{ ...(migrations[0] as Migration), checksum: 'a'.repeat(64) }] });
    await expect(planMigrations(db, migrations, 'financore')).rejects.toThrow(/fue modificada/);
  });
});

describe('aplicación: bloqueo en la misma conexión, transacción por migración, searchpath explícito', () => {
  it('orden: bloqueo -> esquema -> search_path -> tabla de control -> BEGIN/COMMIT por migración -> desbloqueo', async () => {
    const migrations = twoMigrations();
    const { db, log, state } = fakeDb({ migrations });
    const result = await applyMigrations(db, migrations, 'financore');
    expect(result.appliedNow).toEqual([1, 2]);
    expect(state.applied.map((a) => a.version)).toEqual([1, 2]);
    expect(log[0]).toMatch(/^SELECT pg_advisory_lock/);
    expect(log.at(-1)).toMatch(/^SELECT pg_advisory_unlock/);
    expect(log).toContain('CREATE SCHEMA "financore"');
    expect(log).toContain('SET search_path TO "financore", pg_temp');
    expect(log.indexOf('SET search_path TO "financore", pg_temp')).toBeLessThan(log.indexOf('BEGIN'));
    expect(log.filter((l) => l === 'BEGIN')).toHaveLength(2);
    expect(log.filter((l) => l === 'COMMIT')).toHaveLength(2);
    expect(log.filter((l) => l === 'ROLLBACK')).toHaveLength(0);
    // Cada INSERT en schema_migrations va dentro de su transacción, antes del COMMIT.
    const insertAt = log.findIndex((l) => l.startsWith('INSERT INTO schema_migrations'));
    expect(log.slice(0, insertAt).lastIndexOf('BEGIN')).toBeGreaterThan(-1);
    expect(log[insertAt + 1]).toBe('COMMIT');
  });

  it('repetir no hace nada: sin BEGIN, y desbloquea', async () => {
    const migrations = twoMigrations();
    const first = fakeDb({ migrations });
    await applyMigrations(first.db, migrations, 'financore');
    const again = fakeDb({ migrations, applied: migrations });
    const result = await applyMigrations(again.db, migrations, 'financore');
    expect(result.appliedNow).toEqual([]);
    expect(again.log.filter((l) => l === 'BEGIN')).toHaveLength(0);
    expect(again.log.at(-1)).toMatch(/^SELECT pg_advisory_unlock/);
    expect(again.log).not.toContain('CREATE SCHEMA "financore"');
  });

  it('una migración que falla se revierte, no registra su fila, no sigue y el error no filtra datos', async () => {
    const migrations = twoMigrations();
    const { db, log, state } = fakeDb({ migrations, failMigrationVersion: 2 });
    const error = await applyMigrations(db, migrations, 'financore').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationError);
    const message = (error as Error).message;
    expect(message).toBe('Migración 0002: error de base de datos (SQLSTATE 42P07).');
    expect(message).not.toContain(SECRET);
    expect(state.applied.map((a) => a.version)).toEqual([1]);
    expect(log.filter((l) => l === 'ROLLBACK')).toHaveLength(1);
    expect(log.at(-1)).toMatch(/^SELECT pg_advisory_unlock/);
  });

  it('un checksum alterado aborta antes de cualquier BEGIN y libera el bloqueo', async () => {
    const migrations = twoMigrations();
    const tampered = { ...(migrations[0] as Migration), checksum: 'b'.repeat(64) };
    const { db, log } = fakeDb({ applied: [tampered], migrations });
    await expect(applyMigrations(db, migrations, 'financore')).rejects.toThrow(/fue modificada/);
    expect(log).not.toContain('BEGIN');
    expect(log.at(-1)).toMatch(/^SELECT pg_advisory_unlock/);
  });

  it('lo aplicado debe ser un prefijo contiguo y existir en los archivos', () => {
    const [one, two] = twoMigrations() as [Migration, Migration];
    expect(() => verifyApplied([{ version: 2, name: two.name, checksum: two.checksum }], [one, two])).toThrow(/prefijo/);
    expect(() => verifyApplied([{ version: 1, name: 'otra', checksum: one.checksum }], [one, two])).toThrow(/modificada/);
    expect(() => verifyApplied([{ version: 1, name: one.name, checksum: one.checksum }], [])).toThrow(/ya no existe/);
  });

  it('rechaza un nombre de esquema con inyección antes de enviar nada', async () => {
    const { db, log } = fakeDb();
    await expect(applyMigrations(db, twoMigrations(), 'financore"; DROP SCHEMA x; --')).rejects.toThrow(/esquema/);
    expect(log).toEqual([]);
  });
});

describe('clave del bloqueo asesor', () => {
  it('es determinista, cabe en bigint con signo y difiere por esquema', () => {
    const a = migrationLockKey('financore');
    expect(a).toBe(migrationLockKey('financore'));
    expect(a).not.toBe(migrationLockKey('ft_0123456789ab'));
    const n = BigInt(a);
    expect(n >= -(2n ** 63n) && n < 2n ** 63n).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// El comando real, sin conexión posible: debe fallar ANTES de abrir ningún socket.
describe('comando db:migrate (no abre ninguna conexión en estos casos)', () => {
  const run = (args: string[], env: Record<string, string>) => {
    const cleanEnv: Record<string, string> = { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...env };
    return spawnSync(process.execPath, ['--import', 'tsx', 'src/db/cli.ts', ...args], { cwd: API_DIR, env: cleanEnv, encoding: 'utf8', timeout: 30000 });
  };

  it('rechaza un host que no es de loopback sin conectar y sin repetir el valor', () => {
    const r = run(['migrate', '--target', 'dev'], { PGPORT: '54329', PGHOST: 'db.interno.example' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/localhost/);
    expect(r.stderr + r.stdout).not.toContain('db.interno.example');
  });

  it('exige --confirm-database para aplicar, aunque la configuración sea válida', () => {
    const r = run(['migrate', '--target', 'dev', '--apply'], { PGPORT: '54329' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--confirm-database financore_dev/);
  });

  it('una confirmación de otra base tampoco basta', () => {
    const r = run(['migrate', '--target', 'dev', '--apply', '--confirm-database', 'financore_test'], { PGPORT: '54329' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--confirm-database financore_dev/);
  });

  it('falla si falta el puerto y no inventa uno', () => {
    const r = run(['migrate', '--target', 'dev'], {});
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/PGPORT/);
  });

  it('rechaza un esquema fuera de la lista permitida', () => {
    const r = run(['migrate', '--target', 'dev'], { PGPORT: '54329', FINANCORE_DB_SCHEMA: 'public' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Esquema no permitido/);
  });
});

