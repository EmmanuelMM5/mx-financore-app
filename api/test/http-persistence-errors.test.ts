import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AppointmentInvariantError, ConsentInvariantError } from '../src/repositories.js';
import { PersistenceError } from '../src/repositories/postgres/executor.js';
import { bearer, setup } from './helpers.js';

const SENTINEL = 'S3NT1NEL-NO-DEBE-APARECER';

function capture() {
  const lines: string[] = [];
  return { lines, stream: { write: (l: string) => void lines.push(l) } };
}

async function listWith(thrower: () => never) {
  const { lines, stream } = capture();
  const { app, repos } = setup({ logStream: stream });
  repos.requests.listByAdvisor = async () => thrower();
  const res = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('tok-adv1') });
  return { res, logs: lines.join('') };
}

describe('mapeo de errores de persistencia a HTTP (D3)', () => {
  it.each(['08006', '08001', '53300', '57P01', '57014', '40001', '40P01', '55P03'])(
    'indisponibilidad %s => 503 con Retry-After y Problem Details genérico',
    async (code) => {
      const { res, logs } = await listWith(() => {
        throw new PersistenceError(code);
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.headers['content-type']).toContain('application/problem+json');
      const body = res.json() as Record<string, unknown>;
      // Mismo esquema Problem existente: sin campos nuevos.
      expect(Object.keys(body).sort()).toEqual(['detail', 'status', 'title', 'type']);
      expect(body.status).toBe(503);
      expect(String(body.type)).toMatch(/service-unavailable$/);
      expect(res.body).not.toContain(code);
      expect(res.body).not.toMatch(/SQLSTATE|postgres|pg\b/i);
      expect(logs).toContain('persistence unavailable');
      expect(logs).toContain(`"sqlState":"${code}"`); // solo el código, solo en el log interno
    },
  );

  it.each(['23505', '23503', '23514', '42703', '22P02', 'XX000'])('integridad o defecto %s => 500 sanitizado, sin Retry-After', async (code) => {
    const { res, logs } = await listWith(() => {
      throw new PersistenceError(code);
    });
    expect(res.statusCode).toBe(500);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.json()).toEqual({ type: 'https://financore.mx/problems/internal', title: 'Error interno', status: 500 });
    expect(res.body).not.toContain(code);
    expect(logs).toContain('internal error');
  });

  it.each([
    ['ConsentInvariantError', () => new ConsentInvariantError()],
    ['AppointmentInvariantError', () => new AppointmentInvariantError()],
  ])('%s => 500 sanitizado (es un defecto, no un error del cliente)', async (name, make) => {
    const { res, logs } = await listWith(() => {
      throw make();
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ type: 'https://financore.mx/problems/internal', title: 'Error interno', status: 500 });
    expect(logs).toContain(`"errorName":"${name}"`);
  });

  it('un error cualquiera sigue siendo 500 y no filtra su mensaje (regresión)', async () => {
    const { res, logs } = await listWith(() => {
      throw new Error(`fallo ${SENTINEL}`);
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain(SENTINEL);
    expect(logs).not.toContain(SENTINEL);
  });

  it('un 503 no filtra ni el mensaje ni datos de la petición al log', async () => {
    const { lines, stream } = capture();
    const { app, repos } = setup({ logStream: stream });
    repos.requests.listByAdvisor = async () => {
      throw new PersistenceError('57014');
    };
    await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('tok-adv1') });
    const logs = lines.join('');
    for (const forbidden of ['tok-adv1', 'Bearer', 'authorization', 'Error de persistencia', ' at ', 'stack']) expect(logs).not.toContain(forbidden);
  });
});

describe('OpenAPI documenta el 503 (mismo esquema Problem)', () => {
  const text = readFileSync(fileURLToPath(new URL('../openapi/openapi.yaml', import.meta.url)), 'utf8');

  it('toda operación salvo /health declara 503 con la respuesta Problem existente', () => {
    const operations = text.split(/\r?\n(?=      operationId: )/).slice(1);
    expect(operations.length).toBeGreaterThanOrEqual(11);
    for (const block of operations) {
      const id = /operationId: (\w+)/.exec(block)?.[1];
      if (id === 'getHealth') {
        expect(block).not.toMatch(/'503'/);
        continue;
      }
      // El bloque llega hasta la siguiente operación; basta con que su `responses` incluya el 503.
      expect(block, String(id)).toContain("'503': { $ref: '#/components/responses/Problem' }");
    }
  });

  it('no se añadió ningún esquema ni campo nuevo: Problem sigue teniendo type, title, status y detail', () => {
    const problem = /    Problem:\n      type: object[\s\S]*?(?=\n    \w)/.exec(text.slice(text.indexOf('  schemas:')))?.[0] ?? '';
    for (const field of ['type:', 'title:', 'status:', 'detail:']) expect(problem).toContain(field);
    expect(problem).not.toMatch(/retry|sqlstate|code:/i);
  });
});
