import { describe, expect, it } from 'vitest';
import { loadConfig, parsePersistence } from '../src/config.js';

const SENTINEL = 'S3NT1NEL-NO-DEBE-APARECER';
const base = { AUTH_MODE: 'dev' };

describe('selección de persistencia (D1, D5)', () => {
  it('sin PERSISTENCE: memoria, y no exige PGPORT', () => {
    expect(loadConfig(base).persistence).toEqual({ kind: 'memory' });
    expect(loadConfig({ ...base, PERSISTENCE: 'memory' }).persistence).toEqual({ kind: 'memory' });
  });

  it('postgres es explícito y exige PGPORT válido', () => {
    expect(loadConfig({ ...base, PERSISTENCE: 'postgres', PGPORT: '54329' }).persistence).toEqual({ kind: 'postgres' });
    for (const port of [undefined, '', 'abc', '0', '65536', '54329x', ` ${SENTINEL}`]) {
      const env = { ...base, PERSISTENCE: 'postgres', ...(port === undefined ? {} : { PGPORT: port }) };
      expect(() => loadConfig(env), String(port)).toThrow(/PGPORT/);
    }
  });

  it('el destino solo puede ser dev: test y cualquier otro se rechazan', () => {
    const env = { ...base, PERSISTENCE: 'postgres', PGPORT: '54329' };
    expect(parsePersistence({ ...env, PERSISTENCE_TARGET: 'dev' })).toEqual({ kind: 'postgres' });
    for (const target of ['test', 'prod', '', SENTINEL]) {
      expect(() => parsePersistence({ ...env, PERSISTENCE_TARGET: target }), target).toThrow(/PERSISTENCE_TARGET/);
    }
  });

  it('un valor desconocido se rechaza nombrando la variable, nunca el valor', () => {
    for (const value of ['sqlite', 'POSTGRES', '', SENTINEL]) {
      let message = '';
      try {
        loadConfig({ ...base, PERSISTENCE: value });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, value).toMatch(/PERSISTENCE/);
      expect(message).not.toContain(SENTINEL);
    }
  });

  it('sin AUTH_MODE sigue sin arrancar, con cualquier persistencia', () => {
    expect(() => loadConfig({ PERSISTENCE: 'memory' })).toThrow(/AUTH_MODE/);
  });
});
