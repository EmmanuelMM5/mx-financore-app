import { describe, expect, it } from 'vitest';
import { MockCalendarProvider } from '../src/providers/mocks.js';
import { DEFAULT_CONNECTION_LIMITS, toClientBookingView } from '../src/domain/booking-config.js';
import { bearer, NOW, seedBookingConfig, setup } from './helpers.js';

type App = ReturnType<typeof setup>['app'];

const valid = {
  provider: 'GOOGLE_CALENDAR',
  pageUrl: 'https://calendar.google.com/calendar/appointments/schedules/abc123',
  timezone: 'America/Tijuana',
  enabled: true,
};

const getCfg = (app: App, token: string | null, id = 'adv-1') =>
  app.inject({
    method: 'GET',
    url: `/v1/advisors/${id}/booking-config`,
    headers: token ? bearer(token) : {},
  });
const putCfg = (app: App, token: string | null, body: unknown, id = 'adv-1') =>
  app.inject({
    method: 'PUT',
    url: `/v1/advisors/${id}/booking-config`,
    headers: token ? bearer(token) : {},
    payload: body as object,
  });
const clientView = (app: App, token: string, id = 'adv-1') =>
  app.inject({ method: 'GET', url: `/v1/advisors/${id}/booking`, headers: bearer(token) });

describe('configuración de reservas — autorización', () => {
  it('401 sin token en GET y PUT', async () => {
    const { app } = setup();
    expect((await getCfg(app, null)).statusCode).toBe(401);
    expect((await putCfg(app, null, valid)).statusCode).toBe(401);
    expect((await getCfg(app, 'desconocido')).statusCode).toBe(401);
  });

  it('403 para usuario común, admin genérico y asesor ajeno (GET y PUT)', async () => {
    const { app, repos } = setup();
    const before = await repos.advisors.get('adv-1');
    for (const token of ['tok-a', 'tok-admin', 'tok-adv2']) {
      expect((await getCfg(app, token)).statusCode).toBe(403);
      expect((await putCfg(app, token, valid)).statusCode).toBe(403);
    }
    expect(await repos.advisors.get('adv-1')).toEqual(before);
  });

  it('403 uniforme aunque el asesor no exista (no revela ids)', async () => {
    const { app } = setup();
    for (const token of ['tok-a', 'tok-admin', 'tok-adv1']) {
      expect((await getCfg(app, token, 'no-existe')).statusCode).toBe(403);
      expect((await putCfg(app, token, valid, 'no-existe')).statusCode).toBe(403);
    }
  });

  it('el propietario lee y modifica su propia configuración', async () => {
    const { app } = setup();
    const read = await getCfg(app, 'tok-adv1');
    expect(read.statusCode).toBe(200);
    expect(read.json().pageUrl).toBe('https://calendar.app.google/adv-1');
    expect((await putCfg(app, 'tok-adv1', valid)).statusCode).toBe(200);
  });

  it('PLATFORM_ADMIN lee y modifica la de cualquier asesor; 404 si el asesor no existe', async () => {
    const { app } = setup();
    expect((await getCfg(app, 'tok-padmin', 'adv-2')).statusCode).toBe(200);
    expect((await putCfg(app, 'tok-padmin', valid, 'adv-2')).statusCode).toBe(200);
    expect((await getCfg(app, 'tok-padmin', 'no-existe')).statusCode).toBe(404);
    expect((await putCfg(app, 'tok-padmin', valid, 'no-existe')).statusCode).toBe(404);
  });

  it('GET de un asesor sin configuración => 404', async () => {
    const { app } = setup();
    expect((await getCfg(app, 'tok-padmin', 'adv-off')).statusCode).toBe(404);
  });

  it('PLATFORM_ADMIN no obtiene permisos financieros ni de consentimiento', async () => {
    const { app } = setup();
    const t = 'tok-padmin';
    expect((await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer(t) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/advisor/prospects/x', headers: bearer(t) })).statusCode).toBe(403);
    const grant = await app.inject({
      method: 'POST',
      url: '/v1/consents',
      headers: bearer(t),
      payload: { type: 'SHARE_WITH_ADVISOR', version: '1', advisorId: 'adv-1', scope: ['assessment'] },
    });
    expect(grant.statusCode).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/consents/consent-a1/revoke', headers: bearer(t) })).statusCode,
    ).toBe(403);
    // Tampoco entra por la vista de clientes sin consentimiento propio.
    expect((await clientView(app, t)).statusCode).toBe(404);
  });
});

describe('configuración de reservas — aislamiento entre asesores', () => {
  it('modificar al asesor 1 no cambia al asesor 2', async () => {
    const { app, repos } = setup();
    const adv2 = await repos.advisors.get('adv-2');
    expect((await putCfg(app, 'tok-adv1', valid)).statusCode).toBe(200);
    expect(await repos.advisors.get('adv-2')).toEqual(adv2);
    expect((await getCfg(app, 'tok-adv2', 'adv-2')).json().pageUrl).toBe('https://calendar.app.google/adv-2');
  });

  it('el asesor 2 no puede escribir sobre el asesor 1 aunque conozca el id', async () => {
    const { app, repos } = setup();
    const before = await repos.advisors.get('adv-1');
    expect((await putCfg(app, 'tok-adv2', valid, 'adv-1')).statusCode).toBe(403);
    expect(await repos.advisors.get('adv-1')).toEqual(before);
  });
});

describe('configuración de reservas — validación', () => {
  const rejected = async (body: unknown) => {
    const { app, repos } = setup();
    const before = await repos.advisors.get('adv-1');
    const res = await putCfg(app, 'tok-adv1', body);
    expect(res.statusCode).toBe(400);
    expect(await repos.advisors.get('adv-1')).toEqual(before);
    return res;
  };
  const withField = (field: string, value: unknown) => ({ ...valid, [field]: value });

  it.each([
    ['http', 'http://calendar.app.google/x'],
    ['esquema ajeno', 'javascript:alert(1)'],
    ['no es URL', 'no-es-una-url'],
    ['credenciales', 'https://user:pass@calendar.app.google/x'],
    ['solo usuario', 'https://user@calendar.app.google/x'],
    ['puerto', 'https://calendar.app.google:8443/x'],
    ['host ajeno', 'https://evil.example/x'],
    ['subdominio no listado', 'https://evil.calendar.google.com/x'],
    ['sufijo engañoso', 'https://calendar.google.com.evil.example/x'],
    ['host listado como usuario', 'https://calendar.google.com@evil.example/x'],
    ['punto final', 'https://calendar.google.com./x'],
    ['espacios', 'https://calendar.app.google/a b'],
    ['vacío', ''],
    ['no es cadena', 42],
    ['demasiado larga', `https://calendar.app.google/${'a'.repeat(2100)}`],
  ])('rechaza pageUrl: %s', async (_name, pageUrl) => {
    await rejected(withField('pageUrl', pageUrl));
  });

  it.each([
    ['desconocido', 'CALENDLY'],
    ['mock (solo pruebas internas)', 'mock'],
    ['minúsculas', 'google_calendar'],
    ['no es cadena', 7],
  ])('rechaza provider: %s', async (_name, provider) => {
    await rejected(withField('provider', provider));
  });

  it.each([
    ['abreviatura', 'CST'],
    ['inexistente', 'Foo/Bar'],
    ['vacía', ''],
    ['no es cadena', 5],
  ])('rechaza timezone: %s', async (_name, timezone) => {
    await rejected(withField('timezone', timezone));
  });

  it('rechaza enabled que no sea booleano', async () => {
    await rejected(withField('enabled', 'true'));
    await rejected(withField('enabled', 1));
  });

  it.each(['provider', 'pageUrl', 'timezone', 'enabled'])('rechaza si falta %s', async (field) => {
    const body: Record<string, unknown> = { ...valid };
    delete body[field];
    await rejected(body);
  });

  it('rechaza propiedades adicionales, incluidos secretos y metadatos del servidor, sin eco del valor', async () => {
    for (const extra of [
      { apiKey: 'sk-secreto-123' },
      { token: 'abc' },
      { updatedBy: 'otro' },
      { updatedAt: '2020-01-01T00:00:00Z' },
      { __proto__: { x: 1 }, clientSecret: 'zzz' },
    ]) {
      const res = await rejected({ ...valid, ...extra });
      expect(res.body).not.toContain('sk-secreto-123');
      expect(res.body).not.toContain('zzz');
    }
  });

  it('rechaza cuerpos que no son un objeto', async () => {
    const { app } = setup();
    for (const payload of [[], 'texto', null]) {
      const res = await app.inject({
        method: 'PUT',
        url: '/v1/advisors/adv-1/booking-config',
        headers: { ...bearer('tok-adv1'), 'content-type': 'application/json' },
        payload: JSON.stringify(payload),
      });
      expect(res.statusCode).toBe(400);
    }
    expect((await putCfg(app, 'tok-adv1', undefined as unknown as object)).statusCode).toBe(400);
  });

  it('acepta ambos hosts permitidos y normaliza la URL guardada', async () => {
    const { app } = setup();
    for (const pageUrl of ['https://calendar.app.google/AbC', 'https://CALENDAR.google.com/calendar/appointments/x']) {
      const res = await putCfg(app, 'tok-adv1', withField('pageUrl', pageUrl));
      expect(res.statusCode).toBe(200);
      expect(res.json().pageUrl.startsWith('https://calendar.')).toBe(true);
    }
  });
});

describe('configuración de reservas — trazabilidad, reemplazo e idempotencia', () => {
  it('updatedBy y updatedAt salen del contexto autenticado y del reloj, no del cuerpo', async () => {
    const { app, repos } = setup();
    const res = await putCfg(app, 'tok-padmin', valid, 'adv-2');
    expect(res.json()).toMatchObject({ updatedBy: 'support-1', updatedAt: new Date(NOW).toISOString() });
    expect((await repos.advisors.get('adv-2'))?.bookingConfig?.updatedBy).toBe('support-1');

    const own = await putCfg(app, 'tok-adv1', { ...valid, enabled: false });
    expect(own.json().updatedBy).toBe('u-adv-1');
  });

  it('reemplaza la configuración completa y deja intactos los demás campos del asesor', async () => {
    const { app, repos } = setup();
    const before = await repos.advisors.get('adv-1');
    const body = {
      provider: 'GOOGLE_CALENDAR',
      pageUrl: 'https://calendar.app.google/nuevo',
      timezone: 'America/Cancun',
      enabled: false,
    };
    expect((await putCfg(app, 'tok-adv1', body)).statusCode).toBe(200);
    const after = await repos.advisors.get('adv-1');
    expect(after?.bookingConfig).toMatchObject(body);
    expect({ ...after, bookingConfig: null }).toEqual({ ...before, bookingConfig: null });
  });

  it('es idempotente: repetir el mismo contenido no cambia el estado ni la auditoría', async () => {
    const { app, repos } = setup();
    const first = await putCfg(app, 'tok-adv1', valid);
    const stored = await repos.advisors.get('adv-1');
    const again = await putCfg(app, 'tok-padmin', valid); // otro actor, mismo contenido
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(await repos.advisors.get('adv-1')).toEqual(stored);
    expect(again.json().updatedBy).toBe('u-adv-1');
  });

  it('el GET devuelve exactamente lo guardado por el PUT', async () => {
    const { app } = setup();
    const put = await putCfg(app, 'tok-adv1', valid);
    expect((await getCfg(app, 'tok-adv1')).json()).toEqual(put.json());
    expect(Object.keys(put.json()).sort()).toEqual(
      ['enabled', 'pageUrl', 'provider', 'timezone', 'updatedAt', 'updatedBy'],
    );
  });
});

describe('GET /v1/advisors/{id}/booking — vista para clientes', () => {
  const CLIENT_FIELDS = ['advisorId', 'available', 'bookingPageUrl', 'provider', 'timezone'];

  it('devuelve solo la lista cerrada de campos, sin datos administrativos', async () => {
    const { app } = setup();
    for (const token of ['tok-a', 'tok-adv1']) {
      const res = await clientView(app, token);
      expect(res.statusCode).toBe(200);
      expect(Object.keys(res.json()).sort()).toEqual(CLIENT_FIELDS);
      expect(res.json()).toEqual({
        advisorId: 'adv-1',
        available: true,
        provider: 'GOOGLE_CALENDAR',
        bookingPageUrl: 'https://calendar.app.google/adv-1',
        timezone: 'America/Mexico_City',
      });
      expect(res.body).not.toContain('updatedBy');
      expect(res.body).not.toContain('seed');
    }
  });

  it('conserva las reglas de acceso: asesor ajeno 404 (igual que inexistente), sin consentimiento 404, sin token 401', async () => {
    const { app } = setup();
    expect((await clientView(app, 'tok-adv2')).statusCode).toBe(404);
    expect((await clientView(app, 'tok-b')).statusCode).toBe(404);
    expect((await clientView(app, 'tok-admin')).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/v1/advisors/adv-1/booking' })).statusCode).toBe(401);
  });

  it('available=false con campos nulos si la configuración está deshabilitada', async () => {
    const { app } = setup();
    await putCfg(app, 'tok-adv1', { ...valid, enabled: false });
    for (const token of ['tok-a', 'tok-adv1']) {
      const res = await clientView(app, token);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        advisorId: 'adv-1',
        available: false,
        provider: null,
        bookingPageUrl: null,
        timezone: null,
      });
    }
  });

  it('available=false si el asesor no tiene configuración', async () => {
    const { repos } = setup();
    const advisor = (await repos.advisors.get('adv-off'))!;
    const view = toClientBookingView(advisor, new MockCalendarProvider(null), await repos.connections.get('adv-off'), new Date(NOW), DEFAULT_CONNECTION_LIMITS);
    expect(view).toMatchObject({ available: false, provider: null, bookingPageUrl: null, timezone: null });
  });

  it('available=false si el asesor está INACTIVE aunque su configuración esté habilitada', async () => {
    const { repos } = setup();
    const advisor = (await repos.advisors.get('adv-1'))!;
    advisor.status = 'INACTIVE';
    expect(advisor.bookingConfig?.enabled).toBe(true);
    const view = toClientBookingView(advisor, new MockCalendarProvider(null), await repos.connections.get('adv-1'), new Date(NOW), DEFAULT_CONNECTION_LIMITS);
    expect(view).toEqual({
      advisorId: 'adv-1',
      available: false,
      provider: null,
      bookingPageUrl: null,
      timezone: null,
    });
  });

  it('Advisor.status y bookingConfig.enabled son independientes', async () => {
    const { repos } = setup();
    const advisor = (await repos.advisors.get('adv-1'))!;
    const conn = await repos.connections.get('adv-1');
    advisor.bookingConfig = { ...seedBookingConfig('adv-1'), enabled: false };
    expect(toClientBookingView(advisor, new MockCalendarProvider(null), conn, new Date(NOW), DEFAULT_CONNECTION_LIMITS).available).toBe(false);
    advisor.bookingConfig.enabled = true;
    expect(toClientBookingView(advisor, new MockCalendarProvider(null), conn, new Date(NOW), DEFAULT_CONNECTION_LIMITS).available).toBe(true);
  });

  it('un consentimiento revocado deja de dar acceso a la vista', async () => {
    const { app, repos } = setup();
    await repos.consents.revoke('consent-a1', 'user-a', new Date('2027-02-15T00:00:00Z'));
    expect((await clientView(app, 'tok-a')).statusCode).toBe(404);
  });

  describe('fallback (FA-02)', () => {
    type Repos = ReturnType<typeof setup>['repos'];
    const ADV_1 = { id: 'adv-1', tenantId: 't1', contactChannels: ['EMAIL' as const] };

    // Tres causas internas distintas de available=false, todas por HTTP con consentimiento vigente.
    const causes: Array<[string, (app: App, repos: Repos) => Promise<void>]> = [
      ['configuración ausente', async (_app, repos) =>
        repos.advisors.seed({ ...ADV_1, status: 'ACTIVE', bookingConfig: null })],
      ['configuración deshabilitada', async (app) => {
        expect((await putCfg(app, 'tok-adv1', { ...valid, enabled: false })).statusCode).toBe(200);
      }],
      ['asesor inactivo', async (_app, repos) =>
        repos.advisors.seed({ ...ADV_1, status: 'INACTIVE', bookingConfig: seedBookingConfig('adv-1') })],
    ];

    it.each(causes)('%s => 200 con available=false y campos nulos', async (_name, arrange) => {
      const { app, repos } = setup();
      await arrange(app, repos);
      const res = await clientView(app, 'tok-a');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        advisorId: 'adv-1',
        available: false,
        provider: null,
        bookingPageUrl: null,
        timezone: null,
      });
    });

    it('las tres causas producen respuestas idénticas byte a byte: no se revela la interna', async () => {
      const bodies = new Set<string>();
      for (const [, arrange] of causes) {
        const { app, repos } = setup();
        await arrange(app, repos);
        for (const token of ['tok-a', 'tok-adv1']) bodies.add((await clientView(app, token)).body);
      }
      expect(bodies.size).toBe(1);
    });

    it('no filtra datos administrativos en ningún estado', async () => {
      const forbidden = ['support-1', 'u-adv-1', 'seed', 'updatedAt', 'updatedBy', 'enabled', 'tenant', 'contactChannels', 'status'];
      for (const [, arrange] of [[null, async () => {}] as const, ...causes]) {
        const { app, repos } = setup();
        // Un PLATFORM_ADMIN deja huella en updatedBy; no debe aparecer en la vista de clientes.
        expect((await putCfg(app, 'tok-padmin', valid)).statusCode).toBe(200);
        await arrange(app, repos);
        for (const token of ['tok-a', 'tok-adv1']) {
          const res = await clientView(app, token);
          expect(res.statusCode).toBe(200);
          expect(Object.keys(res.json()).sort()).toEqual(CLIENT_FIELDS);
          for (const word of forbidden) expect(res.body).not.toContain(word);
        }
      }
    });

    it('el fallback de un asesor no afecta ni revela a otro', async () => {
      const { app, repos } = setup();
      await putCfg(app, 'tok-adv1', { ...valid, enabled: false });
      repos.advisors.seed({
        id: 'adv-2', tenantId: 't2', status: 'INACTIVE',
        bookingConfig: seedBookingConfig('adv-2'), contactChannels: ['EMAIL'],
      });
      // adv-1 en fallback no contiene nada de adv-2, y su configuración completa sigue intacta.
      const own = await clientView(app, 'tok-a');
      expect(own.json().available).toBe(false);
      expect(own.body).not.toContain('adv-2');
      expect((await getCfg(app, 'tok-adv1')).json().pageUrl).toBe(valid.pageUrl);
      // adv-2 inactivo no cambia la vista de adv-1 ni al revés.
      expect((await clientView(app, 'tok-adv2', 'adv-2')).json().available).toBe(false);
      await putCfg(app, 'tok-adv1', valid);
      expect((await clientView(app, 'tok-a')).json().available).toBe(true);
      expect((await clientView(app, 'tok-adv2', 'adv-2')).json().available).toBe(false);
    });

    it('el fallback no sustituye a la autorización: ajeno 404, sin consentimiento 404', async () => {
      const { app } = setup();
      await putCfg(app, 'tok-adv1', { ...valid, enabled: false });
      expect((await clientView(app, 'tok-adv2')).statusCode).toBe(404);
      expect((await clientView(app, 'tok-b')).statusCode).toBe(404);
      // user-a solo consintió a adv-1: ni adv-2 ni un asesor inactivo ofrecen fallback.
      expect((await clientView(app, 'tok-a', 'adv-2')).statusCode).toBe(404);
      expect((await clientView(app, 'tok-a', 'adv-off')).statusCode).toBe(404);
    });
  });
});
