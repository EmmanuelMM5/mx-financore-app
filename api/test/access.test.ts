import { describe, expect, it } from 'vitest';
import { bearer, setup } from './helpers.js';

const create = (app: ReturnType<typeof setup>['app'], token: string, key: string, body: object) =>
  app.inject({
    method: 'POST',
    url: '/v1/consultation-requests',
    headers: { ...bearer(token), 'idempotency-key': key },
    body,
  });

const valid = { advisorId: 'adv-1', consentId: 'consent-a1' };

describe('autenticación', () => {
  it('rechaza peticiones sin token o con token desconocido', async () => {
    const { app } = setup();
    expect((await app.inject({ method: 'GET', url: '/v1/advisor/prospects' })).statusCode).toBe(401);
    const bad = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('nope') });
    expect(bad.statusCode).toBe(401);
  });

  it('no trata nombres de propiedades de Object como tokens', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('constructor') });
    expect(res.statusCode).toBe(401);
  });
});

describe('solicitudes de asesoría', () => {
  it('crea la solicitud con folio opaco y es idempotente', async () => {
    const { app, repos } = setup();
    const first = await create(app, 'tok-a', 'k1', valid);
    expect(first.statusCode).toBe(201);
    const { folio, id } = first.json();
    expect(folio).toMatch(/^[0-9A-Z]{16}$/);

    const again = await create(app, 'tok-a', 'k1', valid);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(id);
    expect(await repos.requests.listByAdvisor('adv-1')).toHaveLength(1);
  });

  it('rechaza un segundo intento activo con otra clave', async () => {
    const { app } = setup();
    await create(app, 'tok-a', 'k1', valid);
    expect((await create(app, 'tok-a', 'k2', valid)).statusCode).toBe(409);
  });

  it('exige consentimiento propio, vigente y dirigido a ese asesor', async () => {
    const { app, repos } = setup();
    // consentimiento de otro usuario
    expect((await create(app, 'tok-b', 'k1', valid)).statusCode).toBe(403);
    // consentimiento dirigido a otro asesor
    expect((await create(app, 'tok-a', 'k2', { advisorId: 'adv-2', consentId: 'consent-a1' })).statusCode).toBe(403);
    // consentimiento revocado
    await repos.consents.revoke('consent-a1', 'user-a', new Date('2027-02-15T00:00:00Z'));
    expect((await create(app, 'tok-a', 'k3', valid)).statusCode).toBe(403);
    expect(await repos.requests.listByAdvisor('adv-1')).toHaveLength(0);
  });

  it('valida los campos requeridos', async () => {
    const { app } = setup();
    expect((await create(app, 'tok-a', 'k1', {})).statusCode).toBe(400);
  });
});

describe('aislamiento por asesor', () => {
  it('cada asesor solo lista sus propios prospectos', async () => {
    const { app } = setup();
    await create(app, 'tok-a', 'k1', valid);
    const own = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('tok-adv1') });
    expect(own.json().prospects).toHaveLength(1);
    const other = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('tok-adv2') });
    expect(other.json().prospects).toHaveLength(0);
  });

  it('un asesor ajeno recibe 404 al pedir un prospecto que no es suyo', async () => {
    const { app } = setup();
    const { id } = (await create(app, 'tok-a', 'k1', valid)).json();
    const res = await app.inject({ method: 'GET', url: `/v1/advisor/prospects/${id}`, headers: bearer('tok-adv2') });
    expect(res.statusCode).toBe(404);
    const own = await app.inject({ method: 'GET', url: `/v1/advisor/prospects/${id}`, headers: bearer('tok-adv1') });
    expect(own.statusCode).toBe(200);
  });

  it('usuarios y administradores no acceden a rutas de asesor', async () => {
    const { app } = setup();
    for (const token of ['tok-a', 'tok-admin']) {
      const res = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer(token) });
      expect(res.statusCode).toBe(403);
    }
  });

  it('el enlace de reservas solo lo ve su asesor o un usuario con consentimiento vigente', async () => {
    const { app } = setup();
    const url = '/v1/advisors/adv-1/booking';
    expect((await app.inject({ method: 'GET', url, headers: bearer('tok-adv1') })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url, headers: bearer('tok-adv2') })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url, headers: bearer('tok-a') })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url, headers: bearer('tok-b') })).statusCode).toBe(404);
  });
});
