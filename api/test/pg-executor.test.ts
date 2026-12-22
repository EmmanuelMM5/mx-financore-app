import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { ConsentInvariantError } from '../src/repositories.js';
import { isUnavailableCode, PersistenceError, PgExecutor, type PoolLike } from '../src/repositories/postgres/executor.js';

// FA-03 B1.2: el ejecutor se prueba con un pool doble, sin base de datos y sin azar:
// cada cliente cuenta sus liberaciones y falla si se usa después de liberado.
const SENTINEL = 'SENTINELA-PRIVADA-77c1';
const sqlError = (code: string): Error => Object.assign(new Error(`mensaje de pg con ${SENTINEL}`), { code });

interface FakeClient {
  id: number;
  log: string[];
  releases: unknown[];
  query: (sql: string) => Promise<unknown>;
  release: (arg?: unknown) => void;
}

function fakePool(opts: { connectError?: Error; rollbackFails?: boolean; failOn?: Record<string, Error> } = {}) {
  const clients: FakeClient[] = [];
  let connects = 0;
  const pool = {
    async connect() {
      connects++;
      if (opts.connectError) throw opts.connectError;
      const client: FakeClient = {
        id: clients.length + 1,
        log: [],
        releases: [],
        async query(sql: string) {
          if (client.releases.length > 0) throw new Error('cliente usado después de release()');
          client.log.push(sql);
          if (sql === 'ROLLBACK' && opts.rollbackFails) throw sqlError('08006');
          const planned = opts.failOn?.[sql];
          if (planned) throw planned;
          return { rows: [] };
        },
        release(arg?: unknown) {
          if (client.releases.length > 0) throw new Error('doble release()');
          client.releases.push(arg);
        },
      };
      clients.push(client);
      return client as unknown as pg.PoolClient;
    },
    async query() {
      return { rows: [] };
    },
  } as unknown as PoolLike;
  return { pool, clients, connects: () => connects };
}

describe('PgExecutor.run: liberación de clientes', () => {
  it('éxito: BEGIN, trabajo, COMMIT y exactamente un release() sin descartar', async () => {
    const { pool, clients } = fakePool();
    const result = await new PgExecutor(pool).run(async (tx) => {
      await tx.query('SELECT 1');
      return 'listo';
    });
    expect(result).toBe('listo');
    expect(clients).toHaveLength(1);
    expect(clients[0]?.log).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED', 'SELECT 1', 'COMMIT']);
    expect(clients[0]?.releases).toEqual([undefined]);
  });

  it('error de la base: ROLLBACK, un solo release() y solo el SQLSTATE (sin el mensaje de pg)', async () => {
    const { pool, clients } = fakePool();
    const error = await new PgExecutor(pool)
      .run(async () => {
        throw sqlError('23505');
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PersistenceError);
    expect((error as PersistenceError).code).toBe('23505');
    expect(`${(error as Error).message}${JSON.stringify(error)}`).not.toContain(SENTINEL);
    expect(clients[0]?.log).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED', 'ROLLBACK']);
    expect(clients[0]?.releases).toHaveLength(1);
    expect(clients[0]?.releases[0]).toBeUndefined();
  });

  it('ROLLBACK fallido: se propaga el error ORIGINAL y la conexión se descarta (release(true)) una sola vez', async () => {
    const { pool, clients } = fakePool({ rollbackFails: true });
    const error = await new PgExecutor(pool)
      .run(async () => {
        throw sqlError('23503');
      })
      .catch((e: unknown) => e);
    expect((error as PersistenceError).code).toBe('23503'); // no 08006 (el del ROLLBACK)
    expect(clients[0]?.releases).toEqual([true]);
  });

  it('error de COMMIT: intenta ROLLBACK y libera una sola vez', async () => {
    const { pool, clients } = fakePool({ failOn: { COMMIT: sqlError('23505') } });
    await expect(new PgExecutor(pool).run(async () => 1)).rejects.toMatchObject({ code: '23505' });
    expect(clients[0]?.log).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED', 'COMMIT', 'ROLLBACK']);
    expect(clients[0]?.releases).toHaveLength(1);
  });

  it('error de pool.connect(): PersistenceError con el SQLSTATE, sin mensaje de pg y sin release()', async () => {
    const { pool, clients, connects } = fakePool({ connectError: sqlError('53300') });
    const error = await new PgExecutor(pool).run(async () => 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PersistenceError);
    expect((error as PersistenceError).code).toBe('53300');
    expect(`${(error as Error).message}${JSON.stringify(error)}`).not.toContain(SENTINEL);
    expect(clients).toHaveLength(0);
    expect(connects()).toBe(1);
  });

  it('error de red sin SQLSTATE (ECONNREFUSED): 08006, sin filtrar el mensaje', async () => {
    const { pool } = fakePool({ connectError: Object.assign(new Error(SENTINEL), { code: 'ECONNREFUSED' }) });
    const error = await new PgExecutor(pool).run(async () => 1).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: '08006' });
    expect(`${(error as Error).message}${JSON.stringify(error)}`).not.toContain(SENTINEL);
  });

  it('fin de espera del pool y error desconocido sin código: el primero es 08006; el segundo, XX000', async () => {
    const timeout = fakePool({ connectError: new Error('timeout exceeded when trying to connect') });
    await expect(new PgExecutor(timeout.pool).run(async () => 1)).rejects.toMatchObject({ code: '08006' });
    const unknown = fakePool({ connectError: new Error(SENTINEL) });
    await expect(new PgExecutor(unknown.pool).run(async () => 1)).rejects.toMatchObject({ code: 'XX000' });
  });

  it('isUnavailableCode: conexión, recursos, apagado, tiempo de sentencia y reintentos agotados; no integridad ni desconocidos', () => {
    for (const c of ['08006', '08001', '53300', '57P01', '57014', '40001', '40P01', '55P03']) expect(isUnavailableCode(c)).toBe(true);
    for (const c of ['23505', '23503', '23514', '42703', '22P02', 'XX000', '0A000']) expect(isUnavailableCode(c)).toBe(false);
  });
});

describe('PgExecutor.run: errores de dominio y de persistencia', () => {
  it('ConsentInvariantError pasa tal cual (misma instancia), sin reintento y con un solo release()', async () => {
    const { pool, clients } = fakePool();
    const original = new ConsentInvariantError();
    const error = await new PgExecutor(pool)
      .run(async () => {
        throw original;
      })
      .catch((e: unknown) => e);
    expect(error).toBe(original);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.releases).toHaveLength(1);
  });

  it('un error con el mismo nombre pero que no es la clase conocida NO se trata como de dominio', async () => {
    const { pool } = fakePool();
    const imposter = Object.assign(new Error('x'), { name: 'ConsentInvariantError' });
    const error = await new PgExecutor(pool)
      .run(async () => {
        throw imposter;
      })
      .catch((e: unknown) => e);
    expect(error).not.toBe(imposter);
    expect(error).toBeInstanceOf(PersistenceError);
  });

  it('un PersistenceError lanzado dentro de la transacción no se envuelve', async () => {
    const { pool, clients } = fakePool();
    const original = new PersistenceError('XX001');
    const error = await new PgExecutor(pool)
      .run(async () => {
        throw original;
      })
      .catch((e: unknown) => e);
    expect(error).toBe(original);
    expect(clients).toHaveLength(1);
  });
});

describe('PgExecutor.run: reintentos 40001 y 40P01', () => {
  for (const code of ['40001', '40P01']) {
    it(`${code}: repite la transacción COMPLETA con un cliente nuevo en cada intento (hasta 4) y luego falla con el SQLSTATE`, async () => {
      const { pool, clients, connects } = fakePool();
      let calls = 0;
      const error = await new PgExecutor(pool)
        .run(async (tx) => {
          calls++;
          await tx.query('SELECT trabajo');
          throw sqlError(code);
        })
        .catch((e: unknown) => e);
      expect((error as PersistenceError).code).toBe(code);
      expect(calls).toBe(4);
      expect(connects()).toBe(4);
      expect(new Set(clients.map((c) => c.id)).size).toBe(4); // ningún cliente reutilizado
      for (const c of clients) {
        expect(c.log).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED', 'SELECT trabajo', 'ROLLBACK']);
        expect(c.releases).toHaveLength(1);
      }
    });
  }

  it('se recupera al tercer intento: devuelve el resultado, confirma solo el último y libera cada cliente una vez', async () => {
    const { pool, clients } = fakePool();
    let calls = 0;
    const result = await new PgExecutor(pool).run(async () => {
      calls++;
      if (calls < 3) throw sqlError('40P01');
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(clients).toHaveLength(3);
    expect(clients.map((c) => c.log.at(-1))).toEqual(['ROLLBACK', 'ROLLBACK', 'COMMIT']);
    for (const c of clients) expect(c.releases).toHaveLength(1);
  });

  it('un error no reintentable (23505) no se repite', async () => {
    const { pool, connects } = fakePool();
    await expect(
      new PgExecutor(pool).run(async () => {
        throw sqlError('23505');
      }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(connects()).toBe(1);
  });

  it('un reintento tras ROLLBACK fallido descarta el cliente roto y el siguiente intento usa uno distinto', async () => {
    const { pool, clients } = fakePool({ rollbackFails: true });
    let calls = 0;
    await new PgExecutor(pool)
      .run(async () => {
        calls++;
        throw sqlError('40001');
      })
      .catch(() => undefined);
    expect(calls).toBe(4);
    expect(clients.map((c) => c.releases)).toEqual([[true], [true], [true], [true]]);
    expect(new Set(clients.map((c) => c.id)).size).toBe(4);
  });
});
