import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import type { DbConnectionConfig } from '../src/db/config.js';
import { MigrationError } from '../src/db/errors.js';
import type { Repositories } from '../src/repositories.js';

const SENTINEL = 'S3NT1NEL-NO-DEBE-APARECER';

const mocks = vi.hoisted(() => ({
  verifyPool: vi.fn(),
  createPool: vi.fn(),
  planMigrations: vi.fn(),
}));

vi.mock('../src/db/pool.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/db/pool.js')>()),
  verifyPool: mocks.verifyPool,
  createPool: mocks.createPool,
}));
vi.mock('../src/db/migrate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/db/migrate.js')>()),
  planMigrations: mocks.planMigrations,
}));

import { checkKeyring, verifyStartup } from '../src/db/startup.js';
import { createRuntime } from '../src/runtime.js';

const config: DbConnectionConfig = { target: 'dev', host: '127.0.0.1', port: 54329, database: 'financore_dev', user: 'financore_app' };
const migrations = [
  { version: 1, name: 'init', sql: 'x', checksum: 'a'.repeat(64) },
  { version: 2, name: 'requests_created_at', sql: 'y', checksum: 'b'.repeat(64) },
];
const plan = (patch: Record<string, unknown> = {}) => ({ schema: 'financore', schemaExists: true, canCreate: true, applied: [], pending: [], ...patch });

function fakePool() {
  const client = { release: vi.fn() };
  const pool = { connect: vi.fn(async () => client), query: vi.fn(async () => ({ rows: [] })), end: vi.fn(async () => undefined) };
  return { pool, client };
}

beforeEach(() => {
  mocks.verifyPool.mockReset().mockResolvedValue(undefined);
  mocks.createPool.mockReset();
  mocks.planMigrations.mockReset().mockResolvedValue(plan());
});

describe('verifyStartup: fail-fast antes de escuchar (D2, D6)', () => {
  it('todo al día: pasa, y libera el cliente exactamente una vez', async () => {
    const { pool, client } = fakePool();
    await expect(verifyStartup(pool as never, config, 'financore', migrations)).resolves.toMatchObject({ schemaExists: true });
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('falta una migración local (0002): MIGRATION_PENDING la nombra y aclara que el arranque nunca migra', async () => {
    mocks.planMigrations.mockResolvedValue(plan({ pending: [{ version: 2, name: 'requests_created_at', checksum: 'b'.repeat(64), objects: [] }] }));
    const { pool } = fakePool();
    const error = await verifyStartup(pool as never, config, 'financore', migrations).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).code).toBe('MIGRATION_PENDING');
    expect((error as Error).message).toContain('0002');
    expect((error as Error).message).toContain('nunca migra');
  });

  it('checksum distinto y versión desconocida se propagan tal cual (mensaje constante)', async () => {
    for (const code of ['CHECKSUM_MISMATCH', 'APPLIED_UNKNOWN', 'APPLIED_NOT_CONTIGUOUS']) {
      mocks.planMigrations.mockRejectedValue(new MigrationError(code, 'Mensaje constante.'));
      const { pool, client } = fakePool();
      await expect(verifyStartup(pool as never, config, 'financore', migrations)).rejects.toMatchObject({ code });
      expect(client.release).toHaveBeenCalledTimes(1);
    }
  });

  it('esquema inexistente: SCHEMA_MISSING', async () => {
    mocks.planMigrations.mockResolvedValue(plan({ schemaExists: false }));
    await expect(verifyStartup(fakePool().pool as never, config, 'financore', migrations)).rejects.toMatchObject({ code: 'SCHEMA_MISSING' });
  });

  it('si verifyPool falla (identidad, rol, versión, search_path) no se consulta nada más', async () => {
    mocks.verifyPool.mockRejectedValue(new MigrationError('ROLE_MISMATCH', 'El servidor reporta un rol distinto del esperado.'));
    const { pool } = fakePool();
    await expect(verifyStartup(pool as never, config, 'financore', migrations)).rejects.toMatchObject({ code: 'ROLE_MISMATCH' });
    expect(pool.connect).not.toHaveBeenCalled();
    expect(mocks.planMigrations).not.toHaveBeenCalled();
  });

  it('un error crudo de pg (con datos en el mensaje) se reduce a su código: sin filtraciones', async () => {
    mocks.planMigrations.mockRejectedValue(Object.assign(new Error(`relación "${SENTINEL}" no existe`), { code: '42P01' }));
    const error = await verifyStartup(fakePool().pool as never, config, 'financore', migrations).catch((e: unknown) => e);
    expect((error as Error).message).toBe('Verificación de arranque: error de base de datos (SQLSTATE 42P01).');
    expect(JSON.stringify(error)).not.toContain(SENTINEL);

    mocks.verifyPool.mockRejectedValue(Object.assign(new Error(`connect ${SENTINEL}`), { code: 'ECONNREFUSED' }));
    const refused = await verifyStartup(fakePool().pool as never, config, 'financore', migrations).catch((e: unknown) => e);
    expect((refused as Error).message).toBe('Verificación de arranque: error de conexión (ECONNREFUSED).');
    expect((refused as Error).message).not.toContain(SENTINEL);
  });
});

const reposWith = (counts: Record<string, number>): Repositories =>
  ({ bookingTokens: { countUsableByKeyId: async () => counts } }) as unknown as Repositories;
const keyring = (...ids: string[]) => ({ activeId: ids[0] as string, keys: new Map(ids.map((id) => [id, `secreto-de-${id}-${SENTINEL}`])) });
const NOW = new Date('2027-03-01T12:00:00Z');

describe('checkKeyring (llavero y códigos vigentes)', () => {
  it('llavero configurado: ESTRICTO, falla si retira una clave con códigos vigentes y solo nombra versiones', async () => {
    const error = await checkKeyring(reposWith({ k1: 2, k9: 1 }), keyring('k1'), NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('k9');
    expect((error as Error).message).not.toContain(SENTINEL);
    expect((error as Error).message).not.toContain('secreto-de');
  });

  it('llavero configurado que conserva todas las claves en uso: sin avisos', async () => {
    await expect(checkKeyring(reposWith({ k1: 2, k2: 1 }), keyring('k2', 'k1'), NOW)).resolves.toEqual([]);
    await expect(checkKeyring(reposWith({}), keyring('k1'), NOW)).resolves.toEqual([]);
  });

  it('llavero deshabilitado: arranca con advertencia sanitizada si hay códigos vigentes; sin ellos, sin aviso', async () => {
    const warnings = await checkKeyring(reposWith({ k1: 2, k3: 1 }), null, NOW);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('3 código(s)');
    expect(warnings[0]).not.toMatch(/k1|k3/); // ni siquiera versiones: solo la cuenta
    await expect(checkKeyring(reposWith({}), null, NOW)).resolves.toEqual([]);
  });
});

describe('createRuntime', () => {
  const memory: Config = { persistence: { kind: 'memory' }, bookingTokenKeyring: null } as Config;
  const postgres: Config = { persistence: { kind: 'postgres' }, bookingTokenKeyring: null } as Config;

  it('memoria: repositorios en memoria, sin avisos y close inocuo', async () => {
    const runtime = await createRuntime(memory);
    expect(runtime.warnings).toEqual([]);
    await expect(runtime.close()).resolves.toBeUndefined();
    expect(mocks.createPool).not.toHaveBeenCalled();
  });

  it('postgres sin dbConfig: el destino es SIEMPRE financore_dev y el esquema, financore (nunca test)', async () => {
    const { pool } = fakePool();
    mocks.createPool.mockReturnValue(pool);
    await createRuntime(postgres, { env: { PGPORT: '54329' } });
    const [usedConfig, options] = mocks.createPool.mock.calls[0] as [DbConnectionConfig, { schema: string }];
    expect(usedConfig).toMatchObject({ target: 'dev', database: 'financore_dev', host: '127.0.0.1', port: 54329 });
    expect(options.schema).toBe('financore');
  });

  it('si la verificación falla, cierra el pool exactamente una vez y relanza el error original', async () => {
    const { pool } = fakePool();
    mocks.createPool.mockReturnValue(pool);
    mocks.planMigrations.mockResolvedValue(plan({ pending: [{ version: 2, name: 'n', checksum: 'b'.repeat(64), objects: [] }] }));
    await expect(createRuntime(postgres, { env: { PGPORT: '54329' } })).rejects.toMatchObject({ code: 'MIGRATION_PENDING' });
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('si verifyPool falla (p. ej. servidor caído) también cierra el pool', async () => {
    const { pool } = fakePool();
    mocks.createPool.mockReturnValue(pool);
    mocks.verifyPool.mockRejectedValue(Object.assign(new Error(SENTINEL), { code: 'ECONNREFUSED' }));
    const error = await createRuntime(postgres, { env: { PGPORT: '54329' } }).catch((e: unknown) => e);
    expect((error as Error).message).not.toContain(SENTINEL);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('éxito: close es idempotente (pool.end una sola vez)', async () => {
    const { pool } = fakePool();
    mocks.createPool.mockReturnValue(pool);
    const runtime = await createRuntime(postgres, { env: { PGPORT: '54329' } });
    await runtime.close();
    await runtime.close();
    expect(pool.end).toHaveBeenCalledTimes(1);
  });
});
