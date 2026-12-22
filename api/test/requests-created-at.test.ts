import { describe, expect, it } from 'vitest';
import { bearer, NOW, setup } from './helpers.js';

// FA-03 B1.2: `createdAt` de la solicitud lo fija el servidor con su reloj. El cliente no puede
// enviarlo y la API pública NO lo expone (los esquemas de OpenAPI no se amplían).
const create = (app: ReturnType<typeof setup>['app'], key: string, body: object) =>
  app.inject({ method: 'POST', url: '/v1/consultation-requests', headers: { ...bearer('tok-a'), 'idempotency-key': key }, body });

describe('createdAt de la solicitud', () => {
  it('lo fija el servidor con su reloj, aunque el cliente envíe uno distinto', async () => {
    const { app, repos } = setup();
    const res = await create(app, 'k1', { advisorId: 'adv-1', consentId: 'consent-a1', createdAt: '1999-01-01T00:00:00Z', created_at: '1999-01-01T00:00:00Z' });
    expect(res.statusCode).toBe(201);
    const stored = await repos.requests.get(res.json().id);
    expect(stored?.createdAt.toISOString()).toBe(new Date(NOW).toISOString());
  });

  it('no aparece en la respuesta de creación ni en el prospecto (contrato público sin ampliar)', async () => {
    const { app } = setup();
    const created = await create(app, 'k1', { advisorId: 'adv-1', consentId: 'consent-a1' });
    expect(Object.keys(created.json()).sort()).toEqual(['folio', 'id', 'status']);
    const list = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('tok-adv1') });
    for (const p of list.json().prospects) expect(Object.keys(p).sort()).toEqual(['consentStatus', 'folio', 'id', 'source', 'status']);
    const one = await app.inject({ method: 'GET', url: `/v1/advisor/prospects/${created.json().id}`, headers: bearer('tok-adv1') });
    expect(JSON.stringify(one.json())).not.toMatch(/createdAt|created_at/);
  });

  it('repetir con la misma clave devuelve la solicitud original sin cambiar su createdAt', async () => {
    const { app, repos } = setup();
    const first = await create(app, 'k1', { advisorId: 'adv-1', consentId: 'consent-a1' });
    const again = await create(app, 'k1', { advisorId: 'adv-1', consentId: 'consent-a1', createdAt: '2000-01-01T00:00:00Z' });
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.json().id);
    expect((await repos.requests.get(first.json().id))?.createdAt.toISOString()).toBe(new Date(NOW).toISOString());
  });
});
