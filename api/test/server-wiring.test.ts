import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';

const SENTINEL = 'S3NT1NEL-NO-DEBE-APARECER';
const mocks = vi.hoisted(() => ({ events: [] as string[], verifyPool: vi.fn(), planMigrations: vi.fn(), listen: vi.fn(), appClose: vi.fn(), poolEnd: vi.fn(), listenError: undefined as unknown }));

vi.mock('../src/db/pool.js', async (orig) => ({
  ...(await orig<typeof import('../src/db/pool.js')>()),
  verifyPool: mocks.verifyPool,
  createPool: () => ({ connect: async () => ({ release: () => undefined }), query: async () => ({ rows: [] }), end: mocks.poolEnd }),
}));
vi.mock('../src/db/migrate.js', async (orig) => ({ ...(await orig<typeof import('../src/db/migrate.js')>()), planMigrations: mocks.planMigrations }));
vi.mock('../src/app.js', () => ({
  buildApp: () => {
    mocks.events.push('buildApp');
    return { listen: mocks.listen, close: mocks.appClose };
  },
}));

import { startServer } from '../src/server.js';

const config = { persistence: { kind: 'postgres' }, bookingTokenKeyring: null, calendarWebhookSecret: null, bookingTokenTtlHours: 1, connectionLimits: undefined, port: 3000, host: '127.0.0.1' } as unknown as Config;
const plan = (pending: unknown[] = []) => ({ schema: 'financore', schemaExists: true, canCreate: true, applied: [], pending });
const env = () => {
  const handlers = new Map<string, () => void>();
  return { handlers, env: { proc: { platform: 'win32', on: (s: string, f: () => void) => void handlers.set(s, f) }, exit: vi.fn(), log: vi.fn(), warn: vi.fn() } };
};

beforeEach(() => {
  process.env.PGPORT = '54329'; // variable no secreta; el pool está simulado: no hay conexión real
  mocks.events.length = 0;
  mocks.verifyPool.mockReset().mockImplementation(async () => void mocks.events.push('verifyPool'));
  mocks.planMigrations.mockReset().mockImplementation(async () => (mocks.events.push('planMigrations'), plan()));
  mocks.listen.mockReset().mockImplementation(async () => void mocks.events.push('listen'));
  mocks.appClose.mockReset().mockImplementation(async () => void mocks.events.push('app.close'));
  mocks.poolEnd.mockReset().mockImplementation(async () => void mocks.events.push('pool.end'));
});

describe('cableado de arranque (startServer)', () => {
  it('listen() solo ocurre después de verifyPool y de la verificación de migraciones', async () => {
    await startServer(config, env().env);
    expect(mocks.events).toEqual(['verifyPool', 'planMigrations', 'buildApp', 'listen']);
  });

  it.each([
    ['migración pendiente', () => mocks.planMigrations.mockImplementation(async () => plan([{ version: 2, name: 'n', checksum: 'b'.repeat(64), objects: [] }]))],
    ['identidad incorrecta', () => mocks.verifyPool.mockRejectedValue(Object.assign(new Error(SENTINEL), { code: 'ECONNREFUSED' }))],
  ])('verificación fallida (%s): ni buildApp ni listen, y el pool se cierra una vez', async (_n, breakIt) => {
    breakIt();
    const e = env();
    const error = await startServer(config, e.env).catch((x: unknown) => x);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(SENTINEL);
    expect(mocks.listen).not.toHaveBeenCalled();
    expect(mocks.events).not.toContain('buildApp');
    expect(mocks.poolEnd).toHaveBeenCalledTimes(1);
    expect(e.handlers.size).toBe(0); // no se registraron señales
  });

  it('si listen falla, se cierra el pool y se relanza el error', async () => {
    mocks.listen.mockRejectedValue(new Error('EADDRINUSE'));
    await expect(startServer(config, env().env)).rejects.toThrow('EADDRINUSE');
    expect(mocks.poolEnd).toHaveBeenCalledTimes(1);
  });

  it('una señal tras el arranque cierra app.close() antes de pool.end() y sale con 0', async () => {
    const e = env();
    await startServer(config, e.env);
    mocks.events.length = 0;
    e.handlers.get('SIGINT')?.();
    await vi.waitFor(() => expect(e.env.exit).toHaveBeenCalledWith(0));
    expect(mocks.events).toEqual(['app.close', 'pool.end']);
  });
});
