import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { CURRENT_CONSENT_VERSION } from '../src/domain/consents.js';
import { MAX_ID_LENGTH, newFolio, newId, OPAQUE_ID_PATTERN } from '../src/shared/ids.js';
import { bearer, setup } from './helpers.js';

// Política transversal de datos (docs/ARCHITECTURE.md §8.1): ningún dato personal, financiero,
// credencial ni respuesta de cuestionario en URLs, logs o mensajes de error.

/** Datos «centinela»: si alguno aparece en una respuesta de error o en un log, la política falló. */
const EMAIL = 'juan.perez@correo.com';
const NAME = 'Juan Perez Lopez';
const PHONE = '5512345678';
const RFC = 'PELJ800101ABC';
const SALDO = 'saldo-98765';
const SENTINELS = [EMAIL, NAME, PHONE, RFC, SALDO];

const expectNoSentinels = (text: string) => {
  for (const s of SENTINELS) expect(text).not.toContain(s);
};

const isProblem = (res: { statusCode: number; headers: Record<string, unknown>; json(): { status: number } }) => {
  expect(res.headers['content-type']).toContain('application/problem+json');
  expect(res.json().status).toBe(res.statusCode);
};

describe('errores sin eco de datos del cliente', () => {
  it('ruta inexistente con datos en ruta y query => Problem genérico sin repetirlos', async () => {
    const { app } = setup();
    const res = await app.inject({
      method: 'GET',
      url: `/v1/${EMAIL}/${RFC}?nombre=${encodeURIComponent(NAME)}&tel=${PHONE}&x=${SALDO}`,
    });
    expect(res.statusCode).toBe(404);
    isProblem(res);
    expectNoSentinels(res.body);
    expect(res.body).not.toContain('?');
  });

  it('id de ruta demasiado largo o con caracteres no permitidos => 400 Problem sin eco', async () => {
    const { app } = setup();
    const urls = [
      `/v1/advisor/prospects/${'x'.repeat(MAX_ID_LENGTH * 5)}`,
      `/v1/advisor/prospects/${EMAIL}`,
      `/v1/advisors/${NAME.replace(/ /g, '%20')}/booking`,
      `/v1/consents/${RFC}%2F..%2F/revoke`,
    ];
    for (const url of urls) {
      const res = await app.inject({ method: 'GET', url, headers: bearer('tok-adv1') });
      expect([400, 404]).toContain(res.statusCode);
      isProblem(res);
      expectNoSentinels(res.body);
      expect(res.body).not.toContain('xxxxxxxx');
    }
  });

  it('un id malformado se rechaza igual con o sin autenticación (no sustituye a la autorización)', async () => {
    const { app } = setup();
    const bad = `/v1/advisors/${EMAIL}/booking`;
    expect((await app.inject({ method: 'GET', url: bad })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: bad, headers: bearer('tok-a') })).statusCode).toBe(400);
    // Un id bien formado y existente tampoco concede acceso sin autorización.
    expect((await app.inject({ method: 'GET', url: '/v1/advisors/adv-2/booking' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/advisors/adv-2/booking', headers: bearer('tok-a') })).statusCode).toBe(404);
    // Un asesor ajeno no distingue un asesor existente de uno inexistente: misma respuesta, byte a byte.
    const foreign = await app.inject({ method: 'GET', url: '/v1/advisors/adv-2/booking', headers: bearer('tok-adv1') });
    const missing = await app.inject({ method: 'GET', url: '/v1/advisors/no-existe/booking', headers: bearer('tok-adv1') });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.body).toBe(missing.body);
  });

  it('cuerpos con datos personales enviados a cada POST y PUT nunca se repiten en las respuestas', async () => {
    const { app } = setup();
    const pii = {
      nombre: NAME,
      correo: EMAIL,
      telefono: PHONE,
      rfc: RFC,
      saldo: SALDO,
    };
    const attempts = [
      { method: 'POST', url: '/v1/consents', token: 'tok-a', body: { type: 'SHARE_WITH_ADVISOR', version: '1', advisorId: 'adv-2', scope: ['assessment'], ...pii } },
      { method: 'POST', url: '/v1/consents', token: 'tok-a', body: { type: EMAIL, version: SALDO, advisorId: RFC, scope: [NAME] } },
      { method: 'POST', url: '/v1/consents', token: 'tok-a', body: { ...pii } },
      { method: 'POST', url: '/v1/consultation-requests', token: 'tok-a', body: { advisorId: EMAIL, consentId: RFC, source: NAME, ...pii } },
      { method: 'POST', url: '/v1/consultation-requests', token: 'tok-a', body: { advisorId: 'adv-1', consentId: 'consent-a1', ...pii } },
      { method: 'PUT', url: '/v1/advisors/adv-1/booking-config', token: 'tok-adv1', body: { provider: EMAIL, pageUrl: NAME, timezone: RFC, enabled: SALDO, ...pii } },
      { method: 'PUT', url: '/v1/advisors/adv-1/booking-config', token: 'tok-adv1', body: { provider: 'GOOGLE_CALENDAR', pageUrl: `https://${EMAIL}/x`, timezone: 'America/Tijuana', enabled: true } },
    ] as const;
    for (const a of attempts) {
      const res = await app.inject({
        method: a.method,
        url: a.url,
        headers: { ...bearer(a.token), 'idempotency-key': 'pii-test-key' },
        body: a.body as object,
      });
      expectNoSentinels(res.body);
      if (res.statusCode >= 400) isProblem(res);
    }
  });

  it('JSON roto y tipos de contenido inesperados => 400 Problem sin eco', async () => {
    const { app } = setup();
    const broken = await app.inject({
      method: 'POST',
      url: '/v1/consents',
      headers: { ...bearer('tok-a'), 'content-type': 'application/json' },
      payload: `{"nombre":"${NAME}", `,
    });
    expect(broken.statusCode).toBe(400);
    isProblem(broken);
    expectNoSentinels(broken.body);

    const wrongType = await app.inject({
      method: 'POST',
      url: '/v1/consents',
      headers: { ...bearer('tok-a'), 'content-type': 'text/plain' },
      payload: SENTINELS.join(' '),
    });
    expect(wrongType.statusCode).toBeGreaterThanOrEqual(400);
    expectNoSentinels(wrongType.body);
  });

  it('Idempotency-Key fuera de forma => 400 sin repetir el valor', async () => {
    const { app } = setup();
    for (const key of ['x'.repeat(129), 'clave con espacios', `${EMAIL}`]) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/consultation-requests',
        headers: { ...bearer('tok-a'), 'idempotency-key': key },
        body: { advisorId: 'adv-1', consentId: 'consent-a1' },
      });
      expect(res.statusCode).toBe(400);
      isProblem(res);
      expect(res.body).not.toContain(key);
    }
  });
});

describe('logs sin datos sensibles', () => {
  const capture = () => {
    const lines: string[] = [];
    return { lines, stream: { write: (line: string) => void lines.push(line) } };
  };

  it('no registra URL real, query, cuerpos, cabeceras ni tokens, pero sí ruta, método y código', async () => {
    const { lines, stream } = capture();
    const { app } = setup({ logStream: stream });

    await app.inject({ method: 'GET', url: `/v1/nada/${EMAIL}?tel=${PHONE}` });
    await app.inject({ method: 'GET', url: `/v1/advisors/${NAME.replace(/ /g, '%20')}/booking`, headers: bearer('tok-a') });
    await app.inject({
      method: 'POST',
      url: '/v1/consultation-requests',
      headers: { ...bearer('tok-a'), 'idempotency-key': 'log-test-key' },
      body: { advisorId: 'adv-1', consentId: 'consent-a1', nombre: NAME, rfc: RFC, saldo: SALDO },
    });
    await app.inject({ method: 'GET', url: '/v1/advisors/adv-1/booking', headers: bearer('tok-a') });

    const logs = lines.join('');
    // No vacuo: el logger está activo y registra lo permitido.
    expect(logs).toContain('/v1/consultation-requests');
    expect(logs).toContain('/v1/advisors/:id/booking');
    expect(logs).toContain('"statusCode":201');
    // Lo prohibido.
    expectNoSentinels(logs);
    for (const forbidden of ['tok-a', 'Bearer', 'authorization', 'log-test-key', 'consent-a1', 'adv-1', 'user-a', '127.0.0.1', 'remoteAddress']) {
      expect(logs).not.toContain(forbidden);
    }
  });

  it('un error interno se registra por nombre de clase, sin mensaje, pila ni datos del usuario', async () => {
    const { lines, stream } = capture();
    const { app, repos } = setup({ logStream: stream });
    repos.advisors.get = async () => {
      throw new Error(`fallo con ${EMAIL} y ${SALDO}`);
    };
    const res = await app.inject({ method: 'GET', url: '/v1/advisors/adv-1/booking', headers: bearer('tok-a') });
    expect(res.statusCode).toBe(500);
    isProblem(res);
    expectNoSentinels(res.body);
    expect(res.body).not.toContain('fallo');

    const logs = lines.join('');
    expect(logs).toContain('internal error');
    expect(logs).toContain('"errorName":"Error"');
    expectNoSentinels(logs);
    expect(logs).not.toContain('fallo');
    expect(logs).not.toContain('stack');
    expect(logs).not.toContain(' at ');
  });
});

describe('identificadores opacos', () => {
  it('los ids son UUID v4 aleatorios y los folios no son predecibles ni derivan de datos', () => {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const ids = new Set(Array.from({ length: 500 }, newId));
    const folios = new Set(Array.from({ length: 500 }, newFolio));
    expect(ids.size).toBe(500);
    expect(folios.size).toBe(500);
    for (const id of ids) expect(id).toMatch(uuid);
    for (const folio of folios) expect(folio).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(MAX_ID_LENGTH);
      expect(OPAQUE_ID_PATTERN.test(id)).toBe(true);
    }
  });

  it('consultationRequestId y folio son valores distintos e independientes en las respuestas', async () => {
    const { app } = setup();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/consultation-requests',
      headers: { ...bearer('tok-a'), 'idempotency-key': 'ids-test-key' },
      body: { advisorId: 'adv-1', consentId: 'consent-a1' },
    });
    expect(res.statusCode).toBe(201);
    const { id, folio } = res.json();
    expect(id).not.toBe(folio);
    expect(id).not.toContain(folio);
    expect(folio).not.toContain('user-a');
    expect(folio).not.toContain('adv-1');
    expect(Object.keys(res.json()).sort()).toEqual(['folio', 'id', 'status']);
  });

  it('las respuestas de consentimiento y prospecto no incluyen identidad ni contacto del usuario', async () => {
    const { app } = setup();
    const consent = await app.inject({
      method: 'POST',
      url: '/v1/consents',
      headers: bearer('tok-a'),
      body: { type: 'SHARE_WITH_ADVISOR', version: CURRENT_CONSENT_VERSION.SHARE_WITH_ADVISOR, advisorId: 'adv-2', scope: ['assessment'] },
    });
    expect(consent.statusCode).toBe(201);
    expect(consent.body).not.toContain('user-a');
    expect(consent.json()).not.toHaveProperty('userId');

    await app.inject({
      method: 'POST',
      url: '/v1/consultation-requests',
      headers: { ...bearer('tok-a'), 'idempotency-key': 'prospect-test-key' },
      body: { advisorId: 'adv-1', consentId: 'consent-a1' },
    });
    const list = await app.inject({ method: 'GET', url: '/v1/advisor/prospects', headers: bearer('tok-adv1') });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain('user-a');
    for (const p of list.json().prospects) {
      expect(Object.keys(p).sort()).toEqual(['consentStatus', 'folio', 'id', 'source', 'status']);
    }
  });
});

describe('contrato OpenAPI conforme a la política', () => {
  const doc = parse(readFileSync(new URL('../openapi/openapi.yaml', import.meta.url), 'utf8')) as {
    paths: Record<string, Record<string, { parameters?: Array<Record<string, unknown>> }>>;
    components: {
      securitySchemes: Record<string, Record<string, unknown>>;
      parameters: Record<string, { in: string; name: string; schema: { maxLength?: number; pattern?: string } }>;
    };
  };

  const resolve = (p: Record<string, unknown>) => {
    const ref = p.$ref as string | undefined;
    return ref ? (doc.components.parameters[ref.split('/').pop()!] as Record<string, unknown>) : p;
  };
  const allParameters = Object.entries(doc.paths).flatMap(([path, ops]) =>
    Object.entries(ops).flatMap(([method, op]) =>
      (op.parameters ?? []).map((p) => ({ path, method, ...resolve(p) }) as { path: string; method: string; in: string; name: string }),
    ),
  );

  // Única excepción: paginación. cursor es una posición opaca y limit un entero; ninguno puede llevar datos personales.
  const PAGINATION_QUERY = ['cursor', 'limit'];

  it('ningún parámetro viaja en cookie y solo la paginación viaja en query', () => {
    expect(allParameters.length).toBeGreaterThan(0);
    for (const p of allParameters) {
      expect(['path', 'header', 'query']).toContain(p.in);
      if (p.in === 'query') {
        expect(PAGINATION_QUERY).toContain(p.name);
        expect(p.path).toBe('/v1/advisor/appointments');
      }
    }
  });

  it('los parámetros de paginación declaran longitud y forma acotadas', () => {
    const query = allParameters.filter((p) => p.in === 'query') as unknown as { name: string; schema: { maxLength?: number; maximum?: number; pattern?: string } }[];
    expect(query.map((q) => q.name).sort()).toEqual(['cursor', 'limit']);
    const cursor = query.find((q) => q.name === 'cursor')!;
    expect(cursor.schema.maxLength).toBeLessThanOrEqual(200);
    expect(cursor.schema.pattern).toBeDefined();
    expect(query.find((q) => q.name === 'limit')!.schema.maximum).toBe(200);
  });

  it('la autenticación va solo por cabecera Authorization, nunca en la URL', () => {
    for (const scheme of Object.values(doc.components.securitySchemes)) {
      expect(scheme.type).toBe('http');
      expect(scheme.scheme).toBe('bearer');
    }
    for (const p of allParameters.filter((x) => x.in === 'header')) {
      expect(['Idempotency-Key']).toContain(p.name);
    }
  });

  it('las rutas solo contienen ids opacos, sin nombres de datos personales', () => {
    const personal = /email|correo|name|nombre|phone|telefono|rfc|curp|saldo|balance|income|ingreso|token|password|secret/i;
    for (const [path, ops] of Object.entries(doc.paths)) {
      // ooking-token es el NOMBRE del recurso de emisión (POST sin valor en la ruta); la política prohíbe
      // que la URL lleve un token, y eso lo garantiza la comprobación de parámetros de ruta de abajo.
      expect(path.replace('/booking-token', '')).not.toMatch(personal);
      for (const op of Object.values(ops)) {
        for (const p of (op.parameters ?? []).map(resolve)) {
          if (p.in === 'path') expect(p.name).toBe('id');
        }
      }
    }
  });

  it('el parámetro Id declara la misma forma que valida el servidor', () => {
    const id = doc.components.parameters.Id!;
    expect(id.schema.maxLength).toBe(MAX_ID_LENGTH);
    expect(id.schema.pattern).toBe(OPAQUE_ID_PATTERN.source);
  });

  it('Idempotency-Key declara longitud y alfabeto acotados', () => {
    const key = allParameters.find((p) => p.name === 'Idempotency-Key') as unknown as {
      schema: { maxLength?: number; pattern?: string };
    };
    expect(key.schema.maxLength).toBe(128);
    expect(key.schema.pattern).toBeTruthy();
  });
});
