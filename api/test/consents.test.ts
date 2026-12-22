import { describe, expect, it } from 'vitest';
import { CURRENT_CONSENT_VERSION } from '../src/domain/consents.js';
import { bearer, setup } from './helpers.js';

type App = ReturnType<typeof setup>['app'];

const V = CURRENT_CONSENT_VERSION.SHARE_WITH_ADVISOR;
const share = (over: Record<string, unknown> = {}) => ({
  type: 'SHARE_WITH_ADVISOR',
  version: V,
  advisorId: 'adv-2',
  scope: ['assessment', 'contact'],
  ...over,
});

const grant = (app: App, token: string | null, body: unknown) =>
  app.inject({
    method: 'POST',
    url: '/v1/consents',
    headers: token ? bearer(token) : {},
    body: body as object,
  });

const revoke = (app: App, token: string | null, id: string) =>
  app.inject({ method: 'POST', url: `/v1/consents/${id}/revoke`, headers: token ? bearer(token) : {} });

const requestAsesoria = (app: App, token: string, key: string, advisorId: string, consentId: string) =>
  app.inject({
    method: 'POST',
    url: '/v1/consultation-requests',
    headers: { ...bearer(token), 'idempotency-key': key },
    body: { advisorId, consentId },
  });

describe('POST /v1/consents — otorgar', () => {
  it('crea el consentimiento con finalidad, versión, asesor y trazabilidad', async () => {
    const { app } = setup();
    const res = await grant(app, 'tok-a', share());
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      type: 'SHARE_WITH_ADVISOR',
      version: V,
      advisorId: 'adv-2',
      scope: ['assessment', 'contact'],
      grantedAt: '2027-03-01T12:00:00.000Z',
      revokedAt: null,
      revocationReason: null,
      supersededBy: null,
    });
    expect(res.json().id).toEqual(expect.any(String));
    expect(res.json()).not.toHaveProperty('userId');
  });

  it('repetir el mismo consentimiento es idempotente (200, mismo id)', async () => {
    const { app } = setup();
    const first = (await grant(app, 'tok-a', share())).json();
    const again = await grant(app, 'tok-a', share());
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.id);
  });

  it('el usuario sale del token: un userId en el cuerpo se ignora', async () => {
    const { app, repos } = setup();
    const res = await grant(app, 'tok-b', share({ userId: 'user-a' }));
    expect(res.statusCode).toBe(201);
    const stored = await repos.consents.get(res.json().id);
    expect(stored?.userId).toBe('user-b');
  });

  it('cambiar el alcance con la misma versión reemplaza al anterior (SUPERSEDED)', async () => {
    const { app } = setup();
    const first = (await grant(app, 'tok-a', share({ scope: ['assessment'] }))).json();
    const second = await grant(app, 'tok-a', share({ scope: ['assessment', 'contact'] }));
    expect(second.statusCode).toBe(201);
    expect(second.json().id).not.toBe(first.id);
    // El anterior ya no está vigente: revocarlo es idempotente y muestra el motivo.
    const old = (await revoke(app, 'tok-a', first.id)).json();
    expect(old.revocationReason).toBe('SUPERSEDED');
    expect(old.supersededBy).toBe(second.json().id);
  });

  it('versión distinta de la vigente => 409 sin crear nada', async () => {
    const { app, repos } = setup();
    const res = await grant(app, 'tok-a', share({ version: '0' }));
    expect(res.statusCode).toBe(409);
    expect(res.json().type).toMatch(/consent-version-outdated$/);
    expect(await repos.consents.findActiveShare('user-a', 'adv-2', new Date('2027-03-01T12:00:00Z'))).toBeUndefined();
  });

  it('valida el discriminador y los campos según el tipo (400)', async () => {
    const { app } = setup();
    const bad: unknown[] = [
      {},
      null,
      share({ type: 'MARKETING' }),
      share({ type: undefined }),
      share({ type: 42 }),
      share({ version: undefined }),
      share({ version: '' }),
      share({ advisorId: undefined }),
      share({ advisorId: '' }),
      share({ scope: [] }),
      share({ scope: undefined }),
      share({ scope: 'assessment' }),
      share({ scope: ['assessment', 'assessment'] }),
      share({ scope: ['assessment', 'bank-passwords'] }),
      share({ scope: [1] }),
    ];
    for (const body of bad) {
      const res = await grant(app, 'tok-a', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('asesor inexistente o inactivo => 404', async () => {
    const { app } = setup();
    expect((await grant(app, 'tok-a', share({ advisorId: 'no-existe' }))).statusCode).toBe(404);
    expect((await grant(app, 'tok-a', share({ advisorId: 'adv-off' }))).statusCode).toBe(404);
  });

  it('exige autenticación y rol de usuario', async () => {
    const { app } = setup();
    expect((await grant(app, null, share())).statusCode).toBe(401);
    expect((await grant(app, 'nope', share())).statusCode).toBe(401);
    expect((await grant(app, 'tok-adv1', share())).statusCode).toBe(403);
    expect((await grant(app, 'tok-admin', share())).statusCode).toBe(403);
  });
});

describe('POST /v1/consents/{id}/revoke — revocar', () => {
  it('revoca el propio consentimiento y es idempotente', async () => {
    const { app } = setup();
    const { id } = (await grant(app, 'tok-a', share())).json();
    const res = await revoke(app, 'tok-a', id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, revokedAt: '2027-03-01T12:00:00.000Z', revocationReason: 'USER_REQUEST' });

    const again = await revoke(app, 'tok-a', id);
    expect(again.statusCode).toBe(200);
    expect(again.json().revokedAt).toBe(res.json().revokedAt);
  });

  it('el consentimiento de otro usuario o inexistente => 404 (no revela existencia)', async () => {
    const { app, repos } = setup();
    expect((await revoke(app, 'tok-b', 'consent-a1')).statusCode).toBe(404);
    expect((await revoke(app, 'tok-a', 'no-existe')).statusCode).toBe(404);
    // El ajeno no fue tocado.
    expect((await repos.consents.get('consent-a1'))?.revokedAt).toBeNull();
  });

  it('exige autenticación y rol de usuario', async () => {
    const { app } = setup();
    expect((await revoke(app, null, 'consent-a1')).statusCode).toBe(401);
    expect((await revoke(app, 'tok-adv1', 'consent-a1')).statusCode).toBe(403);
    expect((await revoke(app, 'tok-admin', 'consent-a1')).statusCode).toBe(403);
  });

  it('revocar es independiente: no afecta a los consentimientos de otros asesores', async () => {
    const { app } = setup();
    const toAdv2 = (await grant(app, 'tok-a', share())).json();
    await revoke(app, 'tok-a', 'consent-a1');
    // consent-a1 (adv-1) revocado; el de adv-2 sigue vigente.
    const again = await grant(app, 'tok-a', share());
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(toAdv2.id);
    expect(again.json().revokedAt).toBeNull();
  });
});

describe('efecto de la revocación en solicitudes y prospectos', () => {
  const prospect = (app: App, id: string) =>
    app.inject({ method: 'GET', url: `/v1/advisor/prospects/${id}`, headers: bearer('tok-adv1') });

  it('tras revocar, no se pueden crear solicitudes y el prospecto sigue visible como REVOKED', async () => {
    const { app } = setup();
    const created = await requestAsesoria(app, 'tok-a', 'k1', 'adv-1', 'consent-a1');
    expect(created.statusCode).toBe(201);
    const { id } = created.json();
    expect((await prospect(app, id)).json().consentStatus).toBe('ACTIVE');

    await revoke(app, 'tok-a', 'consent-a1');

    const after = await prospect(app, id);
    expect(after.statusCode).toBe(200);
    expect(after.json()).toMatchObject({ id, consentStatus: 'REVOKED', status: 'REQUESTED' });
    const list = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('tok-adv1') });
    expect(list.json().prospects[0].consentStatus).toBe('REVOKED');

    // Una solicitud nueva con el consentimiento revocado se rechaza.
    expect((await requestAsesoria(app, 'tok-a', 'k2', 'adv-1', 'consent-a1')).statusCode).toBe(403);
  });

  it('al consentir de nuevo, el mismo prospecto vuelve a ACTIVE sin crear otra solicitud', async () => {
    const { app, repos } = setup();
    const { id } = (await requestAsesoria(app, 'tok-a', 'k1', 'adv-1', 'consent-a1')).json();
    await revoke(app, 'tok-a', 'consent-a1');
    expect((await prospect(app, id)).json().consentStatus).toBe('REVOKED');

    const renewed = await grant(app, 'tok-a', share({ advisorId: 'adv-1' }));
    expect(renewed.statusCode).toBe(201);
    expect((await prospect(app, id)).json().consentStatus).toBe('ACTIVE');
    expect(await repos.requests.listByAdvisor('adv-1')).toHaveLength(1);
  });

  it('flujo completo solo por API: consentir → solicitar → el asesor lo ve', async () => {
    const { app } = setup();
    const consent = (await grant(app, 'tok-b', share({ advisorId: 'adv-2' }))).json();
    const created = await requestAsesoria(app, 'tok-b', 'kb', 'adv-2', consent.id);
    expect(created.statusCode).toBe(201);
    const list = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('tok-adv2') });
    expect(list.json().prospects).toEqual([
      expect.objectContaining({ id: created.json().id, consentStatus: 'ACTIVE' }),
    ]);
  });
});

describe('límites de la revocación y de SUPERSEDED', () => {
  const NOW_DATE = new Date('2027-03-01T12:00:00Z');
  const detail = (app: App, token: string, id: string) =>
    app.inject({ method: 'GET', url: `/v1/advisor/prospects/${id}`, headers: bearer(token) });
  const list = (app: App, token: string) =>
    app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer(token) });

  it('el prospecto expone solo campos de identificación y estado, con o sin consentimiento', async () => {
    // Lista cerrada: si se añade un campo (p. ej. respuestas del cuestionario), esta prueba falla
    // y obliga a decidir que ese dato solo se devuelva con consentStatus ACTIVE y alcance suficiente.
    const ALLOWED = ['consentStatus', 'folio', 'id', 'source', 'status'];
    const { app } = setup();
    const { id } = (await requestAsesoria(app, 'tok-a', 'k1', 'adv-1', 'consent-a1')).json();

    for (const expected of ['ACTIVE', 'REVOKED']) {
      if (expected === 'REVOKED') await revoke(app, 'tok-a', 'consent-a1');
      const one = (await detail(app, 'tok-adv1', id)).json();
      const many = (await list(app, 'tok-adv1')).json().prospects[0];
      expect(one.consentStatus).toBe(expected);
      expect(Object.keys(one).sort()).toEqual(ALLOWED);
      expect(Object.keys(many).sort()).toEqual(ALLOWED);
    }
  });

  it('SUPERSEDED no toca el consentimiento del mismo usuario con otro asesor', async () => {
    const { app, repos } = setup();
    const toAdv2 = (await grant(app, 'tok-a', share({ scope: ['assessment'] }))).json();
    const r1 = (await requestAsesoria(app, 'tok-a', 'k1', 'adv-1', 'consent-a1')).json();
    const r2 = (await requestAsesoria(app, 'tok-a', 'k2', 'adv-2', toAdv2.id)).json();

    const replacement = await grant(app, 'tok-a', share({ scope: ['contact'] }));
    expect(replacement.statusCode).toBe(201);

    const old = await repos.consents.get(toAdv2.id);
    expect(old).toMatchObject({ revocationReason: 'SUPERSEDED', supersededBy: replacement.json().id });
    const untouched = await repos.consents.get('consent-a1');
    expect(untouched).toMatchObject({ revokedAt: null, revocationReason: null, supersededBy: null });
    expect(await repos.consents.findActiveShare('user-a', 'adv-1', NOW_DATE)).toBeDefined();
    expect((await detail(app, 'tok-adv1', r1.id)).json().consentStatus).toBe('ACTIVE');
    expect((await detail(app, 'tok-adv2', r2.id)).json().consentStatus).toBe('ACTIVE');
  });

  it('SUPERSEDED no toca el consentimiento de otro usuario con el mismo asesor', async () => {
    const { app, repos } = setup();
    const first = (await grant(app, 'tok-b', share({ advisorId: 'adv-1', scope: ['assessment'] }))).json();
    const second = await grant(app, 'tok-b', share({ advisorId: 'adv-1', scope: ['contact'] }));
    expect(second.statusCode).toBe(201);

    expect(await repos.consents.get(first.id)).toMatchObject({ revocationReason: 'SUPERSEDED' });
    expect(await repos.consents.get('consent-a1')).toMatchObject({
      userId: 'user-a',
      revokedAt: null,
      revocationReason: null,
    });
  });

  it('un consentimiento revocado por el usuario conserva su motivo al otorgar uno nuevo', async () => {
    const { app, repos } = setup();
    await revoke(app, 'tok-a', 'consent-a1');
    const renewed = await grant(app, 'tok-a', share({ advisorId: 'adv-1' }));
    expect(renewed.statusCode).toBe(201);
    expect(await repos.consents.get('consent-a1')).toMatchObject({
      revocationReason: 'USER_REQUEST',
      supersededBy: null,
    });
  });

  it('al reemplazar, el prospecto sigue ACTIVE pero el consentId viejo ya no sirve para solicitar', async () => {
    const { app } = setup();
    const { id } = (await requestAsesoria(app, 'tok-a', 'k1', 'adv-1', 'consent-a1')).json();

    const replacement = await grant(app, 'tok-a', share({ advisorId: 'adv-1', scope: ['assessment', 'contact'] }));
    expect(replacement.statusCode).toBe(201);

    expect((await detail(app, 'tok-adv1', id)).json().consentStatus).toBe('ACTIVE');
    expect((await requestAsesoria(app, 'tok-a', 'k2', 'adv-1', 'consent-a1')).statusCode).toBe(403);
  });

  it('revocar el consentimiento de un asesor no afecta a los prospectos de otro', async () => {
    const { app } = setup();
    const toAdv2 = (await grant(app, 'tok-a', share())).json();
    const r1 = (await requestAsesoria(app, 'tok-a', 'k1', 'adv-1', 'consent-a1')).json();
    const r2 = (await requestAsesoria(app, 'tok-a', 'k2', 'adv-2', toAdv2.id)).json();

    await revoke(app, 'tok-a', 'consent-a1');

    expect((await detail(app, 'tok-adv1', r1.id)).json().consentStatus).toBe('REVOKED');
    expect((await detail(app, 'tok-adv2', r2.id)).json().consentStatus).toBe('ACTIVE');
  });
});

describe('atomicidad de solicitudes', () => {
  it('dos solicitudes simultáneas con la misma clave crean una sola', async () => {
    const { app, repos } = setup();
    const results = await Promise.all([
      requestAsesoria(app, 'tok-a', 'same', 'adv-1', 'consent-a1'),
      requestAsesoria(app, 'tok-a', 'same', 'adv-1', 'consent-a1'),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    expect(results[0]!.json().id).toBe(results[1]!.json().id);
    expect(await repos.requests.listByAdvisor('adv-1')).toHaveLength(1);
  });

  it('dos solicitudes simultáneas con claves distintas: una se crea y la otra es 409', async () => {
    const { app, repos } = setup();
    const results = await Promise.all([
      requestAsesoria(app, 'tok-a', 'k1', 'adv-1', 'consent-a1'),
      requestAsesoria(app, 'tok-a', 'k2', 'adv-1', 'consent-a1'),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await repos.requests.listByAdvisor('adv-1')).toHaveLength(1);
  });
});
